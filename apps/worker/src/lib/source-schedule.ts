/**
 * When a source runs on its own, and how long it waits after failing.
 *
 * Stored as one string: manual, 5m, 15m, hourly, daily@HH:MM or
 * weekly@D@HH:MM (D: 0 Sunday … 6 Saturday), times in UTC. The API takes
 * { schedule, at, day } and gives back the string plus a sentence.
 *
 * No runtime imports beyond the limits, so tests load it directly.
 */

import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, SCHEDULE_KINDS, type ScheduleKind } from "./source-limits.ts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type ParsedSchedule = { ok: true; schedule: string; kind: ScheduleKind } | { ok: false; error: string };

/** { schedule: "daily", at: "09:00" } or "daily@09:00" as the stored string. */
export function parseSchedule(input: { schedule?: unknown; at?: unknown; day?: unknown }): ParsedSchedule {
  const raw = input.schedule ?? "manual";
  if (typeof raw !== "string") return { ok: false, error: "schedule is manual, 5m, 15m, hourly, daily or weekly" };
  const stored = /^(daily|weekly)@/.exec(raw);
  if (stored) {
    const parts = raw.split("@");
    if (parts[0] === "daily" && parts.length === 2) return parseSchedule({ schedule: "daily", at: parts[1] });
    if (parts[0] === "weekly" && parts.length === 3) return parseSchedule({ schedule: "weekly", day: Number(parts[1]), at: parts[2] });
    return { ok: false, error: "That schedule isn't one aired knows." };
  }
  if (!(SCHEDULE_KINDS as readonly string[]).includes(raw)) return { ok: false, error: `schedule is one of ${SCHEDULE_KINDS.join(", ")}` };
  const kind = raw as ScheduleKind;
  if (kind !== "daily" && kind !== "weekly") return { ok: true, schedule: kind, kind };
  const at = input.at ?? "06:00";
  if (typeof at !== "string" || !HHMM.test(at)) return { ok: false, error: "at is a UTC time, HH:MM (like 09:00)" };
  if (kind === "daily") return { ok: true, schedule: `daily@${at}`, kind };
  let day: number;
  if (typeof input.day === "number" && Number.isInteger(input.day) && input.day >= 0 && input.day <= 6) day = input.day;
  else if (input.day === undefined) day = 1;
  else if (typeof input.day === "string" && DAYS.includes(input.day.slice(0, 3).toLowerCase() as never)) day = DAYS.indexOf(input.day.slice(0, 3).toLowerCase() as never);
  else return { ok: false, error: "day is a weekday: mon, tue, … or 0 (Sunday) to 6" };
  return { ok: true, schedule: `weekly@${day}@${at}`, kind };
}

export function scheduleKind(schedule: string): ScheduleKind {
  const k = schedule.split("@")[0] as ScheduleKind;
  return (SCHEDULE_KINDS as readonly string[]).includes(k) ? k : "manual";
}

const INTERVALS: Partial<Record<ScheduleKind, number>> = { "5m": 5 * 60_000, "15m": 15 * 60_000, hourly: 3600_000 };

/** When a schedule runs next after `fromMs`, or null for manual. */
export function nextRunAt(schedule: string, fromMs: number): number | null {
  const kind = scheduleKind(schedule);
  if (kind === "manual") return null;
  const every = INTERVALS[kind];
  if (every !== undefined) return fromMs + every;
  const parts = schedule.split("@");
  const [hh, mm] = (parts[parts.length - 1] ?? "06:00").split(":").map(Number) as [number, number];
  const d = new Date(fromMs);
  const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm);
  if (kind === "daily") return at > fromMs ? at : at + 86_400_000;
  const want = Number(parts[1]);
  let days = (want - d.getUTCDay() + 7) % 7;
  if (days === 0 && at <= fromMs) days = 7;
  return at + days * 86_400_000;
}

/** The schedule in words: "Every 5 minutes", "Daily at 09:00 UTC". */
export function describeSchedule(schedule: string): string {
  const kind = scheduleKind(schedule);
  const parts = schedule.split("@");
  switch (kind) {
    case "manual":
      return "Only when refreshed";
    case "5m":
      return "Every 5 minutes";
    case "15m":
      return "Every 15 minutes";
    case "hourly":
      return "Every hour";
    case "daily":
      return `Daily at ${parts[1]} UTC`;
    case "weekly":
      return `${DAY_NAMES[Number(parts[1])] ?? "Monday"}s at ${parts[2]} UTC`;
  }
}

/** How long to wait after `failures` failed runs in a row (1, 2, …): 5 min, 10, 20 … at most a day. */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 20));
}

/** The UTC day, for counting runs per day. */
export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}
