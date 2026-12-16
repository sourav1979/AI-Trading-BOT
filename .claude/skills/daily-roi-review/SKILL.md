---
name: daily-roi-review
description: Use when reviewing a trading day's ROI against the 0.5% daily target, deciding which models, local models or trade agents get punished or rewarded, or writing the lesson an agent records after a day. Matches the project's Daily ROI rule.
---

# Daily ROI review

Governing rule (from project memory): a day under 0.5% ROI punishes the AI models, the local models and the trade agents. Agents write their lessons through the AI.

## Steps
1. Get the day's realised plus open ROI from the daily ROI logic in `worker/src/trading/daily-roi.ts`. Do not recompute it from memory.
2. If ROI is at or above 0.5%, record a clean day. Do not punish anyone.
3. If ROI is below 0.5%, list each model, local model and trade agent that voted on the day's trades, with its vote.
4. Apply the punishment rule as implemented in `worker/src/trading/rewards.ts` and `worker/src/trading/review.ts`. Quote the rule, do not invent a new one.
5. Ask the AI to write one lesson per agent, based on the trades it voted on. Store it with the trade ID.

## Limits
- Never change position size, stop-loss or daily-loss limits to chase the target (see `trading-risk-guardrails`).
- Reward effects never lift the lot cap of 50.
- A lesson must cite the trade it came from. No generic advice.

## Output
A table: agent, vote, outcome, punished or not, lesson text.
