/**
 * How many design systems each plan keeps (lib/entitlements.ts). Free keeps
 * one (the brand kit it always had); Pro keeps ten, enough for an agency
 * with a system per client. The owner sets pricing: change these numbers.
 */
export type DesignSystemLimits = { systems: number; files: DesignFileLimits };

/**
 * Each system's file store (lib/ds-files.ts): assets, uploaded fonts, the
 * cover and extra brand-book sections. Counts and bytes are per system.
 * SVGs and fonts have their own, smaller cap: an SVG is cleaned as text, and
 * a font is parsed by every reader's browser.
 */
export type DesignFileLimits = {
  files: number;
  totalBytes: number;
  fileBytes: number;
  svgBytes: number;
  fontBytes: number;
  /** Extra Markdown sections in the brand book, after Overview. */
  sections: number;
  sectionBytes: number;
  groups: number;
  groupReadmeBytes: number;
};

const MB = 1024 * 1024;

const FILES_FREE: DesignFileLimits = { files: 100, totalBytes: 50 * MB, fileBytes: 15 * MB, svgBytes: 2 * MB, fontBytes: 2 * MB, sections: 24, sectionBytes: 64 * 1024, groups: 40, groupReadmeBytes: 8 * 1024 };
const FILES_PRO: DesignFileLimits = { files: 1000, totalBytes: 256 * MB, fileBytes: 15 * MB, svgBytes: 2 * MB, fontBytes: 2 * MB, sections: 24, sectionBytes: 64 * 1024, groups: 40, groupReadmeBytes: 8 * 1024 };

export const DESIGN_SYSTEM_LIMITS: { free: DesignSystemLimits; pro: DesignSystemLimits } = {
  free: { systems: 1, files: FILES_FREE },
  pro: { systems: 10, files: FILES_PRO },
};
