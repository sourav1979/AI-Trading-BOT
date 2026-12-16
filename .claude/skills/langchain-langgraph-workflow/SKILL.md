---
name: langchain-langgraph-workflow
description: Use when building or changing an agent workflow with LangChain or LangGraph in the trading bot's Python code (ai_agent/workflow.py and related). Gives the graph structure, state rules and safety limits for these agents.
---

# LangChain and LangGraph workflow

Installed pins (in `requirements.txt`): `langgraph==1.2.19`, `langchain==1.4.8`. Existing workflow: `ai_agent/workflow.py`. Design notes: `docs/AI_ORCHESTRATION_DESIGN.md`.

## Graph design
- Model each agent step as a node. Keep nodes small and single-purpose (fetch data, compute features, get forecast, combine votes, check limits, report).
- Keep state in one typed dict. Each node returns only the keys it changes.
- Use conditional edges for the gates: if a risk check fails, route to a NO_TRADE or report node. Never route past a failed risk check.
- Add a checkpoint or log after each node, with no secrets in the log.

## Tools and LLM calls
- A tool that can place, modify, cancel or exit an order is never exposed to a graph node. Trade actions go through the existing risk and ticket path only.
- LLM calls are for predictions, lessons and explanations. They cannot change limits (see `trading-risk-guardrails`).
- Keep the model choice and API keys in the Settings UI, never in code or `.env`.

## Testing
- Test each node with a fixed input. Test the gate routing explicitly, including the failure paths.
- Run the existing Python tests in `ai_agent/tests/` before and after the change.

## Do not
- Add a loop that retries a trade until it passes a check.
- Let an LLM node write to the database or Telegram without the normal approval path.
