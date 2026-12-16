---
name: mcp-readonly-policy
description: Use when adding, calling or reviewing any MCP tool in the trading bot. Enforces the read-only rule in AI_TRADING_AGENTS.md section 6, including blocking order-placing tools and logging blocked calls.
---

# MCP read-only policy

Rule (section 6): MCP tools are read-only. Any tool that can place, modify, cancel or exit an order or position is always blocked. Unknown tools are blocked by default. Blocked calls are logged.

## Steps
1. For each MCP tool, check its name and description. Allow it only if it reads data.
2. Block any tool whose name or description includes place, modify, cancel, exit, square, buy, sell, or order.
3. Block any tool not on the allow list. Log the block.
4. Record every blocked call with its tool name and time. Do not log arguments that may contain secrets.

## Limits
- MCP servers are added only through the Settings UI with a Test button, never in `.env` (section 2).
- Do not add a tool to the allow list to make a workflow pass.

## Output
A table: tool, decision (allowed or blocked), reason.
