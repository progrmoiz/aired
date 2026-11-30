/**
 * Talks to aired's public HTTP API (https://aired.sh/llms.txt). No Raycast
 * imports, so the tests run it with plain Node.
 *
 * Every request says it comes from this extension (User-Agent
 * aired-raycast/<version> (darwin)), so aired can count Raycast publishes
 * by source and OS. Nothing else about the Mac is sent.
 */

export const AIRED_ORIGIN = "https://aired.sh";
export const EXTENSION_VERSION = "1.0.0";
export const USER_AGENT = `aired-raycast/${EXTENSION_VERSION} (darwin)`;

export type Expiry = "86400" | "604800" | "2592000" | "permanent";

export type PublishResult = {
  id: string;
  url: string;
  update_token?: string;
  expiresAt: string | null;
  claim_url?: string;
};

export type PageInfo = {
  id: string;
  title: string | null;
  readCount: number;
  expiresAt: string | null;
};

export class AiredError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type Content = { html: string } | { markdown: string };

/** HTML, or Markdown when it looks like Markdown and has no HTML tags. */
export function contentFor(text: string, fileName?: string): Content {
  if (fileName !== undefined && /\.(md|markdown)$/i.test(fileName)) return { markdown: text };
  if (fileName !== undefined && /\.html?$/i.test(fileName)) return { html: text };
  const t = text.trim();
  if (/^<!doctype html|<html[\s>]|<body[\s>]|<\/(div|p|h[1-6]|script|style|table|svg)>/i.test(t)) return { html: text };
  if (/^(#{1,6} |[-*] |\d+\. |> )/m.test(t)) return { markdown: text };
  return { html: text };
}

function headers(apiKey: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { "User-Agent": USER_AGENT, "Content-Type": "application/json", ...extra };
  const key = (apiKey ?? "").trim().replace(/^bearer\s+/i, "");
  if (key !== "") h["Authorization"] = `Bearer ${key}`;
  return h;
}

async function readError(res: Response): Promise<AiredError> {
  let code = "http_" + res.status;
  let message = `aired answered ${res.status}.`;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    if (body.error && typeof body.error === "object") {
      const e = body.error as { code?: string; message?: string };
      code = e.code ?? code;
      message = e.message ?? message;
    } else if (typeof body.error === "string") {
      message = body.error;
      if (typeof body.code === "string") code = body.code;
    }
  } catch {
    // keep the generic message
  }
  if (code === "rate_limited") {
    message =
      "You've hit aired's publish limit for now (20 an hour without an account). Add an API key in the extension's settings, or try again later.";
  }
  return new AiredError(message, code, res.status);
}

export async function publish(
  content: Content,
  opts: { expiry: Expiry; apiKey?: string; title?: string },
  fetchFn: typeof fetch = fetch,
): Promise<PublishResult> {
  const body: Record<string, unknown> = { ...content };
  if (opts.title) body.title = opts.title;
  if (opts.expiry === "permanent") body.permanent = true;
  else body.ttl = Number(opts.expiry);
  const res = await fetchFn(`${AIRED_ORIGIN}/api/publish`, {
    method: "POST",
    headers: headers(opts.apiKey),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as PublishResult;
}

/** New content for an existing link: same URL, open tabs refresh. */
export async function update(
  id: string,
  content: Content,
  opts: { updateToken?: string; apiKey?: string },
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const body: Record<string, unknown> = { ...content };
  if (opts.updateToken) body.update_token = opts.updateToken;
  const res = await fetchFn(`${AIRED_ORIGIN}/api/pages/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: headers(opts.updateToken ? undefined : opts.apiKey, { "X-Aired-Request": "1" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await readError(res);
}

export async function remove(
  id: string,
  opts: { updateToken?: string; apiKey?: string },
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const h = headers(undefined, { "X-Aired-Request": "1" });
  const auth = opts.updateToken ?? (opts.apiKey ?? "").trim();
  if (auth) h["Authorization"] = `Bearer ${auth}`;
  const res = await fetchFn(`${AIRED_ORIGIN}/api/pages/${encodeURIComponent(id)}`, { method: "DELETE", headers: h });
  if (!res.ok && res.status !== 404) throw await readError(res);
}

/** Public facts about a page, or null when it's gone or expired. */
export async function pageInfo(id: string, fetchFn: typeof fetch = fetch): Promise<PageInfo | null> {
  const res = await fetchFn(`${AIRED_ORIGIN}/api/pages/${encodeURIComponent(id)}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw await readError(res);
  const b = (await res.json()) as { id: string; title?: string | null; readCount?: number; expiresAt?: string | null };
  return { id: b.id, title: b.title ?? null, readCount: b.readCount ?? 0, expiresAt: b.expiresAt ?? null };
}

/** "Expires in 6d", "in 5h", "never", "expired". */
export function expiryLabel(expiresAt: string | null, now = Date.now()): string {
  if (expiresAt === null) return "never expires";
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left <= 0) return "expired";
  const d = Math.floor(left / 86_400_000);
  if (d >= 1) return `expires in ${d}d`;
  const h = Math.floor(left / 3_600_000);
  if (h >= 1) return `expires in ${h}h`;
  return `expires in ${Math.max(1, Math.floor(left / 60_000))}m`;
}
