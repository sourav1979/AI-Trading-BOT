// Thin fetch wrapper. Every state-changing request carries X-ATB-Request (CSRF guard in the Worker).
export class ApiError extends Error {
  constructor(message: string, public status: number, public body: unknown) { super(message); }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method,
    signal,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(method !== 'GET' ? { 'X-ATB-Request': '1' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    if (r.status === 401 && !path.startsWith('/auth')) window.dispatchEvent(new Event('atb:logged-out'));
    throw new ApiError(data?.error ?? `HTTP ${r.status}`, r.status, data);
  }
  return data as T;
}

export const api = {
  get: <T>(p: string, signal?: AbortSignal) => request<T>('GET', p, undefined, signal),
  post: <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  put: <T>(p: string, b: unknown) => request<T>('PUT', p, b),
  del: <T>(p: string) => request<T>('DELETE', p),
};

export interface TestStep { step: string; status: 'PASS' | 'FAIL' | 'SKIP'; detail: string; ms: number }
export interface TestResult { status: 'PASS' | 'FAIL'; latencyMs: number; steps: TestStep[] }

export const fmtTime = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) + ' IST';
};
