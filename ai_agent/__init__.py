"""Local NIFTY prediction engine (laptop). Prediction-only: it reads market data from the Cloudflare Worker and
writes forecasts back. It has no broker credentials, no ingest/gateway secret and no order endpoints."""

ENGINE_VERSION = "1.0.0"
