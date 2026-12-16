import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from '../src/lib/mcp';

afterEach(() => vi.unstubAllGlobals());

// Fake Streamable HTTP server: each initialize issues a session ID; `live` is the session the server still knows.
// Requests carrying an unknown session get a 404, the way the NSE bhavcopy server does after a session is lost.
function fakeServer(sessions: string[], live: () => string | undefined) {
  let n = 0;
  const seen: string[] = [];
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const headers = init.headers as Record<string, string>;
    const sid = headers['Mcp-Session-Id'];
    seen.push(body.method);
    if (body.method === 'initialize') {
      const issued = sessions[n++];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake' } } }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': issued },
      });
    }
    if (sid && sid !== live()) return new Response('{"error":"Session not found"}', { status: 404 });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'get_bhavcopy' }] } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, seen };
}

describe('McpClient session recovery', () => {
  it('starts a new session when the server reports the session as gone', async () => {
    let current = 'sess-a';
    const { seen } = fakeServer(['sess-a', 'sess-b'], () => current);
    const client = new McpClient('https://example.test/mcp', 'http', {}, 5_000);
    await client.initialize();
    current = 'sess-b'; // server lost sess-a (restart or another instance) and now knows only the new session
    const tools = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(['get_bhavcopy']);
    expect(seen.filter(m => m === 'initialize')).toHaveLength(2);
  });

  it('gives up after one retry instead of looping', async () => {
    const { seen } = fakeServer(['sess-a', 'sess-b', 'sess-c', 'sess-d'], () => 'never-issued');
    const client = new McpClient('https://example.test/mcp', 'http', {}, 5_000);
    await client.initialize();
    await expect(client.listTools()).rejects.toThrow(/404/);
    expect(seen.length).toBeLessThan(12);
  });
});
