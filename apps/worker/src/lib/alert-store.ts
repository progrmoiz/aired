/**
 * Alerts beyond email in D1 (migrations/0042_alerts_reading_map.sql):
 * channels, the outbox, recent deliveries and digest settings. Every owner
 * read is keyed by owner. No runtime imports beyond import-free modules, so
 * tests run it against the real migrations on node:sqlite.
 */

import { DELIVERIES_KEPT, DELIVERY_LEASE_MS, OUTBOX_PER_CHANNEL } from "./alert-limits.ts";
import type { ChannelKind } from "./alert-channels.ts";

// --- Channels -----------------------------------------------------------------------

export type Channel = {
  id: string;
  ownerId: number;
  kind: ChannelKind;
  name: string;
  sealed: string;
  urlHint: string;
  events: string[];
  status: "active" | "paused";
  pausedReason: string | null;
  failures: number;
  createdAt: number;
  updatedAt: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
};

type ChannelDb = {
  id: string; owner_id: number; kind: string; name: string; sealed: string; url_hint: string; events: string; status: string; paused_reason: string | null;
  failures: number; created_at: number; updated_at: number; last_success_at: number | null; last_failure_at: number | null;
};

const channelOf = (r: ChannelDb): Channel => ({
  id: r.id, ownerId: r.owner_id, kind: r.kind === "slack" ? "slack" : "webhook", name: r.name, sealed: r.sealed, urlHint: r.url_hint,
  events: r.events === "" ? [] : r.events.split(","), status: r.status === "paused" ? "paused" : "active", pausedReason: r.paused_reason,
  failures: r.failures, createdAt: r.created_at, updatedAt: r.updated_at, lastSuccessAt: r.last_success_at, lastFailureAt: r.last_failure_at,
});

export async function listChannels(db: D1Database, ownerId: number): Promise<Channel[]> {
  const res = await db.prepare("SELECT * FROM alert_channels WHERE owner_id = ? ORDER BY created_at, id").bind(ownerId).all<ChannelDb>();
  return (res.results ?? []).map(channelOf);
}

export async function getChannel(db: D1Database, ownerId: number, id: string): Promise<Channel | null> {
  const r = await db.prepare("SELECT * FROM alert_channels WHERE id = ? AND owner_id = ?").bind(id, ownerId).first<ChannelDb>();
  return r === null ? null : channelOf(r);
}

/** A channel by id alone, for the delivery job (the outbox row names the owner it was queued for). */
export async function channelById(db: D1Database, id: string): Promise<Channel | null> {
  const r = await db.prepare("SELECT * FROM alert_channels WHERE id = ?").bind(id).first<ChannelDb>();
  return r === null ? null : channelOf(r);
}

/** Add a channel if the account has fewer than `max`: one statement checks and inserts. False at the cap. */
export async function insertChannel(
  db: D1Database,
  c: { id: string; ownerId: number; kind: ChannelKind; name: string; sealed: string; urlHint: string; events: string[]; now: number; pausedReason?: string | null },
  max: number,
): Promise<boolean> {
  const paused = typeof c.pausedReason === "string";
  const row = await db
    .prepare(
      `INSERT INTO alert_channels (id, owner_id, kind, name, sealed, url_hint, events, status, paused_reason, failures, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ? WHERE (SELECT COUNT(*) FROM alert_channels WHERE owner_id = ?) < ?
       RETURNING id`,
    )
    .bind(c.id, c.ownerId, c.kind, c.name, c.sealed, c.urlHint, c.events.join(","), paused ? "paused" : "active", paused ? c.pausedReason : null, c.now, c.now, c.ownerId, max)
    .first<{ id: string }>();
  return row !== null;
}

/** Change a channel's name, events, or status. Resuming clears the failure count and reason. */
export async function updateChannel(
  db: D1Database,
  ownerId: number,
  id: string,
  ch: { name?: string; events?: string[]; status?: "active" | "paused"; sealed?: string },
  now: number,
): Promise<Channel | null> {
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [now];
  if (ch.name !== undefined) { sets.push("name = ?"); binds.push(ch.name); }
  if (ch.events !== undefined) { sets.push("events = ?"); binds.push(ch.events.join(",")); }
  if (ch.sealed !== undefined) { sets.push("sealed = ?"); binds.push(ch.sealed); }
  if (ch.status === "active") sets.push("status = 'active'", "paused_reason = NULL", "failures = 0");
  if (ch.status === "paused") sets.push("status = 'paused'", "paused_reason = 'Paused by you.'");
  const r = await db.prepare(`UPDATE alert_channels SET ${sets.join(", ")} WHERE id = ? AND owner_id = ? RETURNING *`).bind(...binds, id, ownerId).first<ChannelDb>();
  if (r !== null && ch.status === "paused") await db.prepare("DELETE FROM alert_outbox WHERE channel_id = ?").bind(id).run();
  return r === null ? null : channelOf(r);
}

export async function deleteChannel(db: D1Database, ownerId: number, id: string): Promise<boolean> {
  const res = await db.batch([
    db.prepare("DELETE FROM alert_channels WHERE id = ? AND owner_id = ?").bind(id, ownerId),
    db.prepare("DELETE FROM alert_outbox WHERE channel_id = ? AND owner_id = ?").bind(id, ownerId),
    db.prepare("DELETE FROM alert_deliveries WHERE channel_id = ? AND owner_id = ?").bind(id, ownerId),
  ]);
  return (res[0]?.meta?.changes ?? 0) > 0;
}

/** Active channels of an owner that listen to `event`. */
export async function channelsFor(db: D1Database, ownerId: number, event: string): Promise<Channel[]> {
  const all = await listChannels(db, ownerId);
  return all.filter((c) => c.status === "active" && c.events.includes(event));
}

/** A success: failures back to 0. */
export async function markSuccess(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare("UPDATE alert_channels SET failures = 0, last_success_at = ? WHERE id = ?").bind(now, id).run();
}

/**
 * A failure: one more in a row. Pauses the channel (and drops what it had
 * waiting) at `pauseAt` failures in a row or when `permanent`. True when this
 * call paused it (so the owner is told once).
 */
export async function markFailure(db: D1Database, id: string, now: number, pauseAt: number, permanent: boolean, reason: string): Promise<boolean> {
  // Pausing first, as its own conditional update: only the call that moves it from active to paused gets a row back.
  const paused = await db
    .prepare(
      `UPDATE alert_channels SET failures = failures + 1, last_failure_at = ?, status = 'paused', paused_reason = ?
       WHERE id = ? AND status = 'active' AND (? = 1 OR failures + 1 >= ?) RETURNING id`,
    )
    .bind(now, reason, id, permanent ? 1 : 0, pauseAt)
    .first<{ id: string }>();
  if (paused !== null) {
    await db.prepare("DELETE FROM alert_outbox WHERE channel_id = ?").bind(id).run();
    return true;
  }
  await db.prepare("UPDATE alert_channels SET failures = failures + 1, last_failure_at = ? WHERE id = ?").bind(now, id).run();
  return false;
}

// --- The outbox ------------------------------------------------------------------------

export type OutboxRow = { id: string; channelId: string; ownerId: number; event: string; payload: string; attempts: number; nextAt: number; createdAt: number };
type OutboxDb = { id: string; channel_id: string; owner_id: number; event: string; payload: string; attempts: number; next_at: number; created_at: number };
const outOf = (r: OutboxDb): OutboxRow => ({ id: r.id, channelId: r.channel_id, ownerId: r.owner_id, event: r.event, payload: r.payload, attempts: r.attempts, nextAt: r.next_at, createdAt: r.created_at });

/** Queue an event for a channel unless the channel already has OUTBOX_PER_CHANNEL waiting. False when dropped. */
export async function enqueue(db: D1Database, o: { id: string; channelId: string; ownerId: number; event: string; payload: string; now: number }): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO alert_outbox (id, channel_id, owner_id, event, payload, attempts, next_at, created_at)
       SELECT ?, ?, ?, ?, ?, 0, ?, ? WHERE (SELECT COUNT(*) FROM alert_outbox WHERE channel_id = ?) < ?
       ON CONFLICT (channel_id, id) DO NOTHING RETURNING id`,
    )
    .bind(o.id, o.channelId, o.ownerId, o.event, o.payload, o.now, o.now, o.channelId, OUTBOX_PER_CHANNEL)
    .first<{ id: string }>();
  return row !== null;
}

/** Rows that are due, oldest first, at most `perOwner` per owner (ranked in SQL before the limit). */
export async function dueRows(db: D1Database, now: number, max: number, perOwner: number): Promise<OutboxRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY next_at, id) AS turn FROM alert_outbox WHERE next_at <= ?
       ) WHERE turn <= ? ORDER BY next_at, id LIMIT ?`,
    )
    .bind(now, perOwner, max)
    .all<OutboxDb>();
  return (res.results ?? []).map(outOf);
}

/** Take a row for one attempt: counts the attempt and leases it, unless another run took it first. */
export async function claim(db: D1Database, row: OutboxRow, now: number): Promise<OutboxRow | null> {
  const r = await db
    .prepare("UPDATE alert_outbox SET attempts = attempts + 1, next_at = ? WHERE channel_id = ? AND id = ? AND next_at = ? AND next_at <= ? RETURNING *")
    .bind(now + DELIVERY_LEASE_MS, row.channelId, row.id, row.nextAt, now)
    .first<OutboxDb>();
  return r === null ? null : outOf(r);
}

export async function finish(db: D1Database, channelId: string, id: string): Promise<void> {
  await db.prepare("DELETE FROM alert_outbox WHERE channel_id = ? AND id = ?").bind(channelId, id).run();
}

export async function retryAt(db: D1Database, channelId: string, id: string, at: number): Promise<void> {
  await db.prepare("UPDATE alert_outbox SET next_at = ? WHERE channel_id = ? AND id = ?").bind(at, channelId, id).run();
}

// --- Deliveries ----------------------------------------------------------------------------

export type Delivery = { eventId: string; event: string; attempt: number; ok: boolean; status: number; error: string | null; ms: number; at: number };

/** Log an attempt, keeping the newest DELIVERIES_KEPT for the channel. */
export async function logDelivery(db: D1Database, d: Delivery & { channelId: string; ownerId: number }): Promise<void> {
  await db.batch([
    db
      .prepare("INSERT INTO alert_deliveries (channel_id, owner_id, event_id, event, attempt, ok, status, error, ms, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(d.channelId, d.ownerId, d.eventId, d.event, d.attempt, d.ok ? 1 : 0, d.status, d.error, Math.max(0, Math.round(d.ms)), d.at),
    db
      .prepare("DELETE FROM alert_deliveries WHERE channel_id = ? AND id <= (SELECT id FROM alert_deliveries WHERE channel_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .bind(d.channelId, d.channelId, DELIVERIES_KEPT),
  ]);
}

export async function listDeliveries(db: D1Database, ownerId: number, channelId: string, max = DELIVERIES_KEPT): Promise<Delivery[]> {
  const res = await db
    .prepare("SELECT event_id, event, attempt, ok, status, error, ms, at FROM alert_deliveries WHERE channel_id = ? AND owner_id = ? ORDER BY id DESC LIMIT ?")
    .bind(channelId, ownerId, max)
    .all<{ event_id: string; event: string; attempt: number; ok: number; status: number; error: string | null; ms: number; at: number }>();
  return (res.results ?? []).map((r) => ({ eventId: r.event_id, event: r.event, attempt: r.attempt, ok: r.ok === 1, status: r.status, error: r.error, ms: r.ms, at: r.at }));
}

// --- Digest settings ------------------------------------------------------------------------

export type DigestFrequency = "off" | "daily" | "weekly";
export type DigestSetting = { frequency: DigestFrequency; hour: number; weekday: number; timezone: string; nextAt: number | null; lastSentAt: number | null };

export const DIGEST_DEFAULT: DigestSetting = { frequency: "off", hour: 8, weekday: 1, timezone: "UTC", nextAt: null, lastSentAt: null };

type DigestDb = { frequency: string; hour: number; weekday: number; timezone: string; next_at: number | null; last_sent_at: number | null };
const digestOf = (r: DigestDb): DigestSetting => ({
  frequency: r.frequency === "daily" || r.frequency === "weekly" ? r.frequency : "off", hour: r.hour, weekday: r.weekday, timezone: r.timezone, nextAt: r.next_at, lastSentAt: r.last_sent_at,
});

export async function getDigest(db: D1Database, ownerId: number): Promise<DigestSetting> {
  const r = await db.prepare("SELECT frequency, hour, weekday, timezone, next_at, last_sent_at FROM digest_settings WHERE owner_id = ?").bind(ownerId).first<DigestDb>();
  return r === null ? { ...DIGEST_DEFAULT } : digestOf(r);
}

export async function setDigest(db: D1Database, ownerId: number, s: Omit<DigestSetting, "lastSentAt">, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO digest_settings (owner_id, frequency, hour, weekday, timezone, next_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner_id) DO UPDATE SET frequency = excluded.frequency, hour = excluded.hour, weekday = excluded.weekday,
         timezone = excluded.timezone, next_at = excluded.next_at, updated_at = excluded.updated_at`,
    )
    .bind(ownerId, s.frequency, s.hour, s.weekday, s.timezone, s.nextAt, now)
    .run();
}

/** Owners whose digest is due. */
export async function dueDigests(db: D1Database, now: number, max: number): Promise<Array<{ ownerId: number } & DigestSetting>> {
  const res = await db
    .prepare("SELECT owner_id, frequency, hour, weekday, timezone, next_at, last_sent_at FROM digest_settings WHERE frequency <> 'off' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?")
    .bind(now, max)
    .all<DigestDb & { owner_id: number }>();
  return (res.results ?? []).map((r) => ({ ownerId: r.owner_id, ...digestOf(r) }));
}

/**
 * Move a due digest on to `nextAt`, claiming it: only the run that saw it due at
 * `wasNext` moves it, so two runs can't both send it. True when this call claimed it.
 */
export async function advanceDigest(db: D1Database, ownerId: number, wasNext: number, nextAt: number, sentAt: number | null): Promise<boolean> {
  const r = await db
    .prepare("UPDATE digest_settings SET next_at = ?, last_sent_at = COALESCE(?, last_sent_at) WHERE owner_id = ? AND next_at = ? RETURNING owner_id")
    .bind(nextAt, sentAt, ownerId, wasNext)
    .first<{ owner_id: number }>();
  return r !== null;
}

export async function turnOffDigest(db: D1Database, ownerId: number, now: number): Promise<void> {
  await db.prepare("UPDATE digest_settings SET frequency = 'off', next_at = NULL, updated_at = ? WHERE owner_id = ?").bind(now, ownerId).run();
}

// --- Cleanup -------------------------------------------------------------------------------

/** Housekeeping: deliveries past 30 days, outbox rows of channels that are gone, and reading rows whose open is gone. */
export async function pruneAlerts(db: D1Database, now: number): Promise<number> {
  const res = await db.batch([
    db.prepare("DELETE FROM alert_deliveries WHERE at < ?").bind(now - 30 * 86_400_000),
    db.prepare("DELETE FROM alert_outbox WHERE NOT EXISTS (SELECT 1 FROM alert_channels c WHERE c.id = alert_outbox.channel_id AND c.status = 'active')"),
    db.prepare("DELETE FROM alert_outbox WHERE created_at < ?").bind(now - 2 * 86_400_000),
    // The open it belongs to aged out, was deleted with its page, or the page changed hands.
    db.prepare(
      "DELETE FROM page_reading WHERE NOT EXISTS (SELECT 1 FROM page_opens o WHERE o.page_id = page_reading.page_id AND o.load_id = page_reading.load_id AND o.owner_id = page_reading.owner_id)",
    ),
  ]);
  return res.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}
