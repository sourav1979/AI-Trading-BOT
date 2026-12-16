# Contributing to `ai_trading_bot`

Thanks for your interest in contributing! Whether you're fixing a typo, adding a technical indicator, writing a unit test, or improving the React dashboard, contributions are welcome.

## Quick Local Setup

```bash
git clone https://github.com/<you>/ai_trading_bot.git
cd ai_trading_bot
npm install
npm run typecheck
npm test
```

To run the local dev servers without deploying to Cloudflare:

```bash
npm run dev -w worker   # API & engine on http://127.0.0.1:8787
npm run dev -w web      # React dashboard on http://localhost:5180
```

## Good First Issues & Ideas

Looking for a place to start? Here are beginner-friendly areas:

1. **Unit tests for `worker/src/engine/`** — Add edge-case tests for indicators, option-chain metrics, or neutral setups in `worker/test/`.
2. **Dashboard UI polish (`web/src/`)** — Improve loading states, responsive layouts, or chart tooltips.
3. **Documentation & examples** — Clarify setup steps, add architecture notes, or document MCP server integrations.
4. **Python local model tests (`ai_agent/tests/`)** — Expand parity and fixture tests for local ML forecasts.

## Rules & Conventions

1. **Safety first:** Never weaken or bypass the server-enforced risk rules in [`AI_TRADING_AGENTS.md`](AI_TRADING_AGENTS.md) (lot caps, daily loss limits, mandatory stop-loss, paper-first defaults).
2. **Never commit secrets:** Run `git config core.hooksPath .githooks` once after cloning. Before pushing, you can also run `node scripts/check-public.mjs` to verify no tokens, keys, or personal emails are staged.
3. **Verify before opening a PR:**
   - `npm run typecheck`
   - `npm test`
   - `npm run build`
4. **Keep PRs focused:** One clear change per PR with a short description of what was tested.
