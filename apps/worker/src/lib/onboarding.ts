/**
 * The dashboard's one-time "How do you make pages?" question, remembered per
 * account in D1 users.onboarding (migration 0020). Only type imports, so tests
 * run it against the real migrations on node:sqlite.
 *
 *   chat   Claude, ChatGPT, Gemini… → the connector steps
 *   agent  Claude Code, Cursor, Codex, VS Code → the setup prompt
 *   paste  "I'll paste HTML myself" → the publish box
 *   skip   closed without choosing
 */

export const ONBOARDING_CHOICES = ['chat', 'agent', 'paste', 'skip'] as const;
export type OnboardingChoice = (typeof ONBOARDING_CHOICES)[number];
export type Onboarding = { choice: OnboardingChoice; at: number };

export function isOnboardingChoice(v: unknown): v is OnboardingChoice {
  return typeof v === 'string' && (ONBOARDING_CHOICES as readonly string[]).includes(v);
}

/** The saved answer, or null when this account was never asked. */
export async function readOnboarding(db: D1Database, userId: number): Promise<Onboarding | null> {
  const row = await db
    .prepare('SELECT onboarding, onboarding_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ onboarding: string | null; onboarding_at: number | null }>();
  if (row === null || !isOnboardingChoice(row.onboarding)) return null;
  return { choice: row.onboarding, at: row.onboarding_at ?? 0 };
}

/**
 * Save the answer. Accounts from before D1 may have no users row yet, so make
 * one first (the same INSERT OR IGNORE sign-in uses). A later answer replaces
 * an earlier one: reopening the question from the dashboard can change it.
 */
export async function saveOnboarding(
  db: D1Database,
  user: { id: number; login: string; email: string | null; name: string | null },
  choice: OnboardingChoice,
  now: number,
): Promise<Onboarding> {
  await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(user.id, user.email, user.name, user.login, new Date(now).toISOString()),
    db.prepare('UPDATE users SET onboarding = ?, onboarding_at = ? WHERE id = ?').bind(choice, now, user.id),
  ]);
  return { choice, at: now };
}
