CREATE TABLE agent_hub_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  autonomous INTEGER NOT NULL DEFAULT 0 CHECK(autonomous IN (0,1)),
  daily_requests INTEGER NOT NULL DEFAULT 100 CHECK(daily_requests BETWEEN 1 AND 100)
);
INSERT INTO agent_hub_settings(id) VALUES(1);
CREATE TABLE agent_conversations (
  id TEXT PRIMARY KEY, topic_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  channel TEXT NOT NULL, trading_date TEXT NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('HUMAN','EVENT','EOD')),
  status TEXT NOT NULL DEFAULT 'PAUSED' CHECK(status IN ('ACTIVE','PAUSED','COMPLETE','FAILED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_agent TEXT NOT NULL DEFAULT 'coordination_manager',
  turns INTEGER NOT NULL DEFAULT 0 CHECK(turns BETWEEN 0 AND 8),
  requests INTEGER NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND 12),
  consent INTEGER NOT NULL DEFAULT 0 CHECK(consent IN (0,1)),
  failed_providers_json TEXT NOT NULL DEFAULT '[]', notice TEXT
) WITHOUT ROWID;
CREATE INDEX agent_conversations_status ON agent_conversations(status, updated_at);
CREATE INDEX agent_conversations_history ON agent_conversations(created_at DESC,id DESC);
CREATE INDEX agent_conversations_channel ON agent_conversations(channel,trading_date,created_at DESC);
CREATE TABLE agent_participants (
  conversation_id TEXT NOT NULL REFERENCES agent_conversations(id), agent TEXT NOT NULL,
  PRIMARY KEY(conversation_id,agent)
) WITHOUT ROWID;
CREATE TABLE agent_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES agent_conversations(id), thread_id TEXT, reply_to TEXT,
  sender TEXT NOT NULL, sender_type TEXT NOT NULL CHECK(sender_type IN ('human','agent','model','system')),
  recipients_json TEXT NOT NULL DEFAULT '[]', at TEXT NOT NULL, content TEXT NOT NULL,
  status TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '[]', trading_date TEXT NOT NULL,
  correlation_id TEXT, provider TEXT, model TEXT, data_at TEXT
);
CREATE INDEX agent_messages_page ON agent_messages(conversation_id,seq);
CREATE INDEX agent_messages_sender ON agent_messages(sender,at);
CREATE TABLE agent_discussion_evidence (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id),
  source TEXT NOT NULL, source_id TEXT NOT NULL, observed_at TEXT NOT NULL,
  title TEXT NOT NULL, detail_json TEXT NOT NULL,
  UNIQUE(conversation_id,source,source_id)
) WITHOUT ROWID;
CREATE TABLE agent_model_requests (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id),
  agent TEXT NOT NULL, provider_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  at TEXT NOT NULL, finished_at TEXT, lease_until TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('RUNNING','SUCCESS','FAILED','UNKNOWN','DISCARDED')),
  input_tokens INTEGER, output_tokens INTEGER, cost REAL, error TEXT
) WITHOUT ROWID;
CREATE INDEX agent_requests_budget ON agent_model_requests(at,status);
CREATE INDEX agent_requests_conversation ON agent_model_requests(conversation_id,at);
CREATE UNIQUE INDEX agent_requests_single_flight ON agent_model_requests((1)) WHERE status='RUNNING';
CREATE TABLE agent_daily_reviews (
  date TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id),
  readiness TEXT NOT NULL, at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE agent_improvement_proposals (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id),
  proposing_agent TEXT NOT NULL, participants_json TEXT NOT NULL, problem TEXT NOT NULL,
  evidence_json TEXT NOT NULL, root_cause_confidence TEXT NOT NULL,
  solution TEXT NOT NULL, expected_benefit TEXT NOT NULL, risk TEXT NOT NULL,
  test_method TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PROPOSED'
    CHECK(status IN ('PROPOSED','TESTING','VALIDATED','APPROVED_FOR_IMPLEMENTATION','REJECTED','MONITORING','ROLLED_BACK')),
  implementation_status TEXT NOT NULL DEFAULT 'NOT_IMPLEMENTED', post_results TEXT,
  owner TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX agent_proposals_status ON agent_improvement_proposals(status,updated_at);
CREATE INDEX agent_proposals_updated ON agent_improvement_proposals(updated_at DESC);
CREATE TABLE agent_improvement_tests (
  id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL REFERENCES agent_improvement_proposals(id),
  at TEXT NOT NULL, recorded_by TEXT NOT NULL, methodology TEXT NOT NULL,
  baseline REAL NOT NULL, result REAL NOT NULL, sample_size INTEGER NOT NULL CHECK(sample_size > 0),
  metric TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('LOWER','HIGHER')),
  holdout_start TEXT NOT NULL, holdout_end TEXT NOT NULL, artifact TEXT NOT NULL,
  risk_result TEXT NOT NULL, passed INTEGER NOT NULL CHECK(passed IN (0,1))
) WITHOUT ROWID;
CREATE TABLE agent_learning_memory (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, proposal_id TEXT NOT NULL REFERENCES agent_improvement_proposals(id),
  at TEXT NOT NULL, lesson TEXT NOT NULL, verification TEXT NOT NULL,
  UNIQUE(agent,proposal_id)
) WITHOUT ROWID;
CREATE INDEX agent_tests_proposal ON agent_improvement_tests(proposal_id,at DESC,id DESC);
CREATE INDEX agent_memory_scope ON agent_learning_memory(agent,at DESC);
CREATE TABLE agent_performance_scores (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL,
  metrics_json TEXT NOT NULL, UNIQUE(agent,at,source)
) WITHOUT ROWID;
CREATE TABLE agent_discussion_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, conversation_id TEXT, detail TEXT NOT NULL
);
CREATE INDEX agent_hub_audit_rate ON agent_discussion_audit_logs(actor,at);
UPDATE learning_roundtables SET status='CANCELLED', lease_until=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  notice='Archived during Collaboration Hub migration. Earlier discussion and usage are preserved.'
  WHERE status IN ('QUEUED','RUNNING');
