/**
 * PDF documents and data rooms: what each plan gets (lib/entitlements.ts).
 * These are the switches the owner prices with; change them here, not in the
 * routes. No imports, so tests load it directly.
 *
 * Documents: Free uploads up to 10 MB and shows up to 50 pages; Pro 50 MB and
 * 300 pages (the open beacon's slide cap, lib/opens.ts MAX_SLIDE). Which
 * page each visit reached is on every plan; seconds per page and per person
 * follow the opens plan (lib/open-limits.ts `slides`, Pro).
 *
 * Rooms: Free keeps 1 room of up to 3 items; Pro 100 rooms of 200 items.
 */

export type DocLimits = {
  /** Largest PDF one upload can be. */
  maxBytes: number;
  /** Pages the viewer shows; a longer document shows its first ones and says so. */
  maxPages: number;
};

export type RoomLimits = {
  /** Rooms the account can keep (deleted ones don't count). */
  rooms: number;
  /** Items one room can hold. */
  items: number;
  /** People and domains on one room's list. */
  people: number;
};

export const DOC_LIMITS: { free: DocLimits; pro: DocLimits } = {
  free: { maxBytes: 10 * 1024 * 1024, maxPages: 50 },
  pro: { maxBytes: 50 * 1024 * 1024, maxPages: 300 },
};

export const ROOM_LIMITS: { free: RoomLimits; pro: RoomLimits } = {
  free: { rooms: 1, items: 3, people: 10 },
  pro: { rooms: 100, items: 200, people: 500 },
};

/** The largest PDF any plan takes: the body cap for document uploads (middleware/api-contract.ts). */
export const DOC_MAX_BYTES = DOC_LIMITS.pro.maxBytes;

/**
 * A PDF sent as base64 inside JSON (the MCP's publish_document, which has no
 * file upload): capped lower, since the whole string sits in memory as JSON.
 */
export const DOC_JSON_MAX_BYTES = 15 * 1024 * 1024;

/**
 * How long the viewer's link to a document's file works: it fetches the file
 * once, right after the page loads, and a reload gets a new link. Short, so a
 * copied link is soon useless.
 */
export const DOC_VIEW_GRANT_SECONDS = 15 * 60;
/** How long the Download button's link works (only when downloads are on). */
export const DOC_DOWNLOAD_GRANT_SECONDS = 2 * 3600;

/** How long a room's PIN or email cookie lets a browser in. */
export const ROOM_COOKIE_SECONDS = 12 * 3600;
/** How long a room load's tokens (item links, activity beacon) work. */
export const ROOM_TOKEN_SECONDS = 12 * 3600;
/** Room activity is kept this long. */
export const ROOM_VIEWS_KEEP_DAYS = 90;
/** New room loads one room records in 24 hours. */
export const ROOM_LOADS_PER_DAY = 5000;
/** Room loads one network records per room in 24 hours. */
export const ROOM_LOADS_PER_NETWORK_DAY = 100;
/** Beacons one room load can send. */
export const ROOM_BEATS_PER_LOAD = 600;
/** Visible time one room load can claim on one item. */
export const ROOM_MAX_ITEM_MS = 4 * 60 * 60 * 1000;
/** A room's name, at most. */
export const ROOM_NAME_MAX = 120;
