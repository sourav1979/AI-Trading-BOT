"""Read-only live verification using the local engine's existing authenticated client."""
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ai_agent.learning_access import LearningAccess
from ai_agent.worker_client import WorkerClient
from ai_agent.config import CACHE_DIR, RUN_DIR

client = WorkerClient()
reader = LearningAccess(client)
provenance = reader.refresh(force=True)
assert provenance["varsity_notes"] == 120, "Incomplete local Varsity collection"
assert not provenance["stale"], "Reference cache is stale"
catalog = reader.snapshot["catalog"]["datasets"]
assert not set(catalog).intersection({"sessions", "admin_auth", "recovery_codes", "agent_state"})
pages = {}
for dataset in ("rag_documents", "model_metrics", "paper_trades", "agent_learning_memory", "macro_news_feed", "global_macro_quotes", "ai_providers"):
    if dataset not in catalog:
        continue
    page = reader.read(dataset, limit=2)
    assert all(not any(key in row for key in ("api_key_enc", "password_hash", "access_token", "refresh_token")) for row in page["rows"])
    pages[dataset] = len(page["rows"])
matches = reader.search("What is gamma and how does it change option delta?", 8)["memories"]
assert any(m["kind"] == "KNOWLEDGE" for m in matches), "No live knowledge retrieval"
report = {"localReference": provenance, "datasetPagesVerified": pages, "semanticKnowledgeMatches": sum(m["kind"] == "KNOWLEDGE" for m in matches),
          "referenceContextAvailable": bool(reader.snapshot.get("context"))}
if '--engine' in sys.argv:
    engine = json.loads((RUN_DIR / 'engine_state.json').read_text(encoding='utf-8'))
    assert engine['engine_status'] == 'RUNNING'
    assert engine['startup']['d1_data']['fetched']['knowledge'] == provenance['knowledge_documents']
    with sqlite3.connect((CACHE_DIR / 'market.db').resolve().as_uri() + '?mode=ro', uri=True) as con:
        payload = json.loads(con.execute('SELECT payload FROM predictions_local ORDER BY created_at DESC LIMIT 1').fetchone()[0])
    assert payload['data']['learningAccess']['varsity_notes'] == 120
    report['runningEngine'] = {'status': engine['engine_status'], 'loadedModels': len(engine['startup']['models']),
                               'forecastReferenceVarsityNotes': payload['data']['learningAccess']['varsity_notes'], 'lastPrediction': engine['last_prediction']}
Path("scratch/shared-learning-live-audit.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
print(json.dumps(report, indent=2))
