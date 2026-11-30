import { Hono } from 'hono';
import type { AppBindings } from '../types.js';

const dashboard = new Hono<AppBindings>();

// GET /dashboard — serve dashboard HTML to authenticated users
dashboard.get('/dashboard', async (c) => {
  const user = c.get('user');

  if (user === null || user === undefined) {
    return c.redirect('/auth/login?return=/dashboard', 302);
  }

  if (c.env.ASSETS) {
    // Never in a frame: the dashboard has buttons that give pages away
    // (Transfer) or take them (Accept), and a framing site could trick a
    // click onto them.
    const res = await c.env.ASSETS.fetch(c.req.raw);
    const out = new Response(res.body, res);
    out.headers.set('X-Frame-Options', 'DENY');
    out.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    return out;
  }

  return c.text('Not found', 404);
});

export { dashboard };
