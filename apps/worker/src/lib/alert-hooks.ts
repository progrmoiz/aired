/**
 * The small calls other routes make to send alerts and keep the reading map,
 * so their own files only gain a line or two:
 *   routes/opens.ts     onOpened (a new visit), keepReading (beacon totals)
 *   routes/comments.ts  onComment (a viewer's comment or reply)
 *   routes/collect.ts   onResponse (a new entry)
 * Acceptances (closing tools) call emitAlertEvent directly with type
 * "page.accepted" and data { name?, email? } (counted with named events).
 */

import { emitAlertEvent, type AlertsEnv } from "./alert-events.ts";
import { getEntitlements } from "./entitlements.ts";
import { parseRecipientKey } from "./opens.ts";
import { getLink } from "./opens-store.ts";
import { saveReading, type Reading } from "./reading-map.ts";

/** A new visit started (routes/opens.ts startsVisit): who, if known, and roughly where. */
export async function onOpened(env: AlertsEnv, o: { pageId: string; ownerId: number; recipient: string; country: string; device: string; limited: boolean }): Promise<void> {
  const key = parseRecipientKey(o.recipient);
  let recipient: { kind: "link" | "email"; name: string } | null = null;
  if (key?.kind === "email") recipient = { kind: "email", name: key.email };
  else if (key?.kind === "link") {
    const link = await getLink(env.DB, o.pageId, o.ownerId, key.token).catch(() => null);
    recipient = { kind: "link", name: link?.name ?? "A recipient link" };
  }
  await emitAlertEvent(env, {
    type: "page.opened",
    pageId: o.pageId,
    ownerId: o.ownerId,
    // A recipient link or confirmed email can't be faked; an anonymous open can.
    named: recipient !== null,
    data: { recipient, country: o.limited ? null : o.country || null, device: o.limited ? null : o.device || null },
  });
}

/** Keep a load's reading totals when the owner's plan has the reading map. */
export async function keepReading(env: AlertsEnv, o: { pageId: string; loadId: string; ownerId: number; reading: Reading | null; now: number; pro?: boolean }): Promise<void> {
  if (o.reading === null) return;
  const pro = o.pro ?? (await getEntitlements(env, o.ownerId)).alerts.readingMap;
  if (!pro) return;
  await saveReading(env.DB, { pageId: o.pageId, loadId: o.loadId, ownerId: o.ownerId, reading: o.reading, now: o.now });
}

/** A viewer's comment or reply (never the owner's own). */
export async function onComment(env: AlertsEnv, o: { pageId: string; ownerId: number; threadId: string; author: string | null; body: string; quote: string | null; reply: boolean }): Promise<void> {
  await emitAlertEvent(env, {
    type: "comment.created",
    pageId: o.pageId,
    ownerId: o.ownerId,
    data: { thread_id: o.threadId, author: o.author, body: o.body.slice(0, 2000), quote: o.quote === null ? null : o.quote.slice(0, 300), reply: o.reply },
  });
}

/** A short one-line summary of a saved record for Slack: its first few fields. */
export function recordSummary(record: unknown): string {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return "";
  const parts: string[] = [];
  let n = 0;
  for (const [k, v] of Object.entries(record as Record<string, unknown>)) {
    if (++n > 4) break;
    const val = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null;
    if (val === null) continue;
    parts.push(`${k.slice(0, 40)}: ${val.slice(0, 80)}`);
  }
  return parts.join(" · ").slice(0, 300);
}

/** A new entry saved through the page's data layer (a form response, a vote, a sign-up). */
export async function onResponse(env: AlertsEnv, o: { pageId: string; ownerId: number; key: string | null; json: string }): Promise<void> {
  let record: unknown = null;
  try {
    record = JSON.parse(o.json);
  } catch {
    record = null;
  }
  await emitAlertEvent(env, {
    type: "response.created",
    pageId: o.pageId,
    ownerId: o.ownerId,
    data: { key: o.key, record: o.json.length <= 8192 ? record : { truncated: true }, summary: recordSummary(record) },
  });
}
