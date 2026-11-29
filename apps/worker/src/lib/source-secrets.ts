/**
 * A source's secrets (API tokens, secret headers, database keys): kept
 * encrypted, never handed back, and kept out of logs and error messages.
 *
 * Encryption is AES-256-GCM with a key derived (HKDF-SHA-256) from the
 * worker secret SOURCES_KEY (16+ characters; `wrangler secret put
 * SOURCES_KEY`). Without it, saving or using secrets fails with
 * SourcesKeyMissing: never a quiet fallback to another secret. The source
 * id is the additional data, so a ciphertext copied onto another source
 * doesn't decrypt.
 *
 * The blob also holds where the secrets may go (`bound`: the origin of a
 * url source, the base, database or repo of the others; lib/source-kinds.ts
 * secretBinding). Pointing a source somewhere else doesn't carry the
 * secrets along: the API asks for them again, and a run refuses to send
 * them anywhere but where they were saved for.
 * Stored as `v1.<iv>.<ciphertext>`, base64url; the plaintext is
 * { bound, secrets }.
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

export type SecretsEnv = { SOURCES_KEY?: string };

export class SourcesKeyMissing extends Error {
  constructor() {
    super("SOURCES_KEY is missing or shorter than 16 characters: set it with wrangler secret put SOURCES_KEY");
    this.name = "SourcesKeyMissing";
  }
}

/** Whether secrets can be saved and read on this server. */
export function sourcesKeySet(env: SecretsEnv): boolean {
  return typeof env.SOURCES_KEY === "string" && env.SOURCES_KEY.length >= 16;
}

async function keyFor(env: SecretsEnv): Promise<CryptoKey> {
  if (!sourcesKeySet(env)) throw new SourcesKeyMissing();
  const material = env.SOURCES_KEY!;
  const base = await crypto.subtle.importKey("raw", enc.encode(material), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("aired-sources"), info: enc.encode("secrets:v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Encrypt a source's secrets with where they may be sent (`bound`). */
export async function encryptSecrets(env: SecretsEnv, sourceId: string, secrets: Secrets, bound: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(sourceId) }, await keyFor(env), enc.encode(JSON.stringify({ bound, secrets })));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

export type OpenedSecrets = { secrets: Secrets; bound: string | null };

/** The secrets and where they may go; none (bound null) for a source without secrets. */
export async function openSecrets(env: SecretsEnv, sourceId: string, stored: string | null): Promise<OpenedSecrets> {
  if (stored === null || stored === "") return { secrets: {}, bound: null };
  const [v, iv, ct] = stored.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("unknown secrets format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: enc.encode(sourceId) }, await keyFor(env), fromB64url(ct));
  const parsed: unknown = JSON.parse(dec.decode(plain));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { secrets: {}, bound: null };
  const p = parsed as { bound?: unknown; secrets?: unknown };
  const out: Secrets = {};
  if (typeof p.secrets === "object" && p.secrets !== null && !Array.isArray(p.secrets)) {
    for (const [k, val] of Object.entries(p.secrets)) if (typeof val === "string") out[k] = val;
  }
  // A blob without a binding can be sent nowhere.
  return { secrets: out, bound: typeof p.bound === "string" ? p.bound : "" };
}

export async function decryptSecrets(env: SecretsEnv, sourceId: string, stored: string | null): Promise<Secrets> {
  return (await openSecrets(env, sourceId, stored)).secrets;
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
