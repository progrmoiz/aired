/**
 * Server addresses that carry a key in their path (some MCP servers take
 * one there): spotting them, to warn the owner, and masking them, so agents
 * and labels never see them whole.
 *
 * No imports, so the shared MCP tools file (lib/mcp-sources.ts) and tests
 * load it directly.
 */

const SECRET_SEGMENT_PREFIX = /^(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpors]|glpat|lin_api|sntrys|secret|token|key|api[-_]?key)[-_]/i;

/**
 * Whether a path segment looks like a secret: a known token prefix, or a long
 * run of mixed letters and digits (a key or a signed id), not a word.
 */
export function secretSegment(seg: string): boolean {
  let s: string;
  try {
    s = decodeURIComponent(seg);
  } catch {
    s = seg;
  }
  if (SECRET_SEGMENT_PREFIX.test(s) && s.length >= 12) return true;
  if (s.length < 20) return false;
  const letters = /[A-Za-z]/.test(s);
  const digits = (s.match(/\d/g) ?? []).length;
  return letters && digits >= 3 && new Set(s).size >= 12 && !/^[a-z]+(-[a-z]+)*$/.test(s);
}

/** Whether a server address carries what looks like a secret in its path. */
export function looksSecretPath(url: string): boolean {
  try {
    return new URL(url).pathname.split("/").some((seg) => seg !== "" && secretSegment(seg));
  } catch {
    return false;
  }
}

/** A server address with secret-looking path parts shown as •••, for agents and labels. */
export function maskSecretPath(url: string): string {
  try {
    const u = new URL(url);
    u.pathname = u.pathname.split("/").map((seg) => (seg !== "" && secretSegment(seg) ? "•••" : seg)).join("/");
    return decodeURI(u.toString());
  } catch {
    return url;
  }
}

