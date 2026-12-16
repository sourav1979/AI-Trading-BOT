---
name: ai-model-consensus
description: Use when changing how AI models, local models and agents vote on a trade (consensus, routing, pipeline, improvement loop). Explains the voting rules and where they are enforced in the worker code.
---

# AI model consensus

Rules (from project memory): all models vote on each run. Manual or AUTO mode is chosen by the user. The JEV decision-helper only breaks ties with NO_TRADE and only as a shadow vote for 30 days. AI unavailable means no ticket.

Key files: `worker/src/ai/consensus.ts`, `worker/src/ai/router.ts`, `worker/src/ai/pipeline.ts`, `worker/src/ai/workflow.ts`, `worker/src/ai/improvement.ts`.

## Steps for a change
1. Read the current vote aggregation in `consensus.ts` and confirm how ties and missing votes are handled.
2. Keep "AI unavailable means no ticket" as a hard rule. A missing vote is not a yes.
3. Keep the JEV tie-break limited to NO_TRADE. It must not create a trade.
4. Check the router only picks models that passed their Test in Settings.
5. Confirm the improvement loop (`improvement.ts`) can change prompts or weights for lessons, but cannot change risk limits.

## Limits
- Models cannot raise the lot cap or override a failed risk check.
- A model's output must be validated before it becomes a ticket.
- Log every vote with the model name, not the API key.

## Output
Vote table per run: model, vote, reason, counted or not counted, and the final decision with the rule that produced it.
