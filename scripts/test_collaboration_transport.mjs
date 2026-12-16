import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const bundle = await build({
  stdin: {
    contents: `import { CollaborationEvents } from './worker/src/collaboration/events'; export class TransportTest extends CollaborationEvents { async inspect(){ return { sockets:this.ctx.getWebSockets().map(socket=>({state:socket.readyState,attached:!!socket.deserializeAttachment()})),session:!!await this.env.DB.prepare("SELECT 1 FROM sessions").first() }; } }; export default { async fetch(request,env) { const stub=env.HUB.get(env.HUB.idFromName('collaboration')); if(new URL(request.url).pathname==='/inspect')return Response.json(await stub.inspect()); if(new URL(request.url).pathname==='/publish'){await stub.publish('local-thread');return new Response('ok');} return stub.fetch(request); } };`,
    resolveDir: process.cwd(), sourcefile: 'collaboration-transport-test.ts', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', external: ['cloudflare:workers'], write: false,
});
const runtime = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
  durableObjects: { HUB: { className: 'TransportTest', useSQLite: true } },
  d1Databases: { DB: 'ai-trading-db' },
}));
const origin = 'http://localhost';
function event(socket, type, label = type) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 10000);
    socket.addEventListener(type, value => { clearTimeout(timeout); resolve(value); }, { once: true });
  });
}
async function connect(session = 'local-test-session') {
  const response = await runtime.dispatchFetch(origin, { headers: { Upgrade: 'websocket', 'X-Hub-Session': session } });
  assert.equal(response.status, 101);
  response.webSocket.accept();
  return response.webSocket;
}
try {
  const database = await runtime.getD1Database('DB');
  await database.prepare('CREATE TABLE sessions(id_hash TEXT PRIMARY KEY,expires_at TEXT NOT NULL)').run();
  await database.prepare('INSERT INTO sessions VALUES(?,?)').bind('local-test-session',new Date(Date.now()+60000).toISOString()).run();
  assert.equal((await runtime.dispatchFetch(origin)).status, 426);
  assert.equal((await runtime.dispatchFetch(origin,{headers:{Upgrade:'websocket'}})).status, 401);
  const first = await connect(), second = await connect();
  const firstMessage = event(first,'message'), secondMessage = event(second,'message');
  assert.equal((await runtime.dispatchFetch(origin+'/publish')).status, 200);
  for (const message of await Promise.all([firstMessage,secondMessage])) assert.deepEqual(JSON.parse(message.data),{type:'changed',conversationId:'local-thread'});
  const denied = event(first,'close','read-only enforcement close');
  first.send(JSON.stringify({action:'place_order'}));
  assert.equal((await denied).code,1008);
  await database.prepare('DELETE FROM sessions').run();
  assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n,0);
  const revokedResponse = await runtime.dispatchFetch(origin+'/publish');
  assert.equal(revokedResponse.status,200,await revokedResponse.text());
  const state = await (await runtime.dispatchFetch(origin+'/inspect')).json();
  assert.equal(state.session,false);
  assert.equal(state.sockets.length,0);
  first.close(); second.close();
  console.log('Local WebSocket transport: upgrade/session checks, two-client broadcast, read-only enforcement and revoked-session removal passed. No remote services or model calls.');
} finally {
  await runtime.dispose();
}
