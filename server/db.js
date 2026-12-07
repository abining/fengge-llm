import Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { migrateSchema } from '../migrations/schema.js';


function toPostgresParameters(sql) {
  let result = '', parameter = 0, quote = null, comment = null;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i], next = sql[i + 1];
    if (comment === 'line') { result += char; if (char === '\n') comment = null; continue; }
    if (comment === 'block') { result += char; if (char === '*' && next === '/') { result += next; i++; comment = null; } continue; }
    if (quote) {
      result += char;
      if (char === quote) { if (next === quote) { result += next; i++; } else quote = null; }
      continue;
    }
    if (char === "'" || char === '"') { quote = char; result += char; }
    else if (char === '-' && next === '-') { comment = 'line'; result += char + next; i++; }
    else if (char === '/' && next === '*') { comment = 'block'; result += char + next; i++; }
    else result += char === '?' ? '$' + ++parameter : char;
  }
  return result;
}

// The lifetime-owned connection carries an advisory lock and all SQL: losing it also
// removes the old process's ability to write. Provider I/O stays outside SQL transactions.
export async function openDatabase(configOrFilename = ':memory:') {
  const config = typeof configOrFilename === 'string' ? { databaseProvider: 'sqlite', databasePath: configOrFilename } : configOrFilename;
  const dialect = config.databaseProvider || config.databaseDriver || (config.databaseUrl ? 'postgres' : 'sqlite');
  if (!['postgres', 'sqlite'].includes(dialect)) throw new Error('Unsupported database provider');
  if (config.production && dialect !== 'postgres') throw new Error('Production requires PostgreSQL');
  let connection, pool, lockName, closed = false, fatal = null, sequence = 0, tail = Promise.resolve();
  const context = new AsyncLocalStorage(), fatalHandlers = new Set();
  const markFatal = error => {
    if (closed || fatal) return;
    fatal = error || new Error('Database ownership connection lost');
    for (const handler of fatalHandlers) { try { handler(fatal); } catch {} }
  };
  if (dialect === 'postgres') {
    const { Pool } = await import('pg');
    pool = new Pool(config.databaseUrl ? { connectionString: config.databaseUrl, ssl: config.postgresSsl || undefined, max: 1 } : {
      host: config.postgresHost, port: config.postgresPort || 5432, user: config.postgresUser,
      password: config.postgresPassword, database: config.postgresDatabase,
      ssl: config.postgresSsl || undefined, max: 1,
    });
    try {
      connection = await pool.connect();
      const { rows } = await connection.query('SELECT current_database() AS name');
      if (!rows[0]?.name) throw new Error('PostgreSQL database must be configured');
      lockName = BigInt.asIntN(64, BigInt('0x' + createHash('sha256').update('fengge:' + rows[0].name).digest('hex').slice(0, 16))).toString();
      const locks = await connection.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [lockName]);
      if (locks.rows[0].acquired !== true) throw new Error('Another service process owns this database');
      connection.on('error', markFatal);
      connection.on('end', () => markFatal(new Error('Database ownership connection ended')));
    } catch (error) { connection?.release(true); await pool.end(); throw error; }
  } else {
    const filename = config.databasePath || ':memory:';
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    connection = new Database(filename);
    if (filename !== ':memory:') chmodSync(filename, 0o600);
    connection.pragma('journal_mode = WAL'); connection.pragma('foreign_keys = ON'); connection.pragma('busy_timeout = 5000');
  }
  const ensureOpen = () => { if (closed) throw new Error('Database is closed'); if (fatal) throw new Error('Database service ownership lost', { cause: fatal }); };
  const serialized = async callback => {
    ensureOpen();
    const inherited = context.getStore();
    if (inherited?.db === db) {
      if (!inherited.active) throw new Error('Transaction context has already ended');
      return callback(inherited);
    }
    const previous = tail; let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    try { ensureOpen(); return await context.run({ db, active: true, transactionDepth: 0 }, async () => {
      const current = context.getStore();
      try { return await callback(current); } finally { current.active = false; }
    }); } finally { release(); }
  };
  const normalize = row => {
    if (!row) return undefined;
    const result = { ...row };
    for (const [key, value] of Object.entries(result)) {
      if (typeof value === 'bigint' || (typeof value === 'string' && /^-?\d+$/.test(value) && (/(?:_at|_tenths|_cents|_after)$/.test(key) || ['count', 'n', 'balance', 'held', 'total', 'active', 'disabled', 'paid', 'pending', 'version', 'seq', 'resets_at'].includes(key)))) {
        const numeric = Number(value);
        if (!Number.isSafeInteger(numeric)) throw new Error(`Database integer exceeds safe range: ${key}`);
        result[key] = numeric;
      }
    }
    return result;
  };
  const raw = async (sql, values = [], kind = 'all') => {
    ensureOpen();
    try {
      if (dialect === 'sqlite') {
        if (kind === 'exec') return connection.exec(sql);
        const statement = connection.prepare(sql);
        if (kind === 'run') { const result = statement.run(...values); return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }; }
        return kind === 'get' ? normalize(statement.get(...values)) : statement.all(...values).map(normalize);
      }
      const result = await connection.query(toPostgresParameters(sql), values);
      if (kind === 'run') return { changes: result.rowCount, lastInsertRowid: 0 };
      if (kind === 'exec') return result;
      return kind === 'get' ? normalize(result.rows[0]) : result.rows.map(normalize);
    } catch (error) {
      if (error.fatal || ['57P01', '57P02', '57P03', '08006', '08003', 'ECONNRESET', 'ECONNREFUSED'].includes(error.code)) markFatal(error);
      throw error;
    }
  };
  const db = {
    dialect,
    prepare(sql) { return Object.fromEntries(['get', 'all', 'run'].map(kind => [kind, (...args) => serialized(() => raw(sql, args.map(value => value === undefined ? null : value), kind))])); },
    exec: sql => serialized(() => raw(sql, [], 'exec')),
    transaction(callback) {
      const execute = (...args) => serialized(async current => {
        const nested = current.transactionDepth > 0, savepoint = `sp_${++sequence}`;
        await raw(nested ? `SAVEPOINT ${savepoint}` : dialect === 'postgres' ? 'START TRANSACTION' : 'BEGIN IMMEDIATE', [], 'exec');
        current.transactionDepth++;
        try {
          const value = await callback(...args);
          await raw(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT', [], 'exec');
          return value;
        } catch (error) {
          try { await raw(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK', [], 'exec'); if (nested) await raw(`RELEASE SAVEPOINT ${savepoint}`, [], 'exec'); }
          catch { if (!fatal) markFatal(new Error('Unable to roll back database transaction')); }
          throw error;
        } finally { current.transactionDepth--; }
      });
      execute.immediate = execute; return execute;
    },
    async lockAccount(userId) {
      if (!context.getStore()?.transactionDepth) throw new Error('lockAccount requires a transaction');
      return db.prepare(`SELECT * FROM accounts WHERE user_id=?${dialect === 'postgres' ? ' FOR UPDATE' : ''}`).get(userId);
    },
    onFatalLockLoss(callback) { fatalHandlers.add(callback); if (fatal) callback(fatal); return () => fatalHandlers.delete(callback); },
    async withServiceLock(callback) { ensureOpen(); return callback(); },
    async close() {
      if (closed) return;
      await tail; closed = true;
      if (dialect === 'postgres') {
        if (!fatal) { try { await connection.query('SELECT pg_advisory_unlock($1::bigint)', [lockName]); } catch {} }
        connection.release(true); await pool.end();
      } else connection.close();
    },
  };
  try {
    if (config.requireEmptyDatabase) {
      if (dialect !== 'postgres') throw new Error('Empty-target import requires PostgreSQL');
      const tables = await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')").all();
      if (tables.length) throw new Error('Target is not empty: use a new dedicated PostgreSQL database');
    }
    if (dialect === 'postgres') await db.transaction(() => migrateSchema(db)).immediate();
    else await migrateSchema(db);
  } catch (error) { await db.close(); throw error; }
  return db;
}
