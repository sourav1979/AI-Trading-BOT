import { describe, expect, it } from 'vitest';
import { agentTradeReward } from '../src/trading/rewards';

describe('agent trade reward (user decision 2026-10-28)', () => {
  it('pays 5 at 0.5% to 1%, 10 above 1%, 15 above 3%, 20 above 5%, then +5 per further 2%', () => {
    expect(agentTradeReward(0.49)).toBe(0);
    expect(agentTradeReward(0.5)).toBe(5);
    expect(agentTradeReward(1)).toBe(5);
    expect(agentTradeReward(1.01)).toBe(10);
    expect(agentTradeReward(3)).toBe(10);
    expect(agentTradeReward(3.01)).toBe(15);
    expect(agentTradeReward(5)).toBe(15);
    expect(agentTradeReward(5.01)).toBe(20);
    expect(agentTradeReward(7)).toBe(20);
    expect(agentTradeReward(7.01)).toBe(25);
    expect(agentTradeReward(9.01)).toBe(30);
  });
});
