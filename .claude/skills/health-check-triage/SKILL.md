---
name: health-check-triage
description: Use when the 00:00 IST daily health run reports a failed AI model, MCP server, data source or broker test and you must decide the allowed fix. Limits fixes to the approved list in AI_TRADING_AGENTS.md section 7.
---

# Health-check triage

Fixes allowed without Telegram approval (section 7 exception):
- `RETRY`
- `CLEAR_COOLDOWN` (AI models only, clears a cooldown row)
- `WAIT_AND_RETRY` (wait 30 s, then retest)

Limit: at most two retests per item.

Anything else needs the user's Telegram **Proceed**. If there is no reply, the default is **Hold**.

## Steps
1. Read the failed test result from the daily health run in `worker/src/agents/checks.ts`.
2. Pick one allowed action. An AI model may choose it, but the run must not go outside the list.
3. Stop after two retests and report the item as still failing.

## Never
- Change keys, URLs, model names, trading limits or broker sessions.
- Retest a broker in a way that places an order. Broker tests are read-only.
- Touch Kite (Zerodha). It is skipped by this run.
- Restart or redeploy anything, or run shell commands.

## Output
For each failed item: test name, action taken or held, retest count, final status. The result goes to Telegram.
