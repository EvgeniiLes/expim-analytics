import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Store } from '../docs/js/db.js';
import { seed } from '../docs/js/seed.js';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const read = (f) => readFileSync(new URL(`../docs/sql/${f}`, import.meta.url), 'utf8');

export const sql = { schema: read('schema.sql'), report: read('report.sql'), stock: read('stock.sql') };
export const ALL = ['2000-01-01', '2999-12-31'];

export async function newStore({ withSeed = true } = {}) {
  const SQL = await initSqlJs();
  const store = new Store(SQL, sql);
  if (withSeed) seed(store);
  return store;
}

export async function newYearStore() {
  const { seedYear } = await import('../docs/js/seed.js');
  const SQL = await initSqlJs();
  const store = new Store(SQL, sql);
  seedYear(store);
  return store;
}
