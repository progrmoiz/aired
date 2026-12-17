/**
 * Which way in a new account used, from what its first sign-in was for
 * (lib/sign-in.ts AuthState), kept as users.signup_via (migration 0054).
 */
export type SignupVia = 'keep_page' | 'terminal' | 'connector' | 'pro' | 'shared_page' | 'template' | 'company' | 'site';

export function signupVia(intent: { port?: number; return?: string }): SignupVia {
  const to = intent.return ?? '';
  const path = to.split('?')[0]!;
  if (typeof intent.port === 'number' || path === '/device') return 'terminal';
  if (path === '/claim' || to === '/dashboard?keep=1') return 'keep_page';
  if (path === '/authorize') return 'connector';
  if (path === '/upgrade' || path === '/pricing') return 'pro';
  if (path.startsWith('/p/') || path.startsWith('/ds/')) return 'shared_page';
  if (to.startsWith('/dashboard?template=')) return 'template';
  return 'site';
}

/** Never throws: not knowing how an account was made must not stop it. */
export async function saveSignupVia(db: D1Database, userId: number, via: SignupVia): Promise<void> {
  try {
    await db.prepare('UPDATE users SET signup_via = ? WHERE id = ? AND signup_via IS NULL').bind(via, userId).run();
  } catch (err) {
    console.error({ event: 'signup_via_save_failed', uid: userId, error: err instanceof Error ? err.message : String(err) });
  }
}
