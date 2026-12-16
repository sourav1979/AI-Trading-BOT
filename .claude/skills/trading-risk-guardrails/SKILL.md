---
name: trading-risk-guardrails
description: Use when reviewing or building any trade ticket, order sizing, stop-loss, daily-loss, position-limit or square-off logic in the AI trading bot. Enforces the fixed limits from AI_TRADING_AGENTS.md section 3.
---

# Trading risk guardrails

Source of truth: `AI_TRADING_AGENTS.md` section 3 and `docs/IMPLEMENTATION_PLAN.md`. If this skill and those files disagree, the files win.

## Hard limits (server-enforced, never loosened by an agent)
- Lots: 1 to 50 per order. Rewards never raise the cap.
- At most 5 lots when `confidence_multiplier < 0.6`.
- Auto-trades per day: `max_auto_trades_per_day` (default 1). Stop auto-execution when reached.
- Daily loss limit: default 1.5% of user-defined capital. Hitting it stops auto-trades and triggers Tier 3/4 (paper only). Manual trades stay allowed with a warning.
- Open positions: max 2 by default.
- Intraday only, including SELL spreads. Forced square-off at 15:15 IST by default (allowed range 15:00 to 15:20). Applies to paper trades too.
- Every ticket needs a stop-loss. Reject a ticket without one.
- Freeze-quantity slicing comes from exchange config, never hard-coded.
- Short spreads fill the hedge leg first, confirm it, then sell. If the short leg fails, unwind the hedge.

## Checks to run on any change
1. Does the change reduce or bypass any limit above? If yes, stop and report it. Do not implement it.
2. Is any limit hard-coded instead of read from config? Flag it.
3. Does a new ticket path skip the stop-loss or the 1.5% loss check? Flag it.
4. Are kill-switch and manual-override paths still reachable?

## Output
List each limit checked, pass or fail, and the file and line where it is enforced.
