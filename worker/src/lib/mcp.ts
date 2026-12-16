// Minimal MCP client (JSON-RPC 2.0) for Streamable HTTP, legacy HTTP+SSE and plain JSON-over-HTTP servers,
// plus the read-only tool policy: order-capable tools are always blocked, unknown tools blocked by default.
//
// Transport detection follows the MCP backwards-compatibility guidance: if the configured transport fails the
// handshake with an HTTP 4xx, the other transport is tried, and `effectiveTransport` reports what worked.

export type Transport = 'http' | 'sse' | 'json_http';
export interface McpTool { name: string; description?: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
export type ToolClass = 'ALLOWED' | 'BLOCKED_ORDER' | 'BLOCKED_UNKNOWN';

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'ai-trading-bot', version: '1.0.0' };
const USER_AGENT = 'ai-trading-bot/1.0 (+MCP client)'; // some servers reject requests without one

// Anything that can place, change, cancel or exit an order/position — never allowed, no override.
// Both are matched with _ and - turned into spaces, so "buy_stock" and "square_off_all" match.
// Explicit action phrases block a tool whether they appear in its name or its description.
const ORDER_ACTION = /\b(place|modify|cancel|exit|execute|submit|create|update|delete|close|convert)\s?(an?\s|the\s|all\s)?(orders?|trades?|positions?|gtts?|baskets?|brackets?|covers?)\b|\border\s?(place|modify|cancel)\b/i;
// Bare trading verbs only count in the tool NAME: descriptions often say "not a recommendation to buy or sell".
const ORDER_NAME_WORD = /\b(buy|sell|short|square\s?off|squareoff)\b/i;
const READ_VERBS = new Set(['get', 'list', 'fetch', 'search', 'read', 'query', 'lookup', 'describe', 'quote', 'history', 'historical', 'chart', 'scan', 'screen',
  'analyze', 'analyse', 'calculate', 'compute', 'find', 'show', 'view', 'ping', 'health', 'status', 'compare', 'average', 'snapshot', 'summary', 'detect']);
const WRITE_VERBS = new Set(['create', 'update', 'delete', 'write', 'set', 'modify', 'cancel', 'place', 'submit', 'execute', 'transfer', 'withdraw', 'remove', 'add', 'post', 'put', 'send']);

export function classifyTool(t: McpTool): ToolClass {
  const name = t.name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  if (ORDER_NAME_WORD.test(name) || ORDER_ACTION.test(`${name} ${(t.description ?? '').replace(/[_-]+/g, ' ')}`)) return 'BLOCKED_ORDER';
  const words = t.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some(w => WRITE_VERBS.has(w)) || t.annotations?.destructiveHint === true) return 'BLOCKED_UNKNOWN';
  if (t.annotations?.readOnlyHint === true || words.some(w => READ_VERBS.has(w))) return 'ALLOWED';
  return 'BLOCKED_UNKNOWN';
}

// SSE allows \n, \r\n or \r line endings; normalise to \n so events split on a blank line. A trailing \r is
// kept until the next chunk in case its \n arrives separately.
const normaliseEol = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r(?=[^\n])/g, '\n');

class TimeoutError extends Error {}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readSseForId(body: ReadableStream<Uint8Array>, id: number, timeoutMs: number): Promise<any> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf = normaliseEol(buf + decoder.decode(value, { stream: true }));
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = event.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
        if (!data) continue;
        try {
          const msg = JSON.parse(data);
          if (msg.id === id) return msg;
        } catch { /* non-JSON event */ }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new TimeoutError(`no response for request ${id} within ${timeoutMs} ms`);
}

export class McpClient {
  effectiveTransport: Transport;
  private url: string;
  private headers: Record<string, string>;
  private timeoutMs: number;
  private sessionId?: string;
  private nextId = 1;
  private sseEndpoint?: string;
  private sseReader?: ReadableStreamDefaultReader<Uint8Array>;
  private sseBuf = '';

  constructor(url: string, transport: Transport, headers: Record<string, string>, timeoutMs: number) {
    this.url = url;
    this.effectiveTransport = transport;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
  }

  private async rpc(method: string, params?: unknown, notify = false, retried = false): Promise<any> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(notify ? {} : { id }), ...(params !== undefined ? { params } : {}) });

    if (this.effectiveTransport === 'sse') {
      if (!this.sseEndpoint) await this.openSse();
      const r = await fetch(this.sseEndpoint!, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...this.headers }, body: payload, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!r.ok && r.status !== 202) throw new HttpStatusError(r.status, `HTTP ${r.status} on ${method}`);
      if (notify) return undefined;
      return this.unwrap(await this.readLegacySse(id), method);
    }

    const r = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': USER_AGENT,
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        ...(this.effectiveTransport === 'http' && method !== 'initialize' ? { 'MCP-Protocol-Version': PROTOCOL_VERSION } : {}),
        ...this.headers,
      },
      body: payload,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const sid = r.headers.get('Mcp-Session-Id');
    if (sid) this.sessionId = sid;
    // Spec: a 404 on a request that carries a session ID means that session is gone (restart, or another
    // instance behind the load balancer doesn't know it). Start a new session and send the request once more.
    if (r.status === 404 && this.sessionId && method !== 'initialize' && !retried) {
      this.sessionId = undefined;
      await this.handshake();
      return this.rpc(method, params, notify, true);
    }
    if (notify) return undefined;
    if (!r.ok) {
      const text = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      throw new HttpStatusError(r.status, `HTTP ${r.status} on ${method}: ${text.slice(0, 200)}`);
    }
    const ct = r.headers.get('Content-Type') ?? '';
    const msg = ct.includes('text/event-stream') && r.body ? await readSseForId(r.body, id, this.timeoutMs) : await r.json();
    return this.unwrap(msg, method);
  }

  private unwrap(msg: any, method: string) {
    if (msg?.error) throw new Error(`${method}: ${msg.error.code} ${msg.error.message}`);
    return msg?.result;
  }

  // Legacy HTTP+SSE: GET the stream, wait for the "endpoint" event, then POST to it.
  private async openSse() {
    const r = await fetch(this.url, { headers: { Accept: 'text/event-stream', 'User-Agent': USER_AGENT, ...this.headers } });
    if (!r.ok || !r.body) throw new HttpStatusError(r.status, `SSE connect failed: HTTP ${r.status}`);
    this.sseReader = r.body.getReader();
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const ev = await this.nextSseEvent();
      if (ev?.event === 'endpoint') { this.sseEndpoint = new URL(ev.data, this.url).toString(); return; }
    }
    throw new Error('SSE server sent no endpoint event');
  }

  private async nextSseEvent(): Promise<{ event: string; data: string } | undefined> {
    const decoder = new TextDecoder();
    for (;;) {
      const idx = this.sseBuf.indexOf('\n\n');
      if (idx >= 0) {
        const raw = this.sseBuf.slice(0, idx);
        this.sseBuf = this.sseBuf.slice(idx + 2);
        const event = raw.split('\n').find(l => l.startsWith('event:'))?.slice(6).trim() ?? 'message';
        const data = raw.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
        return { event, data };
      }
      const { value, done } = await this.sseReader!.read();
      if (done) return undefined;
      this.sseBuf = normaliseEol(this.sseBuf + decoder.decode(value, { stream: true }));
    }
  }

  private async readLegacySse(id: number) {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const ev = await this.nextSseEvent();
      if (!ev) break;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) return msg;
      } catch { /* ignore */ }
    }
    throw new TimeoutError(`no response for request ${id}`);
  }

  private async handshake() {
    const res = await this.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
    await this.rpc('notifications/initialized', undefined, true, true).catch(() => {});
    return res ?? {};
  }

  // Free-tier hosts (e.g. Render) sleep when idle and can take ~30–60 s to wake: retry a timed-out handshake once
  // with a 75 s limit (worst case ~90 s in total), then keep a 30 s limit for the rest of the session while it warms up.
  wokeUp = false;
  private async handshakeWithWakeUp() {
    try {
      return await this.handshake();
    } catch (e) {
      const timedOut = e instanceof TimeoutError || (e as Error)?.name === 'TimeoutError' || /timed? ?out|aborted/i.test((e as Error)?.message ?? '');
      if (!timedOut) throw e;
      const original = this.timeoutMs;
      this.resetSession();
      this.timeoutMs = Math.max(original, 75_000);
      try {
        const res = await this.handshake();
        this.wokeUp = true;
        return res;
      } finally {
        this.timeoutMs = Math.max(original, 30_000);
      }
    }
  }

  private resetSession() {
    this.sseReader?.cancel().catch(() => {});
    this.sseReader = undefined;
    this.sseEndpoint = undefined;
    this.sseBuf = '';
    this.sessionId = undefined;
  }

  async initialize(): Promise<{ serverInfo?: { name?: string; version?: string }; protocolVersion?: string }> {
    try {
      return await this.handshakeWithWakeUp();
    } catch (e) {
      // A 4xx on the handshake usually means the server speaks the other HTTP transport.
      const status = (e as HttpStatusError).status;
      if (this.effectiveTransport === 'json_http' || !(status >= 400 && status < 500) || status === 401 || status === 403) throw e;
      const first = this.effectiveTransport;
      this.resetSession();
      this.effectiveTransport = first === 'sse' ? 'http' : 'sse';
      try {
        return await this.handshake();
      } catch (e2) {
        this.effectiveTransport = first;
        throw new Error(`${(e as Error).message}; also tried ${first === 'sse' ? 'Streamable HTTP' : 'HTTP+SSE'}: ${(e2 as Error).message}`);
      }
    }
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.rpc('tools/list', cursor ? { cursor } : {});
      tools.push(...(res?.tools ?? []).map((t: McpTool) => ({ name: t.name, description: t.description, annotations: t.annotations })));
      cursor = res?.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>) {
    return this.rpc('tools/call', { name, arguments: args });
  }

  close() { this.sseReader?.cancel().catch(() => {}); }
}
