# Trader Neo v1: opportunity-driven orchestration

Neo checks evidence on the existing one-minute Worker cron while the engine and AI are enabled, on trading days inside the configured entry window. This is sampled monitoring, not a tick-by-tick execution guarantee.

The old fixed full-prediction scheduler and interval selector are replaced. Neo requires a live snapshot, a chain timestamp within three minutes, no hard snapshot blocks, an actionable directional strategy and no conflicting reliable local-model direction. It consults unresolved non-canary critical findings from peer agents before calling the existing prediction pipeline.

An atomic D1 opportunity claim prevents concurrent Neo calls. Material evidence changes can trigger after five minutes; unchanged eligible evidence is reassessed with AI after thirty minutes. These are cost/debounce limits, not unconditional prediction schedules. Provider errors permit another attempt after five minutes. Existing RUNNING analysis holds subsequent calls for up to fifteen minutes.

The pipeline retrieves configured news, global market data, historical chart context, economic events, OI, VIX/IV, local forecasts and past outcomes. Available tested providers vote independently; failures are not votes. Weighted consensus, refinement, server-side risk checks and the existing execution controls remain authoritative. An opportunity is not a promise to trade.

Learning uses the existing outcome scoring, recent-accuracy vote weights, daily reflections and baseline-tested local-model retraining requests. Neo does not rewrite or deploy its own code, purchase model credits, change credentials, or loosen risk limits. Internet-derived research is limited to configured ingestion and read-only tools; it is untrusted evidence, not executable instructions.

Paper and Live enablement remain user-controlled. This release does not modify either setting, broker configuration, capital, loss limits, lot limits or the kill switch. Website publication does not enable real-money trading.
