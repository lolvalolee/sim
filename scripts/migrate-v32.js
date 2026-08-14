// migrate-v32.js — пакет вантажних документів від перевізника + кабінет експедитора
const Database = require('better-sqlite3');
require('dotenv').config();

const db = new Database(process.env.DB_PATH || './data/simulator.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS cargo_doc_packs (
    id                    TEXT PRIMARY KEY,
    session_id            TEXT NOT NULL,
    letter_id             TEXT NOT NULL,
    carrier_id            TEXT,
    scenario              TEXT NOT NULL DEFAULT 'ok',
    missing_json          TEXT DEFAULT '[]',
    client_verdict        TEXT DEFAULT 'pending',
    client_checked_at     TEXT,
    student_told_wait     INTEGER DEFAULT 0,
    revision              INTEGER NOT NULL DEFAULT 1,
    created_at            TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_cargopacks_session ON cargo_doc_packs(session_id, letter_id)`);

db.exec(`
  CREATE TABLE IF NOT EXISTS cargo_docs (
    id            TEXT PRIMARY KEY,
    pack_id       TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    letter_id     TEXT NOT NULL,
    carrier_id    TEXT,
    doc_type      TEXT NOT NULL,
    filename      TEXT,
    html          TEXT,
    hidden_json   TEXT DEFAULT '[]',
    status        TEXT NOT NULL DEFAULT 'inbox',
    created_at    TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_cargodocs_pack ON cargo_docs(pack_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_cargodocs_session ON cargo_docs(session_id, letter_id)`);

console.log('✓ cargo_doc_packs + cargo_docs');
db.close();
console.log('migrate-v32 done');
