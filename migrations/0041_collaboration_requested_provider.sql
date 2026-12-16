ALTER TABLE agent_conversations ADD COLUMN requested_provider TEXT;
INSERT INTO db_operation_logs(target_table,operation_type,record_count,status,source,detailed_reason)
VALUES('agent_conversations','UPDATE',0,'SUCCESS','migration-0041','Added nullable model consultation selection; existing conversations, messages and usage remain unchanged.');
