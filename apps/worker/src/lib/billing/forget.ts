import { emailKey } from '../email-key.ts';
import { accountRoomDeletes } from '../rooms-store.ts';
import { deleteAccountClosingStatements } from '../closing-store.ts';
/**
 * Account deletion: remove everything D1 holds about the user's billing and
  * sign-in, and the data-layer entries on their pages. Link (Stripe) keeps its own record of each sale. Imports only
 * modules without runtime imports of their own (lib/email-key.ts, the rooms and closing stores), so tests run it
 * against the real migrations on node:sqlite.
 */
export async function deleteAccountRows(
  db: D1Database,
  uid: number,
  /**
   * Statements that must commit with the deletion or not at all (the
   * account's pages becoming anonymous). Their results come first in the
   * returned array.
   */
  alongside: D1PreparedStatement[] = [],
): Promise<D1Result[]> {
  // Children before the users row they reference.
  // Rows this person wrote on other owners' pages keep their per-page id,
  // but lose the name and email: as an aired viewer (by account), and as an
  // "only these people" visitor (by their identity emails). Before the
  // identities and users rows go, which the email match reads.
  const theirEmails = `SELECT lower(email) FROM identities WHERE user_id = ? AND email IS NOT NULL
                       UNION SELECT lower(email) FROM users WHERE id = ? AND email IS NOT NULL`;
  // Team waitlist rows for any of the account's emails, matched by the same
  // key the waitlist stores (lib/email-key.ts), which SQL lower() can't make.
  const emails = await db
    .prepare('SELECT email FROM identities WHERE user_id = ? AND email IS NOT NULL UNION SELECT email FROM users WHERE id = ? AND email IS NOT NULL')
    .bind(uid, uid)
    .all<{ email: string }>();
  const keys = [...new Set((emails.results ?? []).map((r) => emailKey(r.email)).filter((k): k is string => k !== null))].slice(0, 90);
  const byKey = keys.length > 0 ? ` OR email_key IN (${keys.map(() => '?').join(', ')})` : '';
  return db.batch([
    ...alongside,
    db.prepare('UPDATE page_db_rows SET author_name = NULL, author_email = NULL, author_user_id = NULL WHERE author_user_id = ?').bind(uid),
    db.prepare('UPDATE page_db_rows SET editor_name = NULL, editor_email = NULL, editor_user_id = NULL WHERE editor_user_id = ?').bind(uid),
    db.prepare(`UPDATE page_db_rows SET author_name = NULL, author_email = NULL WHERE author_kind = 'email' AND lower(author_email) IN (${theirEmails})`).bind(uid, uid),
    db.prepare(`UPDATE page_db_rows SET editor_name = NULL, editor_email = NULL WHERE editor_kind = 'email' AND lower(editor_email) IN (${theirEmails})`).bind(uid, uid),
    // Opens this person made on other owners' pages as a confirmed email ("only these
    // people"): the open stays in the owner's totals, without the address. Alerts set
    // for that address go too.
    db.prepare(`UPDATE page_opens SET recipient = '' WHERE (recipient LIKE 'e:%' OR recipient LIKE 'd:%') AND substr(recipient, 3) IN (${theirEmails})`).bind(uid, uid),
    db.prepare(`DELETE FROM open_alerts WHERE scope LIKE 'e:%' AND substr(scope, 3) IN (${theirEmails})`).bind(uid, uid),
    // Slack/webhook events about their opens still waiting to go to other owners' channels name
    // the confirmed email: those go (migrations/0047_alerts_reading_map.sql).
    db.prepare(`DELETE FROM alert_outbox WHERE event = 'page.opened' AND json_extract(payload, '$.data.recipient.kind') = 'email' AND lower(json_extract(payload, '$.data.recipient.name')) IN (${theirEmails})`).bind(uid, uid),
    // And acceptances they made on other owners' pages (closing tools), which carry their name and email.
    db.prepare(`DELETE FROM alert_outbox WHERE event = 'page.accepted' AND lower(json_extract(payload, '$.data.email')) IN (${theirEmails})`).bind(uid, uid),
    // What viewers saved on the account's pages, and their live data: the
    // pages become anonymous, and anonymous pages hold no responses.
    db.prepare('DELETE FROM responses WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_data WHERE owner_id = ?').bind(uid),
    // aired.db rows and rules, and datasets, on the account's pages.
    db.prepare('DELETE FROM page_db_rows WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_db WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_datasets WHERE owner_id = ?').bind(uid),
    // "Only these people" lists and who opened those pages: other people's
    // addresses go with the account. The pages keep access = 'people', so
    // with no list they open for nobody rather than for everyone.
    db.prepare('DELETE FROM access_codes WHERE page_id IN (SELECT page_id FROM page_access WHERE owner_id = ?)').bind(uid),
    db.prepare('DELETE FROM page_access WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM access_log WHERE owner_id = ?').bind(uid),
    // Recipient links, who opened the account's pages, open alerts and queued alerts.
    db.prepare('DELETE FROM recipient_links WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_opens WHERE owner_id = ?').bind(uid),
    // Slack and webhook channels (their sealed URLs and secrets), what they had waiting,
    // their delivery log, the digest setting and the reading map (migrations/0047_alerts_reading_map.sql).
    db.prepare('DELETE FROM alert_channels WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM alert_outbox WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM alert_deliveries WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM digest_settings WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_reading WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM open_alerts WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM open_alert_queue WHERE owner_id = ?').bind(uid),
    // Data sources: their encrypted tokens, run history and page settings.
    db.prepare('DELETE FROM page_sources WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM source_runs WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM page_data_settings WHERE owner_id = ?').bind(uid),
    // Sign-ins to remote MCP servers (their encrypted OAuth tokens).
    db.prepare('DELETE FROM source_connections WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM viewer_sources WHERE owner_id = ?').bind(uid),
    // Ownership transfer offers the account made (lib/transfer.ts): its pages
    // become anonymous, so there's nothing left to give. Offers made to its
    // address by others are addressed to an inbox, not an account: they stay
    // until they expire, and only someone signed in with that verified
    // address can accept one.
    db.prepare('DELETE FROM page_transfer_items WHERE transfer_id IN (SELECT id FROM page_transfers WHERE from_owner = ?)').bind(uid),
    db.prepare('DELETE FROM page_transfers WHERE from_owner = ?').bind(uid),
    // Data rooms (lib/rooms-store.ts): the rooms, their lists, items, visits and codes.
    // Visits this person made to other owners' rooms keep their time, without the address.
    db.prepare(`UPDATE room_views SET visitor = '' WHERE visitor LIKE 'e:%' AND substr(visitor, 3) IN (${theirEmails})`).bind(uid, uid),
    ...accountRoomDeletes(db, uid),
    // The account's dashboard pins (migrations/0023_dashboard_basics.sql).
    db.prepare('DELETE FROM page_pins WHERE owner_id = ?').bind(uid),
    // Projects they made on purpose, empty or not (migrations/0049_projects.sql).
    db.prepare('DELETE FROM projects WHERE owner_id = ?').bind(uid),
    // Comments on the account's pages: viewers' names and emails go with it.
    db.prepare('DELETE FROM comment_replies WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM comment_threads WHERE owner_id = ?').bind(uid),
    // Closing tools: acceptances, leads and CTA clicks on the account's pages,
    // and leads this person left elsewhere (lib/closing-store.ts). Before identities go.
    ...deleteAccountClosingStatements(db, uid),
    // API keys stop working with the account.
    // Its design systems' invited people, comments and book views (migration 0053), before the systems go.
    db.prepare('DELETE FROM design_system_people WHERE system_id IN (SELECT id FROM brand_kits WHERE owner_id = ?)').bind(uid),
    db.prepare('DELETE FROM design_system_comments WHERE system_id IN (SELECT id FROM brand_kits WHERE owner_id = ?)').bind(uid),
    db.prepare('DELETE FROM design_system_views WHERE system_id IN (SELECT id FROM brand_kits WHERE owner_id = ?)').bind(uid),
    // Comments this person left on other people's brand books stay, without their name or email.
    db.prepare('UPDATE design_system_comments SET author_user_id = NULL, author_name = NULL, author_email = NULL WHERE author_user_id = ?').bind(uid),
    db.prepare('UPDATE design_system_comments SET resolved_by = NULL WHERE resolved_by = ?').bind(uid),
    // Its design systems' file rows and history rows (their R2 bytes go in routes/me.ts, lib/brand-store.ts deleteOwnerKits).
    db.prepare('DELETE FROM design_system_asset_groups WHERE owner_id = ?').bind(uid),
    // The account's brand kits (their logo files go from R2 in routes/me.ts).
    db.prepare('DELETE FROM brand_kits WHERE owner_id = ?').bind(uid),
    // Its "no default" choice for design systems.
    db.prepare('DELETE FROM design_system_prefs WHERE owner_id = ?').bind(uid),
    // Its live components and bundles (their files go from R2 in routes/me.ts).
    db.prepare('DELETE FROM design_system_components WHERE owner_id = ?').bind(uid),
    db.prepare('DELETE FROM design_system_bundles WHERE owner_id = ?').bind(uid),
    // Its pages leave the public gallery, with their hearts and reports (lib/gallery.ts).
    db.prepare('DELETE FROM page_reactions WHERE page_id IN (SELECT page_id FROM gallery_pages WHERE owner_id = ?)').bind(uid),
    db.prepare('DELETE FROM gallery_reports WHERE page_id IN (SELECT page_id FROM gallery_pages WHERE owner_id = ?)').bind(uid),
    db.prepare('DELETE FROM gallery_pages WHERE owner_id = ?').bind(uid),
    // Custom domains stop serving and lose their owner; the cron deletes them
    // at Cloudflare, then the rows (lib/custom-domains.ts runDomainChecks).
    db.prepare('DELETE FROM custom_domain_paths WHERE domain_id IN (SELECT id FROM custom_domains WHERE user_id = ?)').bind(uid),
    db.prepare("UPDATE custom_domains SET status = 'removing', user_id = NULL, default_page_id = NULL WHERE user_id = ?").bind(uid),
    // Which upgrade prompts it saw and clicked (the anonymous totals stay).
    db.prepare('DELETE FROM upgrade_prompt_marks WHERE user_id = ?').bind(uid),
    // The Team waitlist: entries added or confirmed by the account, and any for its emails.
    // A row someone else confirmed (user_id set) isn't removed just because this account added it.
    db.prepare(`DELETE FROM team_waitlist WHERE user_id = ? OR (added_by = ? AND user_id IS NULL)${byKey}`).bind(uid, uid, ...keys),
    // Founding Pro: a hold goes; a claimed place keeps only its email hash and
    // dates, so it stays counted and the same inbox can't claim another.
    db.prepare('DELETE FROM founding_pro WHERE user_id = ? AND claimed_at IS NULL').bind(uid),
    db.prepare('UPDATE founding_pro SET user_id = NULL, checkout_id = NULL WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM api_keys WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM billing_customers WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM identities WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM users WHERE id = ?').bind(uid),
  ]);
}

/**
 * Whether Stripe's live subscriptions for the user's customer block account
 * deletion: one that will renew (not set to cancel at period end) would keep
 * charging an account that no longer exists.
 */
export function blocksAccountDeletion(live: ReadonlyArray<{ cancelAtPeriodEnd: boolean }>): boolean {
  return live.some((sub) => !sub.cancelAtPeriodEnd);
}
