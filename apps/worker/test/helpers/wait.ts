/**
 * Wait for something a test kicked off in the background (a waitUntil, a
 * click handler's fetch) instead of sleeping a fixed few milliseconds, which
 * is too short on a busy machine. Polls until `done()` is true; fails after
 * `timeoutMs`, which only a real bug (it never happens) should reach.
 */
export async function waitFor(done: () => boolean, what = "the condition", timeoutMs = 10_000): Promise<void> {
  const until = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
