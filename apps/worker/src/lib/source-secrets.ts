/**
 * A source's secrets (API tokens, secret headers, database keys): kept
 * encrypted, never handed back, and kept out of logs and error messages.
 *
 * Encryption is AES-256-GCM with a key derived (HKDF-SHA-256) from the
 * worker secret SOURCES_KEY, or from SESSION_SECRET when that isn't set
 * (local dev; set SOURCES_KEY in production so rotating sessions doesn't
 * lose every source's secrets). The source id is the additional data, so
 * a ciphertext copied onto another source doesn't decrypt.
 * Stored as `v1.<iv>.<ciphertext>`, base64url.
 *
 * No runtime imports, so tests load it directly.
 */

export type Secrets = Record<string, string>;

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

export type SecretsEnv = { SOURCES_KEY?: string; SESSION_SECRET: string };

async function keyFor(env: SecretsEnv): Promise<CryptoKey> {
  const material = env.SOURCES_KEY && env.SOURCES_KEY.length >= 16 ? env.SOURCES_KEY : env.SESSION_SECRET;
  if (typeof material !== "string" || material.length < 16) throw new Error("SOURCES_KEY (or SESSION_SECRET) is missing or too short");
  const base = await crypto.subtle.importKey("raw", enc.encode(material), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("aired-sources"), info: enc.encode("secrets:v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSecrets(env: SecretsEnv, sourceId: string, secrets: Secrets): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(sourceId) }, await keyFor(env), enc.encode(JSON.stringify(secrets)));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

export async function decryptSecrets(env: SecretsEnv, sourceId: string, stored: string | null): Promise<Secrets> {
  if (stored === null || stored === "") return {};
  const [v, iv, ct] = stored.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("unknown secrets format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: enc.encode(sourceId) }, await keyFor(env), fromB64url(ct));
  const parsed: unknown = JSON.parse(dec.decode(plain));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Secrets = {};
  for (const [k, val] of Object.entries(parsed)) if (typeof val === "string") out[k] = val;
  return out;
}

/** Which secrets are set, by name, for the API to show ("token: set"). Never the values. */
export function secretNames(secrets: Secrets): string[] {
  return Object.keys(secrets).filter((k) => secrets[k] !== "").sort();
}

const GENERIC: Array<[RegExp, string]> = [
  [/(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 •••"],
  [/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd|pwd|key|auth|authorization|apikey|sig|signature)=)[^&\s"']+/gi, "$1•••"],
  [/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1•••@"],
  [/\b(pat[A-Za-z0-9]{10,}\.[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|secret_[A-Za-z0-9]{20,}|ntn_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+)\b/g, "•••"],
];

/**
 * Text with every secret value taken out (as typed, URL-encoded and
 * base64, the ways it may show up in an error), plus anything that looks
 * like a token, key or connection string. For run errors and log lines.
 */
export function redact(text: string, secrets: Secrets | string[] = [], max = 500): string {
  let out = String(text);
  const values = (Array.isArray(secrets) ? secrets : Object.values(secrets)).filter((v) => typeof v === "string" && v.length >= 4);
  // Longest first, so a secret that contains another is taken out whole.
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    const forms = new Set([v, encodeURIComponent(v)]);
    try {
      forms.add(btoa(v));
    } catch {
      // not latin-1; skip the base64 form
    }
    for (const f of forms) out = out.split(f).join("•••");
  }
  for (const [re, to] of GENERIC) out = out.replace(re, to);
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
