export interface LotSizingData {
  lots: number; binding: string; caps: Record<string, number | null>;
  inputs?: { cap?: { reasons?: string[] }; requested?: number };
  reductions?: { rule: string }[]; refusal?: string | null;
}
export function LotSizing({ data }: { data?: LotSizingData | string | null }) {
  let s: LotSizingData | null = null;
  try { s = typeof data === 'string' ? JSON.parse(data) : data ?? null; } catch { /* old or incomplete trade record */ }
  if (!s?.caps) return null;
  return <details className="small" style={{ marginTop: 8 }}>
    <summary>Lot sizing: requested {s.caps.ai}, approved {s.lots} · limited by {s.binding}</summary>
    <p>{Object.entries(s.caps).map(([key, value]) => `${key}: ${value == null ? 'unavailable' : value}`).join(' · ')}</p>
    {s.inputs?.cap?.reasons?.map(reason => <p key={reason}>{reason}</p>)}
    {s.reductions?.map((r, i) => <p key={i}>{r.rule}</p>)}
    {s.refusal && <p>{s.refusal}</p>}
  </details>;
}
