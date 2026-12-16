-- User-authorized sizing/neutral-strategy fixes. Trading loss, margin and lot ceilings are unchanged.
ALTER TABLE limits ADD COLUMN learning_lot_cap_enabled INTEGER NOT NULL DEFAULT 0 CHECK (learning_lot_cap_enabled IN (0, 1));
ALTER TABLE limits ADD COLUMN consensus_min_models INTEGER NOT NULL DEFAULT 1 CHECK (consensus_min_models BETWEEN 1 AND 10);
INSERT INTO db_operation_logs (target_table, operation_type, record_count, status, detailed_reason)
VALUES ('limits', 'UPDATE', 1, 'SUCCESS', 'migration 0060: optional learning cap defaults off; explicit single-model consensus permitted with deterministic votes advisory only');
