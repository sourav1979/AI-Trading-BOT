// Kite (Zerodha) and Upstox read-only checks using the daily access token obtained via the dashboard login.
// Only runs when the user has added that broker in Settings — nothing here is called otherwise.

async function getJson(url, headers) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status}: ${text.slice(0, 150)}`); }
  if (!r.ok || j.status === 'error') throw new Error(`HTTP ${r.status} ${j.error_type ?? j.errors?.[0]?.errorCode ?? ''} ${j.message ?? j.errors?.[0]?.message ?? ''}`.trim());
  return j.data;
}

export async function testKite(creds, session, steps) {
  const headers = { 'X-Kite-Version': '3', Authorization: `token ${creds.api_key}:${session.access_token}` };
  await steps.run('Profile', () => getJson('https://api.kite.trade/user/profile', headers), p => `user ${p.user_id ?? ''}`);
  await steps.run('LTP: NIFTY 50', () => getJson(`https://api.kite.trade/quote/ltp?i=${encodeURIComponent('NSE:NIFTY 50')}`, headers), d => Object.entries(d).map(([k, v]) => `${k} ${v.last_price}`).join(', '));
}

export async function testUpstox(creds, session, steps) {
  const headers = { Accept: 'application/json', Authorization: `Bearer ${session.access_token}` };
  await steps.run('Profile', () => getJson('https://api.upstox.com/v2/user/profile', headers), p => `user ${p.user_id ?? ''}`);
  await steps.run('LTP: NIFTY 50', () => getJson(`https://api.upstox.com/v2/market-quote/ltp?instrument_key=${encodeURIComponent('NSE_INDEX|Nifty 50')}`, headers), d => Object.entries(d).map(([k, v]) => `${k} ${v.last_price}`).join(', '));
}
