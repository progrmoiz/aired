import { Hono } from 'hono';
import type { AppBindings } from '../types.js';
import { refTag } from '../lib/ref-tag.ts';
import { TEMPLATE_RETURN } from '../lib/return-path.ts';

const dashboard = new Hono<AppBindings>();

// GET /dashboard — serve dashboard HTML to authenticated users
dashboard.get('/dashboard', async (c) => {
  const user = c.get('user');

  if (user === null || user === undefined) {
    // From aired.sh/templates: come back to the same template after signing in.
    const template = `/dashboard?template=${c.req.query('template') ?? ''}`;
    const ref = refTag(c.req.query('ref'));
    return c.redirect(`/auth/login?return=${TEMPLATE_RETURN.test(template) ? encodeURIComponent(template) : '/dashboard'}${ref !== null ? `&ref=${ref}` : ''}`, 302);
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
