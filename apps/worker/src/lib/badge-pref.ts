/**
 * "Show the aired badge": a Pro account's own choice to keep the badge on its
 * pages (D1 users.show_badge, migration 0048). Off unless they turn it on.
 * Free pages always show the badge, so this is only read for paid ones. Only
 * type imports, so tests run it against the real migrations.
 */
export async function readShowBadge(db: D1Database, userId: number): Promise<boolean> {
  const row = await db.prepare('SELECT show_badge FROM users WHERE id = ?').bind(userId).first<{ show_badge: number }>();
  return row?.show_badge === 1;
}

export async function saveShowBadge(
  db: D1Database,
  user: { id: number; login: string; email: string | null; name: string | null },
  on: boolean,
  now: number,
): Promise<void> {
  await db.batch([
    // Accounts from before D1 may have no users row yet (the same INSERT OR IGNORE sign-in uses).
    db
      .prepare('INSERT OR IGNORE INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(user.id, user.email, user.name, user.login, new Date(now).toISOString()),
    db.prepare('UPDATE users SET show_badge = ? WHERE id = ?').bind(on ? 1 : 0, user.id),
  ]);
}
