import { Hono } from 'hono';
import type { AppContext } from '../env';
import { LearningAccessError, learningReader } from '../ai/learning-access';
const learning = new Hono<AppContext>();
// Parent router supplies either the admin session or predictor HMAC authentication.
learning.post('/:operation', async c => {
  const body = await c.req.json<Record<string, unknown>>();
  const reader = learningReader(c.env);
  try {
    switch (c.req.param('operation')) {
      case 'catalog': return c.json(await reader.catalog());
      case 'read': return c.json(await reader.read(String(body.dataset ?? ''), Number(body.offset ?? 0), Number(body.limit ?? 50)));
      case 'knowledge': return c.json(await reader.knowledge(Number(body.offset ?? 0), Number(body.limit ?? 100)));
      case 'search': {
        if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 2000 || !Number.isInteger(body.limit ?? 6) || Number(body.limit ?? 6) < 1 || Number(body.limit ?? 6) > 20) return c.json({ error: 'Invalid learning query' }, 400);
        return c.json({ memories: await reader.search(body.query, Number(body.limit ?? 6)) });
      }
      case 'context': return c.json(await reader.context(String(body.query ?? 'NIFTY risk management learning').slice(0, 1200)));
      default: return c.json({ error: 'Unknown learning operation' }, 404);
    }
  } catch (e) { if (e instanceof LearningAccessError) return c.json({ error: e.message }, 400); throw e; }
});
export default learning;
