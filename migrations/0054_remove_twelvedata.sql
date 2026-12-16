-- Twelve Data removed as a market-data provider (user decision 2026-11-02). Drop its saved connections; the global-quote job
-- then uses Alpha Vantage and the VPS scraper only. Existing quote rows keep their source label as history.
DELETE FROM data_sources WHERE provider = 'twelvedata';
