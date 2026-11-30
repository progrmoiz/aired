/**
 * How many custom domains each plan connects (lib/entitlements.ts,
 * lib/custom-domains.ts). Free has none; Pro one. `team` is ready for the
 * Team plan (five) when it lands. The owner sets pricing: change these numbers.
 */
export const CUSTOM_DOMAIN_LIMITS = { free: 0, pro: 1, team: 5 } as const;
