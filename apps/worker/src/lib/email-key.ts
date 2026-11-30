/**
 * One way to turn an email into the key we dedupe on, shared by the Team
 * waitlist (lib/team-waitlist.ts), Founding Pro (lib/founding.ts) and account
 * deletion (lib/billing/forget.ts), so a row written by one is found by the
 * others.
 *
 * - normaliseEmail: NFKC, zero-width and other invisible characters removed,
 *   trimmed, lowercased, and checked to look like an address. What we'd write to.
 * - emailKey: normaliseEmail plus the parts that reach the same inbox removed:
 *   a +tag on any domain, dots in the local part on Gmail, and googlemail.com
 *   as gmail.com. So "J.Doe+aired@GoogleMail.com" and "jdoe@gmail.com" are one key.
 *
 * Imports only lib/visitor-key.ts (the server's keyed hash).
 */
import { keyedHash } from './visitor-key.ts';

export const EMAIL_MAX = 254;

// Zero-width space/joiners, word joiner, BOM, soft hyphen, and bidi controls.
const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁯﻿]/g;

// One @, a dot in the domain, no spaces or angle brackets. Deliverability isn't checked.
const EMAIL = /^[^\s@<>"',;:()[\]\\]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/** An email as we store it (NFKC, invisible characters removed, trimmed, lowercase), or null when it isn't one. */
export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.normalize('NFKC').replace(INVISIBLE, '').trim().toLowerCase();
  if (email.length < 3 || email.length > EMAIL_MAX) return null;
  return EMAIL.test(email) ? email : null;
}

/** The dedupe key for an email (see the file comment), or null when it isn't one. */
export function emailKey(raw: unknown): string | null {
  const email = normaliseEmail(raw);
  if (email === null) return null;
  const at = email.lastIndexOf('@');
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL.has(domain)) {
    domain = 'gmail.com';
    local = local.replace(/\./g, '');
  }
  return local === '' ? null : `${local}@${domain}`;
}

/** The domain of a normalised email or key. */
export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/**
 * A keyed id for an email key, for records that must outlive the account (a
 * claimed Founding Pro place): an HMAC with the server's SESSION_SECRET
 * (lib/visitor-key.ts keyedHash), so the stored value can't be turned back
 * into an address by hashing guesses without that secret. Rotating
 * SESSION_SECRET changes every id (the places stay counted; only the
 * one-per-inbox match for already claimed places is lost). Throws without a
 * usable secret.
 */
export async function emailKeyHash(secret: string, key: string): Promise<string> {
  return keyedHash(secret, 'founding-email', key);
}
