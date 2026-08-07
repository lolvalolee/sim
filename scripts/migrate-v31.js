// migrate-v31.js — rate_basis_agreed (курс «як домовились» у переписці)
const Database = require('better-sqlite3');
require('dotenv').config();

const db = new Database(process.env.DB_PATH || './data/simulator.db');

function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}

if (!hasColumn('order_progress', 'rate_basis_agreed')) {
  db.exec('ALTER TABLE order_progress ADD COLUMN rate_basis_agreed TEXT');
  console.log('✓ order_progress.rate_basis_agreed');
} else {
  console.log('· order_progress.rate_basis_agreed already exists');
}

db.close();
console.log('migrate-v31 done');
