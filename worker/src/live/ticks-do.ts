// Durable Object holding the latest live tick per symbol in memory (one instance, "live"). atb-live pushes every
// ~3 s poll here instead of writing to D1 (no write budget, no lag); the chart, the engine snapshot, the AI prompts,
// the agents and the local prediction engine read it. Losing it on eviction costs one poll.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import type { LiveTick } from '../lib/live-tick';

export interface OptionQuoteTick {
  expiry: string;
  strike: number;
  option_type: string;
  ltp: number;
  at: string;
}

export class LiveTicks extends DurableObject<Env> {
  private ticks: Record<string, LiveTick> = {};
  private optionQuotes: Record<string, OptionQuoteTick> = {};

  async put(ticks: LiveTick[]): Promise<number> {
    for (const t of ticks) this.ticks[t.symbol] = t;
    return ticks.length;
  }

  async putOptionQuotes(quotes: OptionQuoteTick[]): Promise<number> {
    for (const q of quotes) {
      this.optionQuotes[`${q.expiry}:${q.strike}:${q.option_type}`] = q;
    }
    return quotes.length;
  }

  async getOptionQuotes(contracts: { expiry: string; strike: number; option_type: string }[]): Promise<Record<string, OptionQuoteTick>> {
    const out: Record<string, OptionQuoteTick> = {};
    for (const c of contracts) {
      const k = `${c.expiry}:${c.strike}:${c.option_type}`;
      if (this.optionQuotes[k]) out[k] = this.optionQuotes[k];
    }
    return out;
  }

  async all(): Promise<Record<string, LiveTick>> {
    return this.ticks;
  }
}

