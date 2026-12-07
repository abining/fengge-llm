export const LEGACY_PRICING = Object.freeze({ version: 1, textTenths: 5, standardTenths: 30, longBaseTenths: 40, longEstimateTenths: 60, includedChars: 400, extraChars: 200, extraTenths: 10 });

export async function migrateSchema(db) {
  const postgres = db.dialect === 'postgres';
  const id = postgres ? 'VARCHAR(191)' : 'TEXT';
  const integer = postgres ? 'BIGINT' : 'INTEGER';
  const end = '';
  const tables = [
    `schema_migrations (version INTEGER PRIMARY KEY, applied_at ${integer} NOT NULL)`,
    `users (id ${id} PRIMARY KEY, phone ${id} UNIQUE, email ${postgres ? 'VARCHAR(254)' : 'TEXT'} UNIQUE, password_hash TEXT NOT NULL, email_verified_at ${integer}, role VARCHAR(20) NOT NULL DEFAULT 'user', status VARCHAR(20) NOT NULL DEFAULT 'active', created_at ${integer} NOT NULL)`,
    `accounts (user_id ${id} PRIMARY KEY, balance_tenths ${integer} NOT NULL DEFAULT 0, held_tenths ${integer} NOT NULL DEFAULT 0, FOREIGN KEY (user_id) REFERENCES users(id), CHECK(balance_tenths>=0), CHECK(held_tenths>=0 AND held_tenths<=balance_tenths))`,
    `sessions (token_hash ${id} PRIMARY KEY, user_id ${id} NOT NULL, expires_at ${integer} NOT NULL, created_at ${integer} NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id))`,
    `otp_challenges (id ${id} PRIMARY KEY, email ${postgres ? 'VARCHAR(254)' : 'TEXT'} NOT NULL, purpose VARCHAR(20) NOT NULL, code_hash ${id} NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at ${integer} NOT NULL, consumed_at ${integer}, created_at ${integer} NOT NULL)`,
    `rate_limits ("key" ${id} PRIMARY KEY, count INTEGER NOT NULL, resets_at ${integer} NOT NULL)`,
    `conversations (id ${id} PRIMARY KEY, user_id ${id} NOT NULL, title TEXT NOT NULL, created_at ${integer} NOT NULL, updated_at ${integer} NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id))`,
    `messages (id ${id} PRIMARY KEY, conversation_id ${id} NOT NULL, user_id ${id} NOT NULL, role VARCHAR(20) NOT NULL, content ${postgres ? "TEXT NOT NULL DEFAULT ('')" : "TEXT NOT NULL DEFAULT ''"}, status VARCHAR(30) NOT NULL, text_complete INTEGER NOT NULL DEFAULT 0, text_cost_tenths ${integer} NOT NULL DEFAULT 0, voice_cost_tenths ${integer} NOT NULL DEFAULT 0, voice_tier VARCHAR(20) NOT NULL DEFAULT 'standard', audio_kind VARCHAR(20), audio_path TEXT, audio_content_type TEXT, pricing_json TEXT, created_at ${integer} NOT NULL, FOREIGN KEY(conversation_id) REFERENCES conversations(id), FOREIGN KEY(user_id) REFERENCES users(id))`,
    `operations (id ${id} PRIMARY KEY, user_id ${id} NOT NULL, kind VARCHAR(20) NOT NULL, request_key ${id} NOT NULL, request_hash ${id} NOT NULL, resource_id ${id}, status VARCHAR(30) NOT NULL, hold_tenths ${integer} NOT NULL DEFAULT 0, cost_tenths ${integer} NOT NULL DEFAULT 0, result_json TEXT, error TEXT, pricing_json TEXT, created_at ${integer} NOT NULL, updated_at ${integer} NOT NULL, UNIQUE(user_id,kind,request_key), FOREIGN KEY(user_id) REFERENCES users(id))`,
    `ledger (id ${id} PRIMARY KEY, user_id ${id} NOT NULL, kind VARCHAR(30) NOT NULL, delta_tenths ${integer} NOT NULL, hold_delta_tenths ${integer} NOT NULL DEFAULT 0, balance_after ${integer} NOT NULL, held_after ${integer} NOT NULL, reference_id ${id} NOT NULL, note TEXT NOT NULL, created_at ${integer} NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id))`,
    `orders (id ${id} PRIMARY KEY, user_id ${id} NOT NULL, request_key ${id} NOT NULL, package_key ${id} NOT NULL, amount_cents ${integer} NOT NULL, points_tenths ${integer} NOT NULL, currency VARCHAR(10) NOT NULL, provider VARCHAR(30) NOT NULL, status VARCHAR(30) NOT NULL, checkout_id ${id} UNIQUE, checkout_url TEXT, expires_at ${integer} NOT NULL, paid_at ${integer}, created_at ${integer} NOT NULL, UNIQUE(user_id,request_key), FOREIGN KEY(user_id) REFERENCES users(id))`,
    `payment_events (event_id ${id} PRIMARY KEY, order_id ${id} NOT NULL, provider VARCHAR(30) NOT NULL, created_at ${integer} NOT NULL, FOREIGN KEY(order_id) REFERENCES orders(id))`,
    `pricing_versions (version INTEGER PRIMARY KEY, pricing_json TEXT NOT NULL, created_at ${integer} NOT NULL)`,
    `package_versions (version INTEGER PRIMARY KEY, packages_json TEXT NOT NULL, created_at ${integer} NOT NULL)`,
    `admin_audit (id ${id} PRIMARY KEY, actor_id ${id} NOT NULL, target_id ${id}, action VARCHAR(50) NOT NULL, reason TEXT NOT NULL, request_key ${id}, before_json TEXT, after_json TEXT, created_at ${integer} NOT NULL, UNIQUE(actor_id,action,request_key), FOREIGN KEY(actor_id) REFERENCES users(id))`,
    `admin_adjustments (id ${id} PRIMARY KEY, actor_id ${id} NOT NULL, user_id ${id} NOT NULL, request_key ${id} NOT NULL, request_hash ${id} NOT NULL, delta_tenths ${integer} NOT NULL, reason TEXT NOT NULL, created_at ${integer} NOT NULL, UNIQUE(actor_id,request_key), FOREIGN KEY(actor_id) REFERENCES users(id), FOREIGN KEY(user_id) REFERENCES users(id))`,
  ];
  for (const definition of tables) await db.exec(`CREATE TABLE IF NOT EXISTS ${definition}${end}`);
  if (!postgres) {
    const userColumns = await db.prepare('PRAGMA table_info(users)').all();
    if (userColumns.some(column => column.name === 'phone' && column.notnull)) {
      await db.exec('PRAGMA foreign_keys=OFF');
      try {
        await db.transaction(async () => {
          await db.exec("CREATE TABLE users_email_migration (id TEXT PRIMARY KEY, phone TEXT UNIQUE, email TEXT UNIQUE, password_hash TEXT NOT NULL, email_verified_at INTEGER, role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL)");
          const names = new Set(userColumns.map(column => column.name));
          const columns = ['id', 'phone', 'email', 'password_hash', 'email_verified_at', 'role', 'status', 'created_at'].filter(name => names.has(name));
          await db.exec(`INSERT INTO users_email_migration (${columns.join(',')}) SELECT ${columns.join(',')} FROM users`);
          await db.exec('DROP TABLE users'); await db.exec('ALTER TABLE users_email_migration RENAME TO users'); await db.exec('DELETE FROM sessions');
        }).immediate();
      } finally { await db.exec('PRAGMA foreign_keys=ON'); }
    }
    for (const [table, column, type] of [['users', 'email', 'TEXT'], ['users', 'email_verified_at', 'INTEGER'], ['users', 'role', "TEXT NOT NULL DEFAULT 'user'"], ['users', 'status', "TEXT NOT NULL DEFAULT 'active'"], ['messages', 'pricing_json', 'TEXT'], ['operations', 'pricing_json', 'TEXT']]) {
      const columns = await db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some(item => item.name === column)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    const otpColumns = await db.prepare('PRAGMA table_info(otp_challenges)').all();
    if (!otpColumns.some(column => column.name === 'email')) {
      await db.exec('DROP TABLE otp_challenges'); await db.exec(`CREATE TABLE ${tables.find(definition => definition.startsWith('otp_challenges '))}`);
    }
    await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email)');
  }
  const indexes = [
    ['sessions_user', 'sessions', 'user_id'], ['otp_email', 'otp_challenges', 'email,purpose,created_at'],
    ['conversations_user', 'conversations', 'user_id,updated_at,id'], ['messages_conversation', 'messages', 'conversation_id,created_at,id'],
    ['operations_active', 'operations', 'user_id,kind,status'], ['ledger_user', 'ledger', 'user_id,created_at,id'],
    ['orders_user', 'orders', 'user_id,created_at,id'], ['audit_created', 'admin_audit', 'created_at,id'],
  ];
  for (const [name, table, columns] of indexes) {
    await db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${columns})`);
  }
  await db.transaction(async () => {
    const snapshot = JSON.stringify(LEGACY_PRICING);
    await db.prepare('UPDATE messages SET pricing_json=? WHERE pricing_json IS NULL').run(snapshot);
    await db.prepare('UPDATE operations SET pricing_json=? WHERE pricing_json IS NULL').run(snapshot);
    if (!await db.prepare('SELECT version FROM pricing_versions WHERE version=1').get()) await db.prepare('INSERT INTO pricing_versions (version,pricing_json,created_at) VALUES (1,?,?)').run(snapshot, Date.now());
    if (!await db.prepare('SELECT version FROM schema_migrations WHERE version=2').get()) await db.prepare('INSERT INTO schema_migrations (version,applied_at) VALUES (2,?)').run(Date.now());
  }).immediate();
  if (!postgres) {
    if ((await db.prepare('PRAGMA foreign_key_check').all()).length) throw new Error('SQLite migration found foreign key violations');
    await db.exec('PRAGMA user_version=2');
  }
}
