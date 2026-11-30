/**
 * Domain ownership: does `_aired-verify.<domain>` have a TXT record saying
 * `aired-verify=<token>`? Asked over DNS-over-HTTPS (Cloudflare's resolver,
 * JSON API), so a Worker can do it. `fetcher` is passed in for tests. No
 * runtime imports.
 */

export const DOH_URL = 'https://cloudflare-dns.com/dns-query';

/** TXT strings as DoH JSON gives them: quoted, maybe split into several quoted chunks. */
export function txtValues(answer: unknown): string[] {
  const a = (answer as { Answer?: Array<{ type?: number; data?: unknown }> } | null)?.Answer;
  if (!Array.isArray(a)) return [];
  return a
    .filter((r) => r.type === 16 && typeof r.data === 'string')
    .map((r) => (r.data as string).match(/"((?:[^"\\]|\\.)*)"/g)?.map((q) => q.slice(1, -1).replace(/\\(.)/g, '$1')).join('') ?? (r.data as string));
}

/** True when the record is there; null when the lookup itself failed (try again later). */
export async function hasVerifyRecord(domain: string, token: string, fetcher: typeof fetch = fetch): Promise<boolean | null> {
  const url = `${DOH_URL}?name=${encodeURIComponent(`_aired-verify.${domain}`)}&type=TXT`;
  try {
    const res = await fetcher(url, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { Status?: number };
    // NXDOMAIN (3) is an answer: no record. Anything else non-zero is a failed lookup.
    if (body.Status !== 0 && body.Status !== 3) return null;
    return txtValues(body).some((v) => v.trim() === `aired-verify=${token}`);
  } catch {
    return null;
  }
}
