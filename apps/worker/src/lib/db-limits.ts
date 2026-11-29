/**
 * Limits for the page data API (aired.db, aired.room, datasets), per plan,
 * in one place, like lib/collect-limits.ts. The numbers are proposals until
 * the owner signs them off; pricing.html says nothing about them yet.
 * Change them here, not in the routes. No imports, so tests load it directly.
 */

export type DbLimits = {
  /** Documents a page's collections can hold at once, all collections together. */
  rows: number;
  /** Bytes of JSON one document can be. */
  rowBytes: number;
  /** Bytes of document JSON a page can hold at once. */
  storedBytes: number;
  /** Rows one viewer can have written on one page (all collections), so one visitor can't fill it. */
  rowsPerViewer: number;
  /** Rows one network can have written on one page: clearing cookies makes a new anonymous viewer, not a new network. */
  rowsPerNetwork: number;
  /** Paths a page's rules can name. */
  rules: number;
  /** Writes one viewer can make on one page in a minute. */
  viewerWritesPerMinute: number;
  /** Writes everyone together can make on one page in a minute. */
  pageWritesPerMinute: number;
  /** Open tabs one page can push to at once; past it, tabs fall back to polling. */
  connections: number;
  /** Named datasets a page can hold (writePageData). */
  datasets: number;
  /** Bytes of JSON one dataset can be. */
  datasetBytes: number;
};

export const DB_LIMITS: { free: DbLimits; pro: DbLimits } = {
  free: {
    rows: 1_000,
    rowBytes: 8 * 1024,
    storedBytes: 2 * 1024 * 1024,
    rowsPerViewer: 100,
    rowsPerNetwork: 300,
    rules: 20,
    viewerWritesPerMinute: 30,
    pageWritesPerMinute: 300,
    connections: 100,
    datasets: 5,
    datasetBytes: 256 * 1024,
  },
  pro: {
    rows: 50_000,
    rowBytes: 32 * 1024,
    storedBytes: 50 * 1024 * 1024,
    rowsPerViewer: 1_000,
    rowsPerNetwork: 3_000,
    rules: 50,
    viewerWritesPerMinute: 60,
    pageWritesPerMinute: 1_200,
    connections: 1_000,
    datasets: 50,
    datasetBytes: 1024 * 1024,
  },
};

/** Pages without an owner have no database; their open tabs still get pushes up to this many. */
export const ANONYMOUS_CONNECTIONS = 50;

/**
 * Write limits the same on every plan, durable in D1 rate_limits:
 *   network: one address (IPv6 by /64) on one page, so clearing cookies
 *     (a new anonymous viewer) doesn't get round the viewer limit.
 */
export const DB_NETWORK_WRITES = { limit: 120, windowSeconds: 60 } as const;

/** Dataset writes one page takes an hour (writePageData), so a data source in a loop can't hammer open tabs. */
export const DATASET_WRITES = { limit: 240, windowSeconds: 3600 } as const;

/** Rows one list() or query returns at most. */
export const DB_LIST_MAX = 500;
/** Rows the export holds at most. */
export const DB_EXPORT_MAX = 50_000;
/** where() clauses one query can have. */
export const DB_WHERE_MAX = 3;

/** Nesting depth of one document: { a: { b: [ ... ] } } is 3. */
export const DB_ROW_MAX_DEPTH = 8;

/** Bytes of JSON one tab's presence state can be (aired.room.presence). Nothing is stored. */
export const PRESENCE_MAX_BYTES = 1024;
/** Bytes of JSON one aired.room.emit payload can be. */
export const EMIT_MAX_BYTES = 4 * 1024;
/** Open sockets one viewer (all their tabs) and one network can hold in one page's room. */
export const ROOM_SOCKETS_PER_VIEWER = 10;
export const ROOM_SOCKETS_PER_NETWORK = 50;

/** Messages one tab can send its room in ROOM_MESSAGE_WINDOW_MS (presence and emits together). */
export const ROOM_MESSAGES_PER_WINDOW = 40;
export const ROOM_MESSAGE_WINDOW_MS = 10_000;

/**
 * How often a tab that couldn't open a socket polls a collection it
 * watches with onSnapshot, in seconds, while it's showing.
 */
export const DB_POLL_SECONDS = 5;

/** How long the viewer token for aired.db lasts. A reload gets a new one. */
export const DB_TOKEN_SECONDS = 7 * 24 * 3600;
/**
 * The same for a viewer the page knows by name or email (email and aired
 * kinds): a day, so "Stop saving as me" or leaving the list ends an open
 * tab's identity within a day rather than a week.
 */
export const DB_NAMED_TOKEN_SECONDS = 24 * 3600;

/** How long "save as you" lasts on one page before the viewer is asked again. */
export const SIGN_IN_CONSENT_SECONDS = 180 * 24 * 3600;
