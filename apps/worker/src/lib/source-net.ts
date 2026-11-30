/**
 * Fetching a data source's URL without letting it reach anything it
 * shouldn't (server-side request forgery).
 *
 * Every request, and every redirect it gets, is checked before it is sent:
 * - https only, on the default port, with no user:password in the URL;
 * - the host is a public name or a public IP: never loopback, private
 *   (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16,
 *   fe80::/10, where cloud metadata lives), CGNAT, multicast, documentation
 *   or reserved ranges, IPv4 hidden in IPv6 (mapped, NAT64, 6to4, Teredo),
 *   or a name that only means something inside a network (localhost,
 *   .local, .internal, metadata names, single labels);
 * - never aired itself (its own host, and any /cdn-cgi/ path, Cloudflare's
 *   internal endpoints on every zone);
 * - a name must resolve (DNS over HTTPS) only to public addresses, so a
 *   name pointed at 127.0.0.1 or 169.254.169.254 is refused too.
 * Redirects are followed by hand (at most MAX_REDIRECTS), each new URL
 * checked as above; only GETs follow them, and a redirect to another origin
 * carries none of the request's credentials (only Accept, User-Agent and
 * API version headers). The answer is read with a byte
 * cap and the whole thing has a deadline.
 *
 * No runtime imports beyond the limits, so tests load it directly.
 */

import { MAX_REDIRECTS } from "./source-limits.ts";

/**
 * Why a fetch failed. The last four are MCP sources' (lib/source-mcp.ts):
 * the tool isn't read-only (the run pauses the source), the server needs
 * sign-in and has none, its sign-in must be redone, or the tool answered
 * with an error.
 */
export type FetchErrorCode = "blocked_url" | "timeout" | "too_large" | "http_error" | "network" | "dns" | "not_read_only" | "auth_required" | "reconnect" | "tool_error";

export class SourceFetchError extends Error {
  code: FetchErrorCode;
  status: number | undefined;
  /** A 401's WWW-Authenticate header (an MCP server's sign-in challenge); never a secret. */
  challenge: string | undefined;
  constructor(code: FetchErrorCode, message: string, status?: number, challenge?: string) {
    super(message);
    this.name = "SourceFetchError";
    this.code = code;
    this.status = status;
    this.challenge = challenge;
  }
}

const BLOCKED_NAMES = new Set(["localhost", "metadata", "metadata.google.internal", "instance-data", "instance-data.ec2.internal", "kubernetes", "kubernetes.default"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".private", ".arpa", ".test", ".invalid", ".example", ".onion", ".localdomain"];

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

/** Whether an IPv4 address is on the public internet. */
export function publicIpv4(host: string): boolean {
  const p = ipv4Parts(host);
  if (p === null) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** An IPv6 address as eight 16-bit groups, or null when it isn't one. */
function ipv6Groups(host: string): number[] | null {
  let h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h.includes("%")) return null; // zone ids are never public
  // A dotted IPv4 tail (::ffff:1.2.3.4) becomes two groups.
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (tail) {
    const p = ipv4Parts(tail[1]!);
    if (p === null) return null;
    h = h.slice(0, -tail[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(h)) return null;
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((g) => g.length === 0 || g.length > 4)) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** Whether an IPv6 address is on the public internet (IPv4 inside it is checked as IPv4). */
export function publicIpv6(host: string): boolean {
  const g = ipv6Groups(host);
  if (g === null) return false;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return publicIpv4(v4(g[6]!, g[7]!)); // mapped / compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return false; // NAT64
  if (g[0] === 0x2002) return false; // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return false; // site-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/**
 * Text from a remote server made safe to store and show: control characters
 * (C0, DEL and C1, so ESC sequences too) become spaces, so an error or a
 * description can't move a terminal's cursor or rewrite its screen.
 */
// eslint-disable-next-line no-control-regex
export const plainText = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

export type UrlCheck = { ok: true; url: URL; ip: boolean } | { ok: false; error: string };

/**
 * The first check, before any network: scheme, port, credentials and host.
 * `ownHosts` are aired's own hosts (siteOrigin), never fetched.
 */
export function checkSourceUrl(raw: string, ownHosts: readonly string[] = []): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "That isn't a URL." };
  }
  if (url.protocol !== "https:") return { ok: false, error: "Only https:// URLs can be fetched." };
  if (url.username !== "" || url.password !== "") return { ok: false, error: "Put credentials in a secret header, not in the URL." };
  if (url.port !== "" && url.port !== "443") return { ok: false, error: "Only the default https port (443) can be fetched." };
  if (url.pathname.toLowerCase().startsWith("/cdn-cgi/")) return { ok: false, error: "That address can't be fetched." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) {
    return publicIpv6(host) ? { ok: true, url, ip: true } : { ok: false, error: "That address is private or reserved, so it can't be fetched." };
  }
  if (ipv4Parts(host) !== null) {
    return publicIpv4(host) ? { ok: true, url, ip: true } : { ok: false, error: "That address is private or reserved, so it can't be fetched." };
  }
  if (!host.includes(".") || BLOCKED_NAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, error: "That host is only reachable inside a network, so it can't be fetched." };
  }
  if (ownHosts.some((h) => host === h || host.endsWith(`.${h}`))) return { ok: false, error: "A source can't fetch aired itself." };
  // The worker's own workers.dev address (and its preview versions).
  if (/(^|[.-])aired\.[a-z0-9-]+\.workers\.dev$/.test(host)) return { ok: false, error: "A source can't fetch aired itself." };
  return { ok: true, url, ip: false };
}

/** Looks up a name's addresses: A and AAAA, every address in the answer. */
export type Resolver = (host: string) => Promise<string[]>;

/** DNS over HTTPS with Cloudflare's resolver (a fixed, public host). */
export function dohResolver(fetcher: typeof fetch = fetch): Resolver {
  return async (host) => {
    const out: string[] = [];
    for (const type of ["A", "AAAA"]) {
      const res = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new SourceFetchError("dns", `Couldn't look up ${host}.`);
      const j = (await res.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
      for (const a of j.Answer ?? []) if (a.type === 1 || a.type === 28) out.push(a.data);
    }
    return out;
  };
}

/** Throws unless every address the name has is public (and it has one). */
export async function assertPublicHost(host: string, resolve: Resolver): Promise<void> {
  let addrs: string[];
  try {
    addrs = await resolve(host);
  } catch (err) {
    if (err instanceof SourceFetchError) throw err;
    throw new SourceFetchError("dns", `Couldn't look up ${host}.`);
  }
  if (addrs.length === 0) throw new SourceFetchError("dns", `${host} doesn't resolve to an address.`);
  for (const a of addrs) {
    const ok = a.includes(":") ? publicIpv6(a) : publicIpv4(a);
    if (!ok) throw new SourceFetchError("blocked_url", `${host} points at a private address, so it can't be fetched.`);
  }
}

export type SafeFetchOptions = {
  /** When the whole run must be done (Date.now() ms). */
  deadline: number;
  /** Bytes left to read for this run; the answer is cut off (and fails) past it. */
  maxBytes: number;
  ownHosts: readonly string[];
  resolve: Resolver;
  fetcher?: typeof fetch;
  /**
   * Stop reading once this says the answer is complete (an MCP server's
   * event stream, which may stay open after its reply). Gets each new chunk
   * of text once, so it can keep its own state in linear time; the byte cap
   * and deadline still apply. It may throw to fail the read.
   */
  stopWhen?: (chunk: string) => boolean;
};

/**
 * Headers that may follow a redirect to another origin. Everything else
 * (Authorization, a url source's secret headers, apikey,
 * Neon-Connection-String, cookies) is dropped there.
 */
const REDIRECT_SAFE_HEADERS = new Set(["accept", "user-agent", "x-github-api-version", "notion-version", "range-unit"]);

function redirectHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers ?? {}).forEach((v, k) => {
    if (REDIRECT_SAFE_HEADERS.has(k.toLowerCase())) out[k] = v;
  });
  return out;
}

/** `raw` is the body's bytes, when it was read whole (not with stopWhen): images, for instance. */
export type SafeResponse = { status: number; headers: Headers; text: string; bytes: number; url: string; raw?: Uint8Array };

async function readCapped(res: Response, maxBytes: number, stopWhen?: (chunk: string) => boolean): Promise<{ text: string; bytes: number; raw?: Uint8Array }> {
  const declared = Number(res.headers.get("Content-Length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) throw new SourceFetchError("too_large", `The answer is over ${Math.round(maxBytes / 1024)} KB.`);
  if (res.body === null) return { text: "", bytes: 0 };
  const reader = res.body.getReader();
  if (stopWhen !== undefined) {
    // Decoded as it comes, so the check sees each chunk once.
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === "TimeoutError" || name === "AbortError") throw new SourceFetchError("timeout", "The source took too long to answer.");
        throw new SourceFetchError("network", "The answer was cut off.");
      }
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SourceFetchError("too_large", `The answer is over ${Math.round(maxBytes / 1024)} KB.`);
      }
      const piece = decoder.decode(chunk.value, { stream: true });
      text += piece;
      let done: boolean;
      try {
        done = stopWhen(piece);
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
      if (done) {
        await reader.cancel().catch(() => {});
        return { text, bytes };
      }
    }
    return { text: text + decoder.decode(), bytes };
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new SourceFetchError("too_large", `The answer is over ${Math.round(maxBytes / 1024)} KB.`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return { text: new TextDecoder().decode(all), bytes, raw: all };
}

/**
 * fetch(), checked as the module comment says. Non-2xx answers throw
 * http_error with the status (the body isn't kept: it can echo secrets).
 */
export async function safeFetch(rawUrl: string, init: RequestInit, opts: SafeFetchOptions): Promise<SafeResponse> {
  const fetcher = opts.fetcher ?? fetch;
  const method = (init.method ?? "GET").toUpperCase();
  let current = rawUrl;
  let sent: RequestInit = init;
  for (let hop = 0; ; hop++) {
    const check = checkSourceUrl(current, opts.ownHosts);
    if (!check.ok) throw new SourceFetchError("blocked_url", check.error);
    if (!check.ip) await assertPublicHost(check.url.hostname.replace(/\.$/, ""), opts.resolve);
    const left = opts.deadline - Date.now();
    if (left <= 0) throw new SourceFetchError("timeout", "The source took too long to answer.");
    let res: Response;
    try {
      res = await fetcher(check.url.toString(), { ...sent, redirect: "manual", signal: AbortSignal.timeout(left) });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") throw new SourceFetchError("timeout", "The source took too long to answer.");
      throw new SourceFetchError("network", `Couldn't reach ${check.url.hostname}.`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("Location")) {
      await res.body?.cancel().catch(() => {});
      if (method !== "GET" && method !== "HEAD") throw new SourceFetchError("http_error", "The source answered with a redirect.", res.status);
      if (hop >= MAX_REDIRECTS) throw new SourceFetchError("http_error", "The source redirected too many times.", res.status);
      const next = new URL(res.headers.get("Location")!, check.url);
      // Another origin gets none of the secrets the first request carried.
      if (next.origin !== check.url.origin) sent = { ...sent, headers: redirectHeaders(sent.headers) };
      current = next.toString();
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => {});
      const challenge = res.status === 401 ? (res.headers.get("WWW-Authenticate") ?? undefined)?.slice(0, 2000) : undefined;
      throw new SourceFetchError("http_error", `The source answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`, res.status, challenge);
    }
    const body = await readCapped(res, opts.maxBytes, opts.stopWhen);
    return { status: res.status, headers: res.headers, text: body.text, bytes: body.bytes, url: check.url.toString(), ...(body.raw !== undefined ? { raw: body.raw } : {}) };
  }
}
