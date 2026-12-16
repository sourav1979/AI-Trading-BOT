-- Removes global quotes that came from a wrong symbol mapping (e.g. Twelve Data "DAX" = a US-listed ETF at ~43,
-- "WTI" = W&T Offshore stock at ~3.6). Bands match PLAUSIBLE in worker/src/routes/datasources.ts, which now rejects
-- such quotes before they are stored.
DELETE FROM global_macro_quotes WHERE
     (instrument = 'DJI'   AND price NOT BETWEEN 10000 AND 200000)
  OR (instrument = 'SPX'   AND price NOT BETWEEN 1000 AND 30000)
  OR (instrument = 'IXIC'  AND price NOT BETWEEN 3000 AND 80000)
  OR (instrument = 'DAX'   AND price NOT BETWEEN 5000 AND 80000)
  OR (instrument = 'N225'  AND price NOT BETWEEN 10000 AND 200000)
  OR (instrument = 'SSEC'  AND price NOT BETWEEN 1000 AND 10000)
  OR (instrument = 'HSI'   AND price NOT BETWEEN 5000 AND 80000)
  OR (instrument = 'WTI'   AND price NOT BETWEEN 10 AND 300)
  OR (instrument = 'BRENT' AND price NOT BETWEEN 10 AND 300)
  OR (instrument = 'GOLD'  AND price NOT BETWEEN 500 AND 25000)
  OR (instrument = 'DXY'   AND price NOT BETWEEN 60 AND 160)
  OR (instrument = 'US10Y' AND price NOT BETWEEN 0 AND 20);
