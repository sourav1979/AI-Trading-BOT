# AI orchestration: design (draft for review, nothing built yet)

Decisions from the user (2026-11-02):
- **LangGraph runs online only.** The Worker owns the graph. The laptop runs local models and nothing LangChain.
- **Learning for local models is a scheduled retrain behind a promotion gate.**
- **RAG and the vector index are used by AI model prompts, trade agents, local-model explanations, and daily review and reports.**
- **Design first, then build in steps.**

## 1. What exists today

| Component | Where | Role |
|---|---|---|
| AI prediction graph (LangGraph) | `worker/src/ai/workflow.ts`, `pipeline.ts` | Runs one prediction run: AI models vote, the engine snapshot is taken, the consensus is formed, a ticket is refined, validated and executed. Traced to `ai_workflow_spans`. |
| AI router | `worker/src/ai/router.ts` | Picks an enabled, tested model per purpose, enforces daily budgets, fails over, logs to `ai_usage_log`. |
| RAG store | `worker/src/ai/rag.ts`, `rag-documents.ts` | Vectorize index (768-dim) with text read back from D1. Documents: news, reflections, closed trades, daily macro and MCP summaries. |
| Agent memory | `worker/src/ai/agent-memory.ts` | Each agent recalls from the shared RAG store plus its own lessons, and writes lessons back. |
| Trade agents | `worker/src/agents/*`, `trading/review.ts`, `trading/adjust.ts` | Validator, refiner, guardian, review and restructure. Trust scores in `agent_scorecards`. |
| Learning and improvement | `ai/daily-learning.ts`, `ai/improvement.ts`, `trading/daily-roi.ts`, `ai/consensus.ts` | Daily learning snapshot, improvement check, ROI rule, model weights from 30-day accuracy. |
| Local engine (Python) | `ai_agent/prediction_agent.py`, `ai_agent/workflow.py` | Sequential nine-stage cycle; models on the laptop. Training in `ai_agent/training.py` with the walk-forward gate. |
| Online job queue (step 1) | `worker/src/routes/infer.ts`, D1 `prediction_jobs` | Signed claim and result for local-model inference. Outage alerts. Not yet driven by a graph. |
| Feature ports (step 2) | `worker/src/engine/*.ts` | Daily, news and intraday features, matched to Python at 1e-6. Not yet called by a graph. |
| Storage | D1 (`ai-trading-db`), Vectorize (`ai-trading-vector-index`), local SQLite cache on the laptop | |

## 2. Gaps

1. **No single orchestrator.** Two graphs are separate: the online AI prediction graph and the laptop's sequential cycle. Local models are not nodes in the online graph.
2. **Local models do not learn from RAG or from outcomes.** Retraining is manual or on a schedule, with no link to recent trade outcomes, and there is no shared "retrain request" path beyond the existing `local.retrain_request` flag.
3. **Local-model outputs are not stored as RAG documents.** Recall cannot explain past local-model calls.
4. **Data flow is not traced end to end.** Several tables (`model_predictions`, `ai_model_votes`, `paper_trades`, `prediction_cycles`) carry overlapping fields. There is no single lineage view.
5. **Some D1 reads and writes are duplicated.** For example, global quotes, news and chain data are read by several jobs.

## 3. Target shape

One **orchestrator graph** online (LangGraph in the Worker), with these node groups:

```
Trigger (cron / user / trade event)
  └─ Context node: features (engine/*.ts), RAG recall (Vectorize + D1), open trades, limits
       ├─ Local-model nodes: enqueue one job per model (prediction_jobs), await results with deadline
       │     └─ on deadline: mark LAPTOP_OFFLINE, continue without local models (stale flag)
       ├─ AI-model nodes: AI router calls, each prompt gets RAG context (past trades, lessons, notes)
       ├─ Consensus node: weights from consensus.ts, local models weighted like AI models
       ├─ Trade-agent nodes: validator → refiner → guardian, each recalls its own lessons
       └─ Decision node: ticket, rules check, execution (unchanged risk rules)
  └─ Persist node: D1 rows, RAG documents for this run, traces (ai_workflow_spans)
  └─ Learn node (EOD): outcomes → RAG, weights, daily learning, retrain request if gated
```

Rules that stay as they are: risk limits, validator rules, trust, the ROI rule, the daily minimum trade, and the lot caps. The orchestrator only sequences and routes; it does not change any rule.

## 4. Data flow (who reads and writes what)

| Data | Written by | Read by | Store |
|---|---|---|---|
| Daily, news, intraday, chain inputs | Ingest jobs (Worker) | Feature nodes, local-model job inputs | D1 |
| Local-model inference jobs | Orchestrator (enqueue) | Laptop poller (claim), orchestrator (result) | D1 `prediction_jobs` |
| Local-model outputs | Laptop poller | Consensus, persist, RAG indexer | D1 `prediction_jobs.result_json`, then `model_predictions` |
| AI-model votes | AI router nodes | Consensus, weights, daily learning | D1 `ai_model_votes` |
| Trade tickets and trades | Decision and execution nodes | Review, outcome scoring, RAG (closed trades) | D1 `trade_tickets`, `paper_trades` |
| Outcomes (win, loss, ROI) | Trade close, EOD | Rewards, ROI rule, learning, retrain gate | D1 `reward_ledger`, `regime_state`, `agent_state` |
| RAG documents | Indexers after each run and EOD | Recall for AI prompts, agents, local-model explanations, reports | Vectorize (vectors) + D1 (text) |
| Lessons per agent | Learn node | That agent only, through its recall | `agent_state`, RAG `refl:` documents |
| Local-model retrain | Learn node sets `local.retrain_request`; laptop claims it | Laptop training, promotion gate | D1 `agent_state`, laptop `models/trained_models` |

## 5. Learning for local models (scheduled retrain behind a gate)

1. **Trigger:** weekly, or when the last 30 days' direction accuracy drops below a threshold. The learn node writes `local.retrain_request`.
2. **Training:** the laptop claims the request and runs `ai_agent/training.py` on the local data.
3. **Gate:** a candidate is promoted only if its walk-forward result beats the current model on the same window. Otherwise it is kept as a candidate and the current model stays.
4. **Record:** the outcome (promoted, kept, failed) and the metrics are written to D1 and indexed in RAG, so the next recall can use them.

The gate is the existing walk-forward comparison. This design adds no new acceptance rule.

## 6. RAG use per component

- **AI-model prompts:** top-k similar past runs and their outcomes, plus relevant knowledge notes.
- **Trade agents:** each agent's own past lessons and the closed trades most like the current setup.
- **Local-model explanations:** the nearest past local-model outputs and what happened next, used only in explanations and reports, never as a model input.
- **Daily review and reports:** the day's trades, lessons and gate results, retrieved to write the summary.

## 7. Decisions recorded (2026-11-02)

| Topic | Decision |
|---|---|
| Existing AI prediction graph | Wrapped as one node; its behaviour and trace are unchanged. |
| Local-model retrain trigger | Weekly schedule **and** an accuracy threshold. |
| Threshold | Retrain when 30-day direction accuracy is below 50%. |
| Local-model shadow period | 30 days before they can vote in consensus. |
| Run tracing | One run ID per cycle, stored on votes, tickets, trades, RAG documents and trace spans. |
| Prompts that use RAG | Trade-agent prompts and AI-model prompts. Not reports-only. |
| Prompt change check | Replay on recorded runs; ship only if decisions and outcomes do not get worse. |
| Local-model outputs in RAG | One summary document per run. |
| Duplicate reads and writes | Consolidate: one fetch per cycle for quotes, news and chain data. |
| Autonomy | Orchestrator may change: RAG context in prompts; consensus weights within existing bounds; local retrains that pass the walk-forward gate. |
| Risk limits | **Stay under your approval.** Lot caps, stop-losses and risk limits are not changed automatically. Tightening-only was not chosen. |
| Live trade entry and exit | Unchanged; existing paper and live approvals stay in place. |
| Daily summary (Telegram) | Sent at 17:00 IST: key lessons, gate results, accuracy and ROI, and changes applied. |
| Dashboard | A review view on the Learning page. |
| Release | Each build step deployed only after its check passes. |
| First build step | Step 1: run lineage and trace. |
| Run ID storage | A new run_id column on each existing table (votes, tickets, trades, RAG documents, spans). |
| Shadow-mode judgement | Direction accuracy over 30 days. |
| Prompt-change replay size | The last 60 recorded runs. |
| Local-model consensus weight | Same accuracy-based formula as AI models, once out of shadow. |
| Rollback | Automatic if the next 10 judged runs get worse; the previous version is restored and logged. |
| Local retrain data window | Rolling two years of daily and intraday data. |
| Daily review placement | A new section on the Learning page. |

## 8. Open questions (remaining)

Retrain trigger, threshold, shadow period and autonomy are now decided (section 7). The remaining choices are in the build plan below.

## 9. Build progress

- **Step 1, run lineage and trace: done, deployed (version `b579443e-4c85-4800-8440-2a119a15dd61`).**
  - Already in place before this step: `run_id` on `trade_tickets`, `ai_model_votes`, `ai_workflow_spans` and `ai_usage_log`. Every AI call in the prediction pipeline already passes its run ID, including the refiner and redo calls.
  - Added by migration `0056_run_lineage.sql`: `run_id` on `paper_trades` (live and paper) and on `rag_documents`, backfilled from each trade's ticket and from the closed-trade documents.
  - Checks: `worker/test/run-lineage.test.mjs` (backfill and re-run); all 56 migrations apply to SQLite; the paper and live insert statements write the ticket's run ID; full Worker suite 572 of 572.
  - Not covered yet: trade-review AI calls (`trading/review.ts`) and round-table calls are not tagged with a run ID. They are the next gap to close.
- **Step 3, RAG recall for reports: done, deployed (version `d5c1e601-d5b5-43d4-ba28-7a255ee7b3f1`).** The 16:45 coordinator report adds up to three recalled past days or lessons. Read-only; if retrieval fails the report is still sent (`worker/src/agents/daily-report.ts`).
- **Step 5, retrain trigger: done, deployed.** A local retrain request is raised on Sundays (IST), or when a local model's 30-day direction accuracy is below 50% with at least 30 judged calls. At most one request per six days, and none while one is pending. The laptop trains and promotes only through its walk-forward gate (`worker/src/jobs/local-retrain.ts`, wired into the EOD job). Checks: `worker/test/orchestration-steps.test.mjs` (8 tests).
- **Not built yet:** step 2 (local models as nodes in the orchestrator, shadow mode; needs the laptop poller and the cycle scheduler), step 4 (RAG in AI-model and trade-agent prompts, gated by replay on the last 60 runs), step 6 (local voting; needs 30 days of shadow results, and the voting rule you chose: counts like an AI model, cannot trigger a trade alone), and step 7 (duplicate reads; needs an audit of the current reads).

## 10. Open questions for you (superseded by section 7)

1. Should the orchestrator replace the existing AI prediction graph (`worker/src/ai/workflow.ts`) or wrap it as one node? (Recommended: wrap it, so the existing trace and behaviour stay the same.)
2. Retrain trigger: weekly schedule, accuracy threshold, or both? (Recommended: both.)
3. Should local-model outputs count in consensus weights from day one, or start in shadow mode for 30 days? (Recommended: shadow first.)

## 8. Build steps (each with a parity or behaviour check before the next)

1. **Trace and lineage:** add one run ID that links a prediction run, its votes, its ticket and its trade. Check that existing data links without changes.
2. **Local-model nodes:** connect the job queue (step 1 of the migration) to the orchestrator. Shadow mode: results are recorded, not used in the vote.
3. **RAG recall for local-model explanations and daily review.** Read-only at first.
4. **RAG recall for AI prompts and trade agents.** Gated: prompts change only after a before-and-after comparison on recorded runs.
5. **Retrain request and promotion gate:** the learn node, the laptop claim, and the recorded outcome.
6. **Switch local models from shadow to voting** after the 30-day shadow check.
7. **Remove duplicated reads and writes** that step 1 shows are redundant.

Each step ships separately and is deployed only after its check passes.


## 11. Status after the latest deploy (Worker version `0a229e2c-cf51-4fc3-9002-ff5bc702ae48`)

- **Correction:** the consensus already had a local-model vote (`localVote`, weight 1, whenever the laptop marks a horizon reliable). It bypassed the 30-day shadow period. It now counts only once `agent_state['local.voting']` shows eligibility, with weight from shadow accuracy (`consensusLocalVote`). Trader Neo's retrain check still uses the original `localVote`. Until eligibility (about 2 Dec 2026 at the earliest), the local vote is **not** counted in consensus.
- **Step 2:** shadow votes are recorded from every published prediction (`local_model_votes`). A new `local` node sits between `gate` and `predict` in the AI workflow and records today's shadow count and voting state in the trace.
- **Step 4:** the refiner's exact input is captured per run (`ai_prompt_inputs`, migration 0058). The recall block stays off (`ai.prompt_recall`). The replay check is **not** built yet. It needs about 60 captured runs and a harness that runs the two prompt versions on them.
- **Step 6:** eligibility is computed and reported; voting is switched on only by the consensus gate above, which opens automatically once eligible (no separate switch).
- **Step 7:** the two copied queries are consolidated. The remaining NIFTY candle reads in `signals.ts` and `chart.ts` come from different requests and time windows, so they are not duplicates that a cache would remove. They are left as they are.
- **Not built:** the laptop poller and the cycle scheduler (the full migration), and the replay harness.


## 12. Online cycle (migration steps 2–5): built, tested, not yet deployed

Built in this round (Worker suite 629 of 629; Python poller tests pass):
- **Laptop poller** (`ai_agent/inference_poller.py`): claims an inference job, decodes the inputs, adds the regime columns from the close series, runs the model (`Engine._infer`, the live function), and posts strict JSON. Tests: `ai_agent/tests/test_inference_poller.py`. Install with `scripts/install-inference-poller.ps1` (creates two scheduled tasks; not run by me, see below).
- **Combiner** (`worker/src/engine/combine.ts`): ported from `prediction_combiner.py`. Parity at 1e-4 on a live cycle (no reliable horizon) and on a labelled synthetic case (both directional models beat the baseline). Fixture: `ai_agent/combiner_fixture.py`.
- **Chain features** (`worker/src/engine/chain.ts`): normal CDF to double precision, implied volatility, ATM IV, and the chain rows as the laptop sync builds them. Parity at 1e-6 on 26 sessions (21 with ATM IV). Fixture: `ai_agent/chain_fixture.py`.
- **Cycle inputs** (`worker/src/engine/cycle-inputs.ts`): daily features, news daily features, the chain, the close series and the intraday row, in the same JSON the laptop's `encode_inputs` produces. The daily feature row matches Python at 1e-6 for the last closed session. Tests: `worker/test/cycle-inputs-parity.test.mjs`.
- **Orchestration** (`worker/src/engine/online-cycle.ts`, wired into the every-minute cron): opens a cycle on each 15-minute grid slot in the session (09:30–15:15 IST, weekdays), stores the inputs once on the cycle, and combines each fully answered cycle into `online_predictions`. Cycles older than three days are removed. Migration `0059_online_cycle.sql`.

Not done, and why:
- **Deploy:** the Worker is not deployed. Each cycle needs the laptop poller, and no poller is running. Without it every cycle would go LAPTOP_OFFLINE and send the outage alert. The permission system denied registering the poller as a scheduled task, so I left the install script for you to run.
- **Switch-over:** the live cycle (Python) still publishes. `online_predictions` is for comparison first; the parity comparison against `model_predictions` comes after a few days of shadow runs.
- **Chart and intelligence summaries** are not in `online_predictions` yet (the live payload includes them as context for the AI).
- **Prompt replay** still needs a cost decision (about 120 AI calls for 60 runs).

To start the poller: run `scripts/install-inference-poller.ps1` once, or start `models\.venv\Scripts\pythonw.exe -m ai_agent.inference_poller` yourself.
