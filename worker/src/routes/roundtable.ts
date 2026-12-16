import { Hono } from 'hono';
import type { AppContext } from '../env';
import { MAX_REVIEW_REQUESTS, presentRoundtable, reviewWindow, validReviewDate, type RoundtableRow } from '../ai/roundtable';

const roundtable = new Hono<AppContext>();

roundtable.get('/', async c => {
  const requested = c.req.query('date');
  if (requested && !validReviewDate(requested)) return c.json({ error: 'Invalid review date' }, 400);
  const dates = (await c.env.DB.prepare('SELECT date FROM eod_reflections UNION SELECT date FROM learning_roundtables ORDER BY date DESC LIMIT 30').all<{ date: string }>()).results.map(row => row.date);
  const date = requested || dates[0] || null;
  const row = date ? await c.env.DB.prepare('SELECT * FROM learning_roundtables WHERE date = ?').bind(date).first<RoundtableRow>() : null;
  const settings = await c.env.DB.prepare('SELECT engine_running, ai_active FROM ai_system_settings WHERE id = 1').first<{ engine_running: number; ai_active: number }>();
  const engineReady = !!settings?.engine_running && !!settings.ai_active;
  return c.json({ dates, date, review: row ? presentRoundtable(row) : null, engineReady, inReviewWindow: reviewWindow(), maxRequests: MAX_REVIEW_REQUESTS });
});

roundtable.post('*', c => c.json({ error: 'Learning Roundtable is now a read-only archive. Use the Collaboration Hub for new discussions.' }, 410));

export default roundtable;
