# Shared learning data access

Every `AgentRun` exposes `run.learning`: `catalog()`, `read(dataset, offset, limit)`,
`knowledge(offset, limit)`, `search(query, limit)`, and `context(query)`.
This is a read-only application data service, not an SQL interpreter or execution tool.
Providing access is not counted as a completed agent check.

Conversational providers receive `sharedLearningReference` in every routed operational
request, including analysis, refinement, chat, explanations, collaboration and reviews.
Typed decision providers receive the same reference in their decision state.
The reference contains relevant semantic memories, the business dataset catalog,
selected D1 page excerpts, knowledge inventory, and a bounded performance snapshot.
It is background material, separate from frozen evidence and authorized citations.
Model connection/availability tests do not load research data.

Authenticated POST operations:

| Operation | Admin session | Local engine HMAC |
| --- | --- | --- |
| Dataset catalog | `/api/learning/catalog` | `/api/predictor/learning/catalog` |
| Ordered D1 page | `/api/learning/read` | `/api/predictor/learning/read` |
| Complete knowledge pages | `/api/learning/knowledge` | `/api/predictor/learning/knowledge` |
| Semantic RAG search | `/api/learning/search` | `/api/predictor/learning/search` |
| Shared reference | `/api/learning/context` | `/api/predictor/learning/context` |

Read payload: `{"dataset":"model_metrics","offset":0,"limit":50}`.
Knowledge payload: `{"offset":0,"limit":100}`. Continue with `nextOffset` until null.
Search payload: `{"query":"gamma and delta risk","limit":6}`.
Context payload: `{"query":"model_metrics options risk management"}`.
Include dataset names in a context query to select their first-page excerpts.
Limits: 100 rows per page, 20 search matches, 8000 characters per general text cell.
Knowledge pages contain the full stored notes and source links.

The catalog discovers business tables in this application's D1 database. Authentication,
credentials, internal state and binary fields are excluded. Connection records expose
selected identity/model/status fields. JSON credential fields and bootstrap secrets
are removed. Readers cannot change data, call brokers, execute SQL or change risk limits.
Generic dataset pages use stable primary-key order; they are samples, not recent-result
rollups. Concurrent writes can change offset-page membership.

All eight local model paths share `DataStore.learning`. Normal data sync downloads
every knowledge page and caches a complete snapshot in
`data/local_cache/learning_reference.json` (refreshed hourly). Failed refreshes preserve
the last complete snapshot and report the error. `read()` and `search()` request other
D1 pages and vector memories on demand. Forecasts and training candidates record
reference availability, counts, age and hash. All inference contexts also expose the
shared reader. Numerical estimators continue fitting validated, causal numerical
features; prose is not silently added as a fitted feature or training label.
The local monitoring agent exposes the same reader and reports cache provenance
with its normal health heartbeat.

This enables research and reuse of reference material. It does not establish an
accuracy improvement, retrain external providers, rewrite agent code, or bypass
walk-forward testing and promotion requirements. Historical experiments must enforce
as-of timestamps: a present-day reference snapshot is not historical training data.
