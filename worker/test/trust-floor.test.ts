import { describe, expect, it } from 'vitest';
import { trustAction, agentVersion } from '../src/agents/lifecycle';
import { unrecordedClaim } from '../src/agents/coordinator';

describe('lying about work', () => {
  it('a claim with no evidence row is a lie; an honest run is not', () => {
    expect(unrecordedClaim('2026-10-26T10:00:00.000Z', null)).toBe(true);
    expect(unrecordedClaim('2026-10-26T10:05:00.000Z', '2026-10-26T10:00:00.000Z')).toBe(true);
    expect(unrecordedClaim('2026-10-26T10:00:00.050Z', '2026-10-26T10:00:00.000Z')).toBe(false);
  });
});

describe('trust floor', () => {
  it('kills strictly below 35, warns strictly below 40, otherwise OK', () => {
    expect(trustAction(34.9)).toBe('KILL');
    expect(trustAction(35)).toBe('WARN');
    expect(trustAction(39.9)).toBe('WARN');
    expect(trustAction(40)).toBe('OK');
    expect(trustAction(45)).toBe('OK');
  });
});

describe('agent version upgrades', () => {
  it('upgrades agent version based on trust point thresholds (<=100 v1, >100 v2, >200 v3, etc.)', () => {
    expect(agentVersion(0)).toBe(1);
    expect(agentVersion(70)).toBe(1);
    expect(agentVersion(100)).toBe(1);
    expect(agentVersion(101)).toBe(2);
    expect(agentVersion(150)).toBe(2);
    expect(agentVersion(200)).toBe(2);
    expect(agentVersion(201)).toBe(3);
    expect(agentVersion(300)).toBe(3);
    expect(agentVersion(301)).toBe(4);
  });
});
