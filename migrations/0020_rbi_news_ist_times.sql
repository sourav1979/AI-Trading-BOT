-- RBI's RSS pubDate has no time zone and is IST; it was parsed as UTC, so stored RBI items were 5 h 30 min in the
-- future (and sat at the top of the AI's headline list). The parser now appends +0530; this corrects the stored rows.
UPDATE macro_news_feed SET published_at = strftime('%Y-%m-%dT%H:%M:%fZ', published_at, '-330 minutes')
WHERE source = 'rbi' AND published_at IS NOT NULL;
UPDATE vector_docs SET date = (SELECT substr(n.published_at, 1, 10) FROM macro_news_feed n WHERE n.id = vector_docs.ref_id)
WHERE ref_table = 'macro_news_feed' AND ref_id IN (SELECT id FROM macro_news_feed WHERE source = 'rbi');
