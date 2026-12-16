// Run lineage (migrations/0056_run_lineage.sql): trades and closed-trade RAG documents get the run ID of the ticket they came
// from. Applied to an in-memory SQLite (node:sqlite) with the minimal tables the migration touches.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
const MIGRATION = readFileSync(resolve(globalThis.process.cwd(), '..', 'migrations', '0056_run_lineage.sql'), 'utf8');

function seeded() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE trade_tickets (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
    CREATE TABLE paper_trades (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL);
    CREATE TABLE rag_documents (id TEXT PRIMARY KEY, doc_type TEXT);
    INSERT INTO trade_tickets (id, run_id) VALUES ('tk1', 'run-A'), ('tk2', 'run-B');
    INSERT INTO paper_trades (id, ticket_id) VALUES ('tr1', 'tk1'), ('tr2', 'tk2'), ('tr3', 'tk-missing');
    INSERT INTO rag_documents (id, doc_type) VALUES ('trade:tr1', 'CLOSED_TRADE'), ('trade:tr2', 'CLOSED_TRADE'), ('trade:tr9', 'CLOSED_TRADE'), ('news:1', 'NEWS');
  `);
  return db;
}

describe('run lineage migration', () => {
  it('adds run_id to trades and closed-trade documents, backfilled from the ticket', () => {
    const db = seeded();
    db.exec(MIGRATION);
    const trades = Object.fromEntries(db.prepare('SELECT id, run_id FROM paper_trades').all().map(r => [r.id, r.run_id]));
    expect(trades).toEqual({ tr1: 'run-A', tr2: 'run-B', tr3: null });
    const docs = Object.fromEntries(db.prepare('SELECT id, run_id FROM rag_documents').all().map(r => [r.id, r.run_id]));
    expect(docs).toEqual({ 'trade:tr1': 'run-A', 'trade:tr2': 'run-B', 'trade:tr9': null, 'news:1': null });
  });

  it('is safe to re-run the backfill: linked rows keep their run ID', () => {
    const db = seeded();
    db.exec(MIGRATION);
    db.exec("UPDATE trade_tickets SET run_id = 'run-changed' WHERE id = 'tk1'");
    const backfill = MIGRATION.split('-- Backfill from the ticket')[1];
    db.exec('-- Backfill from the ticket' + backfill);
    const row = db.prepare("SELECT run_id FROM paper_trades WHERE id = 'tr1'").get();
    expect(row.run_id).toBe('run-A');
  });
});
