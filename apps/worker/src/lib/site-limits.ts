/**
 * How big a multi-file site (a folder or .zip published as one link,
 * lib/site-files.ts) each plan may publish (lib/entitlements.ts). Anonymous
 * publishes get Free's. The owner sets pricing: change these numbers.
 *
 * - files: files kept after junk (__MACOSX, dotfiles) is dropped.
 * - bytes: all files together, counted as they're unpacked, never from what
 *   the zip claims (a zip bomb lies about its sizes).
 * - fileBytes: any one file.
 *
 * No imports, so tests load it directly.
 */
export type SiteLimits = { files: number; bytes: number; fileBytes: number };

const MB = 1024 * 1024;

export const SITE_LIMITS: { free: SiteLimits; pro: SiteLimits } = {
  free: { files: 20, bytes: 5 * MB, fileBytes: 5 * MB },
  pro: { files: 500, bytes: 50 * MB, fileBytes: 25 * MB },
};

/** The largest upload any plan can send: Pro's total, plus room for zip headers and the form around it. */
export const SITE_BODY_LIMIT_BYTES = SITE_LIMITS.pro.bytes + 2 * MB;
