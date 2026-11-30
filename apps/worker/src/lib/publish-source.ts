/**
 * Where a publish came from, so the owner can see which front doors are
 * used (and how many publishers are on a Mac) without storing anything
 * about the person:
 *
 *   source  home | viewer | guide       aired.sh pages, from X-Aired-Source
 *           web                         another aired.sh page (the dashboard)
 *           cli                         the aired CLI (User-Agent aired/<ver>)
 *           mcp-stdio                   the local MCP server (aired-mcp/<ver>)
 *           raycast                     the Raycast extension (aired-raycast/<ver>)
 *           connector                   the hosted MCP over OAuth (Claude, ChatGPT)
 *           mcp-remote                  the hosted MCP with an API key or none
 *           http                        everything else: curl, scripts, AI apps
 *   os      mac | windows | linux | ios | android | other
 *
 * Only the family is kept, never the User-Agent itself. X-Aired-Source is
 * trusted only from the site's own origin, so a script can't claim to be
 * the viewer. pages.source and pages.os (migrations/0026_publish_source.sql)
 * are written once at create; the Analytics Engine dataset
 * `aired_publishes` (binding PUBLISHES) gets one point per publish and
 * update:
 *
 *   index1  source
 *   blob1   source
 *   blob2   os
 *   blob3   kind: create | update
 *   blob4   size bucket: <10k | <50k | <200k | <1m | 1m+
 *   blob5   signed in: yes | no
 *   blob6   UTC day, YYYY-MM-DD
 *   blob7   guide slug, for source guide (else "")
 *   double1 1
 *
 * GET /api/admin/publish-sources reads the totals back.
 *
 * No imports, so tests load it directly.
 */

export const PUBLISHES_DATASET = 'aired_publishes';

export const PUBLISH_SOURCES = ['home', 'viewer', 'guide', 'web', 'cli', 'raycast', 'mcp-stdio', 'connector', 'mcp-remote', 'http'] as const;
export type PublishSource = (typeof PUBLISH_SOURCES)[number];

export const OS_FAMILIES = ['mac', 'windows', 'linux', 'ios', 'android', 'other'] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];

export type PublishOrigin = { source: PublishSource; os: OsFamily; guide: string };

const SLUG = /^[a-z0-9-]{1,64}$/;

/**
 * The source and OS of a request. `origin` is the request's Origin header
 * and `site` the site's own origin (lib/origin.ts siteOrigin).
 */
export function publishOrigin(input: {
  userAgent: string | undefined;
  via: string | null;
  sourceHeader: string | undefined;
  origin: string | undefined;
  site: string;
}): PublishOrigin {
  const ua = input.userAgent ?? '';
  const os = osFamily(ua);
  if (ua === 'aired-mcp' || ua.startsWith('aired-mcp ')) {
    return { source: input.via === 'oauth' ? 'connector' : 'mcp-remote', os: 'other', guide: '' };
  }
  if (ua.startsWith('aired-mcp/')) return { source: 'mcp-stdio', os, guide: '' };
  if (ua.startsWith('aired/')) return { source: 'cli', os, guide: '' };
  if (ua.startsWith('aired-raycast/')) return { source: 'raycast', os, guide: '' };
  if (input.origin !== undefined && sameOrigin(input.origin, input.site)) {
    const header = (input.sourceHeader ?? '').trim().toLowerCase();
    if (header === 'home' || header === 'viewer') return { source: header, os, guide: '' };
    if (header.startsWith('guide:') && SLUG.test(header.slice(6))) return { source: 'guide', os, guide: header.slice(6) };
    if (header === 'guide') return { source: 'guide', os, guide: '' };
    return { source: 'web', os, guide: '' };
  }
  return { source: 'http', os, guide: '' };
}

function sameOrigin(a: string, b: string): boolean {
  return a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase();
}

/**
 * The OS family a User-Agent names. Browsers say it in their platform
 * part; the CLI and stdio MCP add Node's platform in parentheses
 * (`aired/1.14.0 (darwin; node 22)`). iPads that ask for desktop sites say
 * Macintosh, so they count as mac.
 */
export function osFamily(userAgent: string): OsFamily {
  const ua = userAgent;
  // Node's process.platform, lowercase (browsers write "Linux; Android").
  if (/\(darwin[;)]/.test(ua)) return 'mac';
  if (/\(win32[;)]/.test(ua)) return 'windows';
  if (/\((linux|freebsd|openbsd)[;)]/.test(ua)) return 'linux';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh|Mac OS X/.test(ua)) return 'mac';
  if (/Windows/.test(ua)) return 'windows';
  if (/CrOS/.test(ua)) return 'other';
  if (/Linux|X11/.test(ua)) return 'linux';
  return 'other';
}

export function sizeBucket(bytes: number): string {
  if (bytes < 10_000) return '<10k';
  if (bytes < 50_000) return '<50k';
  if (bytes < 200_000) return '<200k';
  if (bytes < 1_000_000) return '<1m';
  return '1m+';
}

export type PublishPoint = {
  indexes: [string];
  blobs: [string, string, string, string, string, string, string];
  doubles: [number];
};

export function publishPoint(
  o: PublishOrigin,
  kind: 'create' | 'update',
  bytes: number,
  signedIn: boolean,
  nowMs: number,
): PublishPoint {
  return {
    indexes: [o.source],
    blobs: [o.source, o.os, kind, sizeBucket(bytes), signedIn ? 'yes' : 'no', new Date(nowMs).toISOString().slice(0, 10), o.guide],
    doubles: [1],
  };
}

/** Publishes per day, source, OS, kind and signed in, over the last `days` days (1 to 90). */
export function publishSourceQuery(days: number): string {
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('days must be 1 to 90');
  return (
    `SELECT blob6 AS day, blob1 AS source, blob2 AS os, blob3 AS kind, blob5 AS signed_in, SUM(_sample_interval) AS publishes ` +
    `FROM ${PUBLISHES_DATASET} WHERE timestamp > NOW() - INTERVAL '${days}' DAY ` +
    `GROUP BY day, source, os, kind, signed_in ORDER BY day DESC, publishes DESC FORMAT JSON`
  );
}
