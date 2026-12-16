import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { LotSizing } from '../../web/src/components/LotSizing';
import { LimitsPanel } from '../../web/src/components/settings/LimitsPanel';

describe('sizing explanations and policy controls', () => {
  it('shows approved/requested lots, all budgets and the actual limiting rule', () => {
    const html = renderToStaticMarkup(createElement(LotSizing, { data: { lots: 12, binding: 'risk',
      caps: { ai: 20, strategy: 26, risk: 12, margin: null, exposure: 100 },
      inputs: { cap: { reasons: ['Limits Panel max 26'] } }, reductions: [{ rule: 'Daily risk budget permits 12 lots' }] } }));
    for (const text of ['requested 20', 'approved 12', 'limited by risk', 'strategy: 26', 'margin: unavailable', 'Daily risk budget permits 12 lots']) expect(html).toContain(text);
    expect(renderToStaticMarkup(createElement(LotSizing, { data: 'invalid JSON' }))).toBe('');
  });
  it('renders explicit consensus participation and learning-cap settings', () => {
    const html = renderToStaticMarkup(createElement(LimitsPanel, { limits: { max_lots: 26, consensus_min_models: 1, learning_lot_cap_enabled: 0 }, reload: () => {} }));
    for (const text of ['Minimum successful AI models', 'Apply daily learning lot cap', '36 hours', 'reduced consensus']) expect(html).toContain(text);
  });
});
