/**
 * Visits to aired.sh's own pages: which page, and which site sent the person,
 * as a name. apps/web/app.js reports one per arrival from outside (POST
 * /api/site-visit), and the site's publish forms send the same fields in
 * X-Aired-From, so a publish counts under the visit that led to it. Only
 * daily totals are kept (lib/site-counts.ts), never a visit.
 *
 * No imports, so tests load it directly.
 */

/** Every page that loads app.js (test/site-visit.test.ts compares this with apps/web). */
export const SITE_PAGES: readonly string[] = [
  'home', 'gallery', 'trending',
  'abuse', 'aired-vs-chatgpt-sites', 'aired-vs-claude-artifacts', 'aired-vs-docsend', 'aired-vs-netlify-drop',
  'aired-vs-pagelive', 'aired-vs-papermark', 'aired-vs-tiiny-host', 'alternatives',
  'chatgpt-sites-alternative', 'claim', 'client-reports', 'connect', 'device', 'docs', 'docsend-alternative',
  'guides', 'html-to-link', 'html-to-url', 'html-viewer', 'netlify-drop-alternative', 'password-protect-html',
  'pricing', 'privacy', 'proposals', 'publish-from-claude-code', 'publish-from-cursor', 'refunds',
  'share-chatgpt-html', 'share-claude-artifacts', 'share-gemini-canvas', 'share-html-privately',
  'share-html-with-client', 'share-slides', 'share-vite-app', 'teams', 'templates', 'terms',
  'tiiny-host-alternative',
];

/** Sources with a fixed name; anything else is a host somebody sent. */
export const isNamedSource = (source: string): boolean =>
  source === 'direct' || source === 'inside' || source === 'unknown' || source.startsWith('tag:') || NAMED.some(([, name]) => name === source);

/** A path on the site as its page's name, or 'other'. */
export function visitPage(path: unknown): string {
  if (path === '/') return 'home';
  if (typeof path !== 'string' || path === '/home') return 'other';
  const name = path.replace(/^\//, '').replace(/\/$/, '').replace(/\.html$/, '');
  return SITE_PAGES.includes(name) ? name : 'other';
}

/** Sites with more than one address, or that say who they are only in utm_source. */
const NAMED: readonly [RegExp, string][] = [
  [/^(?:[a-z0-9-]+\.)?(?:chatgpt\.com|chat\.openai\.com)$|^com\.openai\.chatgpt$/, 'chatgpt'],
  [/^(?:[a-z0-9-]+\.)?claude\.(?:ai|com)$|^com\.anthropic\.claude$/, 'claude'],
  [/^gemini\.google\.com$/, 'gemini'],
  [/^(?:[a-z0-9-]+\.)?(?:grok\.com|x\.ai)$/, 'grok'],
  [/^(?:[a-z0-9-]+\.)?perplexity(?:\.ai)?$/, 'perplexity'],
  [/^copilot\.(?:microsoft\.com|com)$/, 'copilot'],
  [/^(?:www\.|news\.)?google\.(?:com|[a-z]{2}|com?\.[a-z]{2})$|^com\.google\.android\.googlequicksearchbox$/, 'google'],
  [/^(?:[a-z0-9-]+\.)?bing\.com$/, 'bing'],
  [/^(?:[a-z0-9-]+\.)?duckduckgo\.com$/, 'duckduckgo'],
  [/^t\.co$|^(?:[a-z0-9-]+\.)?(?:x|twitter)\.com$|^com\.twitter\.android$/, 'x'],
  [/^(?:[a-z0-9-]+\.)?reddit\.com$|^com\.reddit\.frontpage$/, 'reddit'],
  [/^news\.ycombinator\.com$/, 'hackernews'],
  [/^(?:[a-z0-9-]+\.)?(?:youtube\.com|youtu\.be)$/, 'youtube'],
  [/^(?:[a-z0-9-]+\.)?(?:linkedin\.com|lnkd\.in)$/, 'linkedin'],
  [/^(?:[a-z0-9-]+\.)?facebook\.com$/, 'facebook'],
  [/^(?:[a-z0-9-]+\.)?instagram\.com$/, 'instagram'],
  [/^(?:[a-z0-9-]+\.)?github\.com$/, 'github'],
];

const HOST = /^(?=.{4,100}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;

const hostOf = (raw: unknown): string | null => {
  const host = typeof raw === 'string' ? raw.toLowerCase() : '';
  return HOST.test(host) ? host : null;
};
const nameOf = (host: string | null): string | null => (host === null ? null : (NAMED.find(([re]) => re.test(host))?.[1] ?? null));

/**
 * The name a visit is counted under. `from` is the referrer's host, or
 * `inside` (another page of the site). Published pages send no referrer, so
 * only their tagged links (the badge) are told apart from `direct`.
 * `utm` (utm_source) counts only when it's a site named above: ChatGPT adds
 * utm_source=chatgpt.com, and anything else is somebody's own label.
 */
export function sourceName(v: { from?: unknown; utm?: unknown }, siteHost: string): string {
  if (v.from === 'inside') return 'inside';
  const labelled = nameOf(hostOf(v.utm));
  if (labelled !== null) return labelled;
  const host = hostOf(v.from)?.replace(/^www\./, '') ?? null;
  if (host === null) return 'direct';
  if (host === siteHost) return 'inside';
  return nameOf(host) ?? host;
}
