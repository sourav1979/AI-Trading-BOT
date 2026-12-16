---
name: agent-daily-review
description: Use when scoring the trading agents each day, applying trust changes (clean-day bonus, low-score penalty), or building the daily Telegram summary for the agents. Matches the agent daily review rule.
---

# Agent daily review

Rule (from project memory):
- A clean day gives +5 trust.
- A score below 85 for more than 5 days in a row gives -15.
- A daily Telegram summary goes out every day.

## Steps
1. Read each agent's score and its clean-day status from `worker/src/agents/daily-report.ts` and `worker/src/agents/checks.ts`. Use the values stored there.
2. Apply the trust change: +5 on a clean day. Track consecutive days below 85. On the sixth such day, apply -15, then reset the streak counter.
3. Write the summary: one line per agent with its score, trust change and streak.
4. Send it through the existing Telegram path. Do not add a new sender.

## Limits
- Trust changes never touch trading limits or the lot cap.
- Telegram messages must not include secrets or the chat ID.
- An agent cannot change its own score.

## Output
One table: agent, score, clean day (yes/no), trust change, streak, and the Telegram message text.
