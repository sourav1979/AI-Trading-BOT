---
name: gap-and-exhaustion-check
description: Use when evaluating whether a fresh intraday entry is allowed at the open, given the gap, the day's move so far, expected daily range or ATM premium breakeven. Covers the gap dead-band and the exhaustion rule in the trading bot.
---

# Gap dead-band, exhaustion and premium breakeven

Rules come from `AI_TRADING_AGENTS.md` section 3 and `docs/IMPLEMENTATION_PLAN.md` section 2.4. Do not change the numbers here; read them from config or the plan.

## Gap dead-band (09:15 to 10:15 IST)
- If |gap| > 0.2%, block all fresh entries 09:15 to 09:30.
- After 09:30 a backing score of at least 75/100 is needed (100 in Tier 2 mode).
- If the gap is inside the band, the result is NO_TRADE, with rule-based re-checks every 5 minutes until 10:15.

## Exhaustion
- Reject fresh entries when the move so far is more than 65% of the expected daily range.
- Tier 2 uses 50%.

## Premium breakeven
- Required move = live ATM premium x 1.15.
- That move must fit inside the expected move still left for the day. If not, reject.

## Procedure for a given day
1. Compute gap %, move so far, and the fraction of expected range used.
2. Apply the gap dead-band, then exhaustion, then premium breakeven. Stop at the first failure.
3. Report the decision and the failing rule, with its threshold and the actual value.

## Do not
- Use exchange web pages for data. Use only Bhavcopy, broker APIs via the VPS gateway, or the NSE MCP tools (section 4).
- Lower a threshold to make a trade pass.
