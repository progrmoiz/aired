/**
 * How many design systems each plan keeps (lib/entitlements.ts). Free keeps
 * one (the brand kit it always had); Pro keeps ten, enough for an agency
 * with a system per client. The owner sets pricing: change these numbers.
 */
export type DesignSystemLimits = { systems: number };

export const DESIGN_SYSTEM_LIMITS: { free: DesignSystemLimits; pro: DesignSystemLimits } = {
  free: { systems: 1 },
  pro: { systems: 10 },
};
