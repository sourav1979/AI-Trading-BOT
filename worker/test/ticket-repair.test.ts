import { describe, expect, it } from 'vitest';
import { repairTicket, trailingOk, type Ticket } from '../src/ai/pipeline';

// The 2026-10-13 bull put spread the validator rejected: the model wrote the credit as positive premiums.
const snap = (quotes: Record<string, number>, expiry: string | null = '2026-10-13') => ({ options: { expiry, quotes } }) as any;
const spread = (over: Partial<Ticket> = {}): Ticket => ({
  direction: 'BULLISH', action: 'BULL_PUT_SPREAD', expiry: '', confidence: 0.6, rationale: '', lots: 1, trade_type: 'INTRADAY',
  legs: [{ side: 'SELL', option_type: 'PE', strike: 22450 }, { side: 'BUY', option_type: 'PE', strike: 22300 }],
  entry: 21.05, stop_loss: 10.525, target: 31.575, ...over,
} as Ticket);

describe('ticket repair (mechanical fixes before validation)', () => {
  it('sets a credit to the leg-derived sign and maps stop and target by buy-back cost', () => {
    const s = snap({ PE22450: 30.05, PE22300: 9 });
    const { ticket, fixes } = repairTicket(spread(), s);
    expect(ticket.entry).toBe(-21.05);
    expect(ticket.stop_loss).toBe(-31.575);   // the costlier buy-back is the stop
    expect(ticket.target).toBe(-10.525);      // the cheaper buy-back is the target
    expect(ticket.stop_loss < ticket.entry && ticket.entry < ticket.target).toBe(true);
    expect(ticket.expiry).toBe('2026-10-13');
    expect(fixes.join(' ')).toContain('premium sign');
    expect(fixes.join(' ')).toContain('expiry set');
  });

  it('leaves a ticket alone when its sign already matches the legs', () => {
    const s = snap({ PE22450: 30.05, PE22300: 9 });
    const t = spread({ entry: -21.05, stop_loss: -31.575, target: -10.525, expiry: '2026-10-13' });
    const { ticket, fixes } = repairTicket(t, s);
    expect(ticket).toEqual(t);
    expect(fixes).toEqual([]);
  });

  it('replaces an insane trailing stop with the default instead of keeping it', () => {
    const s = snap({ PE22450: 30.05, PE22300: 9 });
    const { ticket, fixes } = repairTicket(spread({ trailing: { activate_at: 150, trail_by: 20 } }), s);
    expect(trailingOk(ticket)).toBe(true);
    expect(fixes.join(' ')).toContain('trailing stop replaced');
  });

  it('drops citations without a value and keeps real ones', () => {
    const s = snap({ PE22450: 30.05, PE22300: 9 });
    const t = spread({ citations: [{ field: 'direction', value: 'NaN' }, { field: 'dayLow', value: 22637.4 }] });
    const { ticket } = repairTicket(t, s);
    expect(ticket.citations).toEqual([{ field: 'dayLow', value: 22637.4 }]);
  });

  it('never touches a NO_TRADE ticket', () => {
    const t = spread({ action: 'NO_TRADE', legs: [], expiry: '' });
    const { ticket, fixes } = repairTicket(t, snap({}));
    expect(ticket).toEqual(t);
    expect(fixes).toEqual([]);
  });
});
