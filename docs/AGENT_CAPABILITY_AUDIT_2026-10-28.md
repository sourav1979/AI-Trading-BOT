# Agent capability audit — 28 October 2026

## Scope and conclusion

Source review of the current workspace: the 14 registered agents, prediction/consensus pipeline, collaboration Hub, EOD roundtable, learning/reward code and Python prediction engine. Scratch copies were excluded. Existing uncommitted application changes were left untouched. This is not a production-health assessment: no live database, broker, deployed settings, training registry or live performance history was inspected. Findings describe code behavior; actual deployment and measured improvement remain unverified.

The main weakness is feedback quality and enforcement, not the number of agents. Most named agents are deterministic checks. Scores, versions and generations can change without changing their capabilities. Local ML has actual retraining; hosted models have contextual memory and changing weights, not demonstrated parameter learning.

## Inventory and recommended changes

| Agent | Current function | Capability improvement |
|---|---|---|
| System Health | Daemon heartbeats, VPS resource/PM2 probe, Worker errors | Verify probe freshness before interpreting resources; separate infrastructure outages from detector quality; correlate daemon incidents. |
| Communication Flow | Failed ingestion writes, gateway timeouts, broker session and write-budget checks | Own transport/authentication failures; share dependency status and incident IDs with other monitors. |
| Data Pipeline | Candle, chain, tick, global quote freshness/sanity and backfill failures | Add schema, sequence, missing-bar, timestamp and cross-source checks; publish reusable quality results. |
| News Feed | Ingestion freshness/errors, calendar availability, duplicate headlines and embedding backlog | Separate publication time from fetch time; measure source coverage, event relevance and corrections. |
| Functional Checker | Dependency smoke checks, including embedding and Telegram | Test representative end-to-end workflows with harmless fixtures; record coverage instead of counting checks alone. |
| Security | Recorded attack/login/log-secret checks, webhook and VPS security probe | Separate blocked probes from confirmed compromise; verify actual route/header controls with dedicated tests; broaden secret redaction tests. |
| Coordination Manager | Schedule/evidence supervision, canaries, reviews, trust and lifecycle | Fix schedule mismatch, repeated penalties, canary attribution and scoring; supervise the manager independently. |
| Data Readiness | Analysis-time required/optional input freshness and readiness | Reuse Data Pipeline measurements while keeping an independent execution gate; check age again at submission. |
| Prediction Refiner | LLM ticket review using snapshot, consensus and lessons | Measure incremental value against the unrefined draft, including rejection quality and risk; same-provider fallback is not independent review. |
| Prediction Validator | Deterministic ticket/risk/citation validation with optional model redraft | Isolate pure validation from paid redrafting; use adversarial invalid-ticket fixtures and enforce rules at execution too. |
| Execution Guardian | Stuck trades, hedge-first, slippage, broker quantity reconciliation and exits | Share one reconciled broker snapshot; distinguish partial fills, stale state and genuine position mismatches; link findings to trade/contract IDs. |
| Unauthorized Trade | Unknown/tagged orders, unknown positions, quantity/time checks | Share reconciliation with Execution Guardian; keep provenance detection distinct; missing order-book data must be an explicit unknown state. |
| Funds & Margin | Funds freshness, headroom, unrealised loss and paper capital | Track total exposure and realised plus unrealised daily loss; reuse broker snapshot and deterministic submission gates. |
| Trader Neo | Starts analysis from recent model-vote majority; requests local retraining | Deduplicate votes by provider/run, align horizon and snapshot, expire stale indications, penalise actual execution faults rather than safe abstention. |

Related systems: multi-provider prediction and typed decision models, a deterministic signal engine, the local Python prediction engine, four EOD review roles (Data Auditor, Execution Reviewer, Quant Reviewer, Final Synthesizer), and Hub agent personas. These are not additional independent deployed monitoring implementations merely because they have separate role labels.

## Prioritised defects and fixes

### P1: incident evidence can disappear after a failed check

`worker/src/agents/core.ts`, `runAgent`: after catching an exception it still resolves every previously open real finding whose fingerprint is absent from the partial failed run. An incomplete run can therefore clear problems it never rechecked.

Fix: resolve findings only for checks that completed successfully. First safe step: do not auto-resolve on ERROR; then add per-check result states PASS/FAIL/UNKNOWN/SKIPPED and scope resolution to successful coverage. Test a failure before and midway through checking previously open incidents.

### P1: Coordinator's advertised one-minute schedule is not implemented

`worker/src/agents/index.ts` passes a one-minute interval to the manager, but `worker/src/index.ts` returns before `runAgents` on non-five-minute ticks. The manager runs through this path every five minutes and persists a misleading next-due time.

Fix: dispatch the coordinator on actual one-minute ticks, or accurately declare five minutes everywhere. Measure scheduled-at/start/finish and scheduling lag, not just a claimed interval.

### P1: scoring rewards activity and punishes correct safety behavior

`agents/trader-neo.ts` penalises no executed trade for NO_TRADE, REJECTED and VALIDATED, including legitimate risk blocks and manual tickets awaiting the user. `trading/rewards.ts` applies a large no-trade-day multiplier penalty. `agents/coordinator.ts` penalises persistent incidents even when a monitor correctly detects an outage and cannot fix it without approval. `ai/improvement.ts` punishes absence of a logged change or measured daily gain, including low-sample/stable components.

Fix: distinguish detector failure, upstream outage, pending approval, correct abstention and execution failure. Reward detection precision/recall, timeliness and verified recovery. Treat insufficient evidence as UNKNOWN. Preserve all risk vetoes; use retrospective paper evaluation to judge whether an abstention was sensible. These policies are documented as prior user decisions, so proposed changes should be reviewed explicitly rather than silently reversed.

### P1: repeated penalties can exhaust trust for one event

`agents/coordinator.ts` scans the latest six evidence rows on every manager run. Any zero-check row triggers -15 again; repeated identical Data Pipeline hashes trigger -10 again. Neither path has the per-event deduplication used for unrecorded heartbeat claims. Static hashes can also mean an upstream feed stopped, not that the detector fabricated work.

Fix: use unique penalty ledger keys containing agent, evidence-run ID and reason; atomic insert-and-adjust. Attribute stale inputs to the upstream fault unless independent evidence shows a detector defect. Test repeated and overlapping invocations.

### P1: synthetic fault tests overstate real protection

Most canary handlers directly read a declared fault type and emit the expected finding. This tests sandbox plumbing more than the real detector. The Security attack canary reports a blocked attack without executing the real request-defense path. Coordinator outcomes are updated by agent/type rather than an exact canary ID, risking attribution errors when tests overlap. Planting occurs on every invocation within selected hours, not just once at the intended slot.

Fix: inject isolated realistic inputs into the same pure detector functions used in production; include benign negative controls; attach exact test IDs and unique schedule slots. Never inject broker orders or production faults. Measure false positives as well as detection.

### P2: versions and regeneration imply capability changes that do not occur

`agents/coordinator.ts`, `adjustTrust`, changes score/generation and sends “with upgraded capabilities” without changing checks, tools, model or prompt. `agents/lifecycle.ts` regenerates the same implementation and resets scores. Generation and score-derived version share one field despite meaning different things. Stored predecessor failures only affect behavior where explicitly consumed; `agentLessonNote` is called for the Refiner in the analysis pipeline, not a general mechanism for updating deterministic checks.

Fix: separate implementation version, lifecycle generation, reliability score and evaluation status. Bind a capability release to a code/prompt/model hash, test results and measured before/after behavior. Preserve unresolved faults and historical reliability across resets.

### P2: consensus and Neo can count correlated evidence repeatedly

`ai/consensus.ts` weights provider IDs by direction accuracy; it does not discount duplicate underlying models, shared model families or correlated errors. Neo aggregates all directional votes over 90 minutes, so frequently called providers/runs contribute repeatedly and neutral votes are omitted. This can perpetuate an old directional indication. The indicated direction replaces the snapshot direction in Neo runs, and the normal engine-disagreement gate is conditional on the absence of an indication; risk validation remains present.

Fix: group by canonical model/version and measure vote/error correlations. Count one current prediction per provider for a common snapshot/horizon; include abstentions; require coverage and freshness. Compare normal and Neo pathways on identical recorded inputs before promoting policy changes.

### P2: improvement reports are not causal evidence

`ai/improvement.ts` counts a logged change or applied limit change as improvement; a small daily sample can count as a measured gain. Reports mix changes, score movement and performance. The file still describes a two-lot cap, while actual `trading/rewards.ts` uses `MIN_LOTS = 5`; project guidance also contains conflicting sizing and intraday/positional statements.

Fix: one authoritative, versioned policy specification and matching tests. Do not infer a correct replacement sizing policy from stale comments. Separate “changed”, “tested”, “deployed” and “measured better”. Compare net, exposure-normalised results and preserve paper/live boundaries.

## Duplicates and consolidation

No exact duplicate implementation was established among the 14 agents. There are overlapping responsibilities:

1. System Health / Communication Flow / Functional Checker share dependency monitoring. Share probes and incident correlation; retain infrastructure, transport and workflow views.
2. Data Pipeline / Data Readiness share freshness checks. Share a data-quality service; retain the analysis-time readiness veto.
3. Execution Guardian / Unauthorized Trade share broker reconciliation. Share one snapshot and contract/order matching engine; retain integrity and provenance checks.
4. Funds & Margin overlaps pre-trade funds checks. Share calculations; retain both submission-time prevention and ongoing monitoring.
5. EOD Roundtable / Hub / daily reflection / ROI self-review overlap retrospective analysis. Use one evidence package and proposal ledger, with one primary review orchestration and explicit review budgets.
6. Refiner / Validator are complementary, not duplicates. Keep judgment separate from deterministic enforcement.
7. Multiple providers can expose the same underlying model. A live provider configuration and prediction-correlation audit is required to identify those duplicates; source alone cannot name them.

## Are they self-learning?

| Layer | Implemented adaptation | Assessment |
|---|---|---|
| Deterministic monitoring agents | Scores, rewards, penalties and resets | No autonomous learning of detection rules. |
| Prediction Refiner | Prompt lessons/inheritance and daily history | Contextual adaptation, without verified causal improvement or parameter training. |
| Hosted prediction models | Recent history/RAG, accuracy-based voting weights, reward multipliers | Adaptive orchestration; no hosted-model fine-tuning found in reviewed paths. |
| Hub | Approved proposal memory supplied to discussions | Useful discussion memory. Tests are explicitly human-attested; approval is not deployment or independent validation. |
| Local ML | Scheduled/startup/requested retraining, walk-forward validation, registry promotion and live degradation checks | Actual model fitting is implemented. Whether it ran successfully or improved production is unverified. |
| Lifecycle upgrades | Score-derived version/generation changes | Administrative changes, not evidence of capability improvement. |

The Python engine contains eight components: HMM, XGBoost, LightGBM, GARCH, EGARCH, Monte Carlo, intraday XGBoost and intraday LightGBM. Retraining is scheduled for Saturday at 10:00 in configuration and can be requested by Neo when no reliable horizon exists. Forecast combination excludes unreliable directional models. Promotion in `ai_agent/training.py::_decide` compares candidate metrics against stored production metadata and permits tolerances, including slightly worse log-loss. This does not establish improvement on a common fresh holdout. Re-evaluate incumbent and candidate on identical untouched periods with identical costs and labels; require adequate evidence, retain rollback artifacts and monitor after promotion.

## Additional capabilities worth adding

Add these as modules with clear owners first; separate conversational agents are optional:

1. **Independent Evaluation and Learning owner — highest priority.** Runs reproducible detector tests and champion/challenger evaluations; records dataset cutoff, policy/code/model hash, metric, uncertainty, cost and acceptance thresholds. It cannot mark its own unsupported claims as verified.
2. **Portfolio Exposure and Execution Quality module.** Extend Funds & Margin and Execution Guardian with aggregate exposure, stress scenarios, partial-fill risk, spread/liquidity and actual execution-cost attribution. Use existing hard risk controls and broker-gateway boundaries.
3. **Incident Correlation and Recovery Verification module.** Extend Coordination Manager to assign one incident owner, track root-cause hypotheses, approval status, attempted fixes and post-fix evidence. A successful restart is not proof that a feed or reconciliation recovered.

Avoid adding more generic prediction or debate agents until their incremental value is demonstrated. A new label using the same model and evidence does not create independent expertise.

## Implementation sequence and acceptance

1. Correct failed-run resolution, schedule metadata and duplicate penalties. Acceptance: incomplete checks preserve incidents; actual cadence matches metadata; retries never multiply one penalty.
2. Replace misleading capability claims and redesign score attribution. Acceptance: every upgrade links to a changed artifact and evaluation; safe abstention and pending approvals are distinct from failure.
3. Consolidate probes/reconciliation and realistic canaries. Acceptance: shared incident IDs, exact test attribution, measured false-positive/false-negative rates and recovered-state verification.
4. Build independent evaluation and shadow comparisons. Acceptance: same dataset/time horizon for incumbent and challenger; no leakage; net costs; separate paper/live results; insufficient samples stay inconclusive.
5. Connect approved lessons to applicable prompts or reviewed implementation changes, with expiry and rollback. Acceptance: a trace from observed failure to proposal, test, approved change, deployed version and subsequent outcome.

For a production verdict, inspect allowlisted deployment versions and read-only records for heartbeats/evidence, findings/canaries, lifecycle/scorecards, votes and labels, reward history, daily snapshots, improvement tests/proposals, AI usage, broker reconciliation age, and local model registry/training/live-evaluation logs. Compare at least multiple market conditions; report sample sizes and uncertainty instead of asserting improvement from score movement.

No trading policies, runtime code, deployments, broker settings or external messages were changed by this audit. Validation performed: source tracing and cross-reference checks; no runtime tests were run for this documentation-only deliverable.
