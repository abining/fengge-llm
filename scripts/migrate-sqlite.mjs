import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { LEGACY_PRICING } from '../migrations/schema.js';
import { validatePricing, validatePackages } from '../server/billing.js';

const TABLES = ['users', 'accounts', 'conversations', 'messages', 'operations', 'ledger', 'orders', 'payment_events', 'pricing_versions', 'package_versions', 'admin_audit', 'admin_adjustments'];
const REQUIRED = ['users', 'accounts', 'conversations', 'messages', 'operations', 'ledger', 'orders', 'payment_events'];
const integer = (value, field) => { if (typeof value === 'bigint') value = Number(value); if (!Number.isSafeInteger(value)) throw new Error(`Unsafe integer in ${field}`); return value; };
export function inspectSqlite(filename) {
  const source = new Database(path.resolve(filename), { readonly: true, fileMustExist: true });
  source.defaultSafeIntegers(true);
  try {
    source.exec('BEGIN');
    if (source.pragma('integrity_check', { simple: true }) !== 'ok' || source.pragma('foreign_key_check').length) throw new Error('Source integrity or foreign key validation failed');
    const names = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    for (const table of REQUIRED) if (!names.has(table)) throw new Error(`Source table missing: ${table}`);
    const rows = Object.fromEntries(TABLES.map(table => [table, names.has(table) ? source.prepare(`SELECT * FROM "${table}" ORDER BY ${table.endsWith('_versions') ? 'version' : table === 'accounts' ? 'user_id' : table === 'payment_events' ? 'event_id' : 'id'}`).all().map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? integer(value, `${table}.${key}`) : value]))) : []]));
    const emails = new Set();
    for (const user of rows.users) {
      user.email = user.email?.trim().toLowerCase() || null;
      if (user.email && emails.has(user.email)) throw new Error('Source has conflicting normalized emails');
      if (user.email) emails.add(user.email);
      user.email_verified_at ??= null;
      if (user.email_verified_at && !user.email) throw new Error('Verified source identity has no email');
      user.role ??= 'user'; user.status ??= 'active'; user.phone ??= null;
      if (!['admin', 'user'].includes(user.role) || !['active', 'disabled'].includes(user.status)) throw new Error('Unsupported source user role or status');
    }
    for (const table of ['messages', 'operations']) for (const row of rows[table]) {
      row.pricing_json ||= JSON.stringify(LEGACY_PRICING);
      validatePricing(JSON.parse(row.pricing_json));
    }
    for (const row of rows.pricing_versions) validatePricing(JSON.parse(row.pricing_json));
    for (const row of rows.package_versions) validatePackages(JSON.parse(row.packages_json));
    if (!rows.pricing_versions.length) rows.pricing_versions.push({ version: 1, pricing_json: JSON.stringify(LEGACY_PRICING), created_at: rows.users.reduce((latest, user) => Math.max(latest, user.created_at), 0) });
    let balanceTenths = 0, heldTenths = 0;
    for (const account of rows.accounts) {
      const ledger = rows.ledger.filter(row => row.user_id === account.user_id), operations = rows.operations.filter(row => row.user_id === account.user_id && row.status === 'running');
      const sum = (items, field) => items.reduce((total, row) => integer(total + integer(row[field], field), field), 0);
      if (account.balance_tenths < 0 || account.held_tenths < 0 || account.held_tenths > account.balance_tenths || sum(ledger, 'delta_tenths') !== account.balance_tenths || sum(ledger, 'hold_delta_tenths') !== account.held_tenths || sum(operations, 'hold_tenths') !== account.held_tenths) throw new Error('Source account, ledger, or running hold reconciliation failed');
      balanceTenths = integer(balanceTenths + account.balance_tenths, 'total balance'); heldTenths = integer(heldTenths + account.held_tenths, 'total holds');
    }
    if (rows.users.length !== rows.accounts.length) throw new Error('Every source user must have one account');
    const excluded = Object.fromEntries(['sessions', 'otp_challenges', 'rate_limits'].map(table => [table, names.has(table) ? Number(source.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count) : 0]));
    const summary = { counts: Object.fromEntries(TABLES.map(table => [table, rows[table].length])), balanceTenths, heldTenths, runningOperations: rows.operations.filter(row => row.status === 'running').length, needsEmailLinking: rows.users.filter(row => !row.email || !row.email_verified_at).length, revoked: excluded, checksums: Object.fromEntries(TABLES.map(table => [table, createHash('sha256').update(JSON.stringify(rows[table])).digest('hex')])), audioFiles: rows.messages.filter(row => row.audio_path).map(row => ({ messageId: row.id, path: row.audio_path })) };
    source.exec('ROLLBACK');
    return { rows, summary };
  } finally { source.close(); }
}
export async function importSqlite(filename, config, { apply = false } = {}) {
  const snapshot = inspectSqlite(filename);
  if (!apply) return { mode: 'dry-run', ...snapshot.summary };
  if (config.databaseProvider !== 'postgres') throw new Error('Import target must be PostgreSQL');
  const target = await openDatabase({ ...config, requireEmptyDatabase: true });
  try {
    await target.transaction(async () => {
      // Recheck under the lifetime owner lock, including seed values produced by our migration.
      for (const table of TABLES.filter(name => name !== 'pricing_versions')) if ((await target.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get()).total !== 0) throw new Error('Target was populated before import acquired ownership');
      const pricing = await target.prepare('SELECT * FROM pricing_versions').all();
      if (pricing.length !== 1 || pricing[0].version !== 1 || pricing[0].pricing_json !== JSON.stringify(LEGACY_PRICING)) throw new Error('Target pricing is not the new database seed');
      await target.prepare('DELETE FROM pricing_versions').run();
      for (const table of TABLES) {
        const columns = new Set((await target.prepare("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=?").all(table)).map(row => row.column_name));
        for (const row of snapshot.rows[table]) {
          const keys = Object.keys(row).filter(key => columns.has(key));
          await target.prepare(`INSERT INTO "${table}" (${keys.map(key => `"${key}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(key => row[key]));
        }
      }
      for (const table of TABLES) if ((await target.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get()).total !== snapshot.rows[table].length) throw new Error(`Import count mismatch: ${table}`);
      const accounts = await target.prepare('SELECT * FROM accounts').all();
      for (const account of accounts) {
        const totals = await target.prepare('SELECT COALESCE(SUM(delta_tenths),0) AS balance_tenths,COALESCE(SUM(hold_delta_tenths),0) AS held_tenths FROM ledger WHERE user_id=?').get(account.user_id);
        const holds = await target.prepare("SELECT COALESCE(SUM(hold_tenths),0) AS held_tenths FROM operations WHERE user_id=? AND status='running'").get(account.user_id);
        if (totals.balance_tenths !== account.balance_tenths || totals.held_tenths !== account.held_tenths || holds.held_tenths !== account.held_tenths) throw new Error('Imported financial reconciliation failed');
      }
    }).immediate();
    return { mode: 'applied', ...snapshot.summary };
  } finally { await target.close(); }
}
async function main() {
  const args = process.argv.slice(2), sourceIndex = args.indexOf('--source');
  if (args.includes('--help')) { console.log('node --env-file-if-exists=.env scripts/migrate-sqlite.mjs --source /path/backup.sqlite [--apply]\nDefault: read-only validation and dry-run. --apply requires a newly created empty PGDATABASE and imports no sessions, OTPs or rate limits. Stop old writes and back up audio before applying.'); return; }
  if (sourceIndex < 0 || !args[sourceIndex + 1] || args.some((value, index) => index !== sourceIndex + 1 && !['--source', '--apply'].includes(value))) throw new Error('Usage: migrate-sqlite.mjs --source /path/backup.sqlite [--apply]');
  const ssl = process.env.PGSSL === 'false' ? false : { rejectUnauthorized: true };
  const config = { databaseProvider: 'postgres', postgresHost: process.env.PGHOST || '127.0.0.1', postgresPort: Number(process.env.PGPORT || 5432), postgresUser: process.env.PGUSER, postgresPassword: process.env.PGPASSWORD, postgresDatabase: process.env.PGDATABASE, postgresSsl: ssl };
  if (args.includes('--apply') && (!config.postgresUser || !config.postgresDatabase)) throw new Error('--apply requires explicit PGUSER and PGDATABASE');
  console.log(JSON.stringify(await importSqlite(args[sourceIndex + 1], config, { apply: args.includes('--apply') }), null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => { console.error('Migration failed:', error.code || error.message); process.exitCode = 1; });
