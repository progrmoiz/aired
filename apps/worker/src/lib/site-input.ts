/**
 * The ways a site arrives at POST /api/sites and PUT /api/pages/:id/site
 * (routes/sites.ts), turned into one shape:
 *
 * - a .zip as the body (application/zip), its options as base64url JSON in
 *   X-Aired-Options (the CLI and dashboard; the zip is read once);
 * - a form (multipart/form-data) with the zip as `site` and the options as
 *   JSON in `options` (curl -F site=@site.zip);
 * - JSON with `files`, a map of path to content: a string for text, or
 *   { base64 } for binary (the MCP tool, agents).
 *
 * Options are the publish ones: title, pin, ttl, reads, permanent,
 * project, message. Anything else is dropped (html, markdown and deck most
 * of all: a site's page is its index.html).
 *
 * No imports beyond types, so tests load it directly.
 */

import type { SiteLimitsLike, SiteProblem } from "./site-files.ts";

/** Most a JSON site body may be: base64 makes binary a third bigger, and JSON is parsed whole. */
export const SITE_JSON_MAX_BYTES = 21 * 1024 * 1024;

/** The update token never comes in the body: PUT checks X-Update-Token or Bearer before reading it. */
const OPTION_KEYS = ["title", "pin", "ttl", "reads", "permanent", "project", "message"] as const;

/** Only the publish options from a client's object. */
export function pickOptions(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of OPTION_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** The X-Aired-Options header: base64url of a JSON object. Null when it's missing; an error string when it's bad. */
export function optionsFromHeader(value: string | undefined | null): Record<string, unknown> | string {
  if (value === undefined || value === null || value.trim() === "") return {};
  if (value.length > 16 * 1024 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value.trim())) return "X-Aired-Options must be base64url-encoded JSON.";
  try {
    const s = value.trim().replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "X-Aired-Options must be a JSON object.";
    return pickOptions(parsed);
  } catch {
    return "X-Aired-Options must be base64url-encoded JSON.";
  }
}

const enc = new TextEncoder();

function decodeBase64(s: string): Uint8Array | null {
  const clean = s.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) return null;
  try {
    const std = clean.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const bin = atob(std + "=".repeat((4 - (std.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * A JSON files map as a list of files, sizes checked before anything is
 * decoded (a base64 string's length says how big it will be). Order is the
 * map's. The path rules come after (lib/site-files.ts vetSiteFiles).
 */
export function filesFromMap(
  files: unknown,
  limits: SiteLimitsLike,
): { ok: true; files: Array<{ path: string; bytes: Uint8Array }> } | { ok: false; problem: SiteProblem } {
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    return { ok: false, problem: { code: "invalid_input", message: 'files must be an object of path to content: { "index.html": "<!doctype html>…", "logo.png": { "base64": "…" } }.' } };
  }
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length > limits.files * 3 + 200) {
    return { ok: false, problem: { code: "too_many_files", message: `The site has ${entries.length} files; this plan allows ${limits.files}.` } };
  }
  const out: Array<{ path: string; bytes: Uint8Array }> = [];
  let total = 0;
  for (const [path, value] of entries) {
    let bytes: Uint8Array | null;
    if (typeof value === "string") {
      // UTF-8 is at most 3 bytes per UTF-16 unit: refuse a string that can't fit before encoding it.
      if (value.length > limits.fileBytes) return tooBig(path, limits);
      bytes = enc.encode(value);
    } else if (typeof value === "object" && value !== null && typeof (value as { base64?: unknown }).base64 === "string") {
      const b64 = (value as { base64: string }).base64;
      if (Math.floor((b64.length * 3) / 4) > limits.fileBytes + 3) return tooBig(path, limits);
      bytes = decodeBase64(b64);
      if (bytes === null) return { ok: false, problem: { code: "invalid_input", message: `${path}: base64 isn't valid.`, path } };
    } else {
      return { ok: false, problem: { code: "invalid_input", message: `${path}: give a string (text) or { "base64": "…" } (binary).`, path } };
    }
    if (bytes.byteLength > limits.fileBytes) return tooBig(path, limits);
    total += bytes.byteLength;
    if (total > limits.bytes) return { ok: false, problem: { code: "site_too_large", message: `The site is over ${mb(limits.bytes)}, the most this plan allows.` } };
    out.push({ path, bytes });
  }
  return { ok: true, files: out };
}

const tooBig = (path: string, limits: SiteLimitsLike): { ok: false; problem: SiteProblem } => ({
  ok: false,
  problem: { code: "site_too_large", message: `${path} is over ${mb(limits.fileBytes)}, the most one file can be on this plan.`, path },
});

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;
