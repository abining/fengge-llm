import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import Stripe from 'stripe';
import { openDatabase } from '../server/db.js';
import { createBilling } from '../server/billing.js';
import { importSqlite } from '../scripts/migrate-sqlite.mjs';
import { fixture, testConfig, chatBody, parseEvents, invariant, waitFor } from './helpers.js';

// Deliberately fixed to a disposable local database. Never use an application's PGDATABASE.
const enabled = process.env.TEST_POSTGRES === '1';
const connection = { host: '127.0.0.1', port: 45432, user: 'fengge_test', password: process.env.TEST_POSTGRES_PASSWORD, database: 'fengge_acceptance' };
const config = () => testConfig({ DATABASE_PROVIDER: 'postgres', PGHOST: connection.host, PGPORT: String(connection.port), PGUSER: connection.user, PGPASSWORD: connection.password, PGDATABASE: connection.database });
const pgTest = (name, callback) => test(name, { skip: !enabled }, callback);

async function resetDatabase() {
  assert.ok(connection.password, 'Set TEST_POSTGRES_PASSWORD for the local test container');
  const admin = new Client({ ...connection, database: 'postgres' });
  await admin.connect();
  try {
    if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [connection.database])).rowCount) await admin.query('CREATE DATABASE fengge_acceptance');
  } finally { await admin.end(); }
  const reset = new Client(connection);
  await reset.connect();
  try { await reset.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); } finally { await reset.end(); }
}

async function database(t) {
  await resetDatabase();
  const db = await openDatabase(config());
  t.after(() => db.close());
  return db;
}

async function seed(db, balance = 100, role = 'user') {
  const id = randomUUID(), billing = createBilling(db);
  await db.prepare('INSERT INTO users (id,email,password_hash,role,created_at) VALUES (?,?,?,?,?)').run(id, `${id}@example.com`, 'test-only', role, Date.now());
  await db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(id);
  await billing.credit(id, balance, id, 'welcome', 'acceptance seed');
  return id;
}

pgTest('PostgreSQL rolls back nested work without leaking unrelated queries into a transaction', async t => {
  const db = await database(t);
  await db.exec('CREATE TABLE acceptance_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  await db.transaction(async () => {
    await db.prepare('INSERT INTO acceptance_probe VALUES (?,?)').run(1, 'outer');
    await assert.rejects(db.transaction(async () => {
      await db.prepare('INSERT INTO acceptance_probe VALUES (?,?)').run(2, 'nested');
      throw new Error('nested rollback');
    })(), /nested rollback/);
    assert.equal(await db.prepare('SELECT id FROM acceptance_probe WHERE id=2').get(), undefined);
    await db.prepare('INSERT INTO acceptance_probe VALUES (?,?)').run(3, 'outer continues');
  })();
  assert.deepEqual((await db.prepare('SELECT id FROM acceptance_probe ORDER BY id').all()).map(row => row.id), [1, 3]);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  const transaction = db.transaction(async () => {
    await db.prepare('INSERT INTO acceptance_probe VALUES (?,?)').run(4, 'rolled back');
    entered(); await barrier; throw new Error('outer rollback');
  })();
  const rejection = assert.rejects(transaction, /outer rollback/);
  await started;
  let unrelatedFinished = false;
  const unrelated = db.prepare('INSERT INTO acceptance_probe VALUES (?,?)').run(5, 'independent').then(() => { unrelatedFinished = true; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(unrelatedFinished, false, 'unrelated write must wait outside the active transaction');
  release(); await rejection; await unrelated;
  assert.deepEqual((await db.prepare('SELECT id FROM acceptance_probe ORDER BY id').all()).map(row => row.id), [1, 3, 5]);
  const literal = await db.prepare("SELECT '?' AS literal, ?::text AS supplied /* ? */ -- ?\n").get('value');
  assert.deepEqual(literal, { literal: '?', supplied: 'value' });
});

pgTest('PostgreSQL concurrent reservations and settlements preserve money and request idempotency', async t => {
  const db = await database(t), billing = createBilling(db), userId = await seed(db);
  const attempts = await Promise.allSettled(Array.from({ length: 30 }, () => billing.reserve({ userId, kind: 'tts', key: randomUUID(), hash: 'same-content', amount: 30 })));
  const operations = attempts.filter(result => result.status === 'fulfilled').map(result => result.value.operation);
  assert.equal(operations.length, 3);
  for (const result of attempts.filter(result => result.status === 'rejected')) assert.equal(result.reason.status, 402);
  assert.deepEqual(await billing.account(userId), { balanceTenths: 100, heldTenths: 90, availableTenths: 10 });
  await Promise.all(operations.flatMap(operation => Array.from({ length: 8 }, () => billing.settle(operation.id, 25, 'complete', {}))));
  assert.deepEqual(await billing.account(userId), { balanceTenths: 25, heldTenths: 0, availableTenths: 25 });
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE user_id=? AND kind='spend'").get(userId)).n, 3);
  const repeated = await Promise.all(Array.from({ length: 12 }, () => billing.reserve({ userId, kind: 'tts', key: 'stable-request', hash: 'content', amount: 10 })));
  assert.equal(new Set(repeated.map(result => result.operation.id)).size, 1);
  assert.equal(repeated.filter(result => !result.reused).length, 1);
  await assert.rejects(billing.reserve({ userId, kind: 'tts', key: 'stable-request', hash: 'different', amount: 10 }), error => error.status === 409);
  await billing.settle(repeated[0].operation.id, 0, 'failed', null);
  await invariant(db, userId);
});

pgTest('PostgreSQL recovers completed text using its original price after a catalog change and reopen', async t => {
  let db = await database(t), billing = createBilling(db);
  const original = await billing.getPricing(), users = [];
  for (const complete of [1, 0]) {
    const userId = await seed(db), conversationId = randomUUID(), messageId = randomUUID(); users.push(userId);
    await db.prepare('INSERT INTO conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(conversationId, userId, 'recovery', Date.now(), Date.now());
    await db.prepare('INSERT INTO messages (id,conversation_id,user_id,role,content,status,text_complete,pricing_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(messageId, conversationId, userId, 'assistant', 'persisted answer', 'voice_pending', complete, JSON.stringify(original), Date.now());
    await billing.reserve({ userId, kind: 'chat', key: randomUUID(), hash: 'recovery', amount: 60, resourceId: messageId, pricing: original });
  }
  await billing.updatePricing({ ...original, textTenths: 12, standardTenths: 45 });
  await db.close(); db = await openDatabase(config()); t.after(() => db.close()); billing = createBilling(db);
  assert.equal(await billing.recover(), 2);
  assert.equal((await billing.account(users[0])).balanceTenths, 95);
  assert.equal((await billing.account(users[1])).balanceTenths, 100);
  assert.equal(await billing.recover(), 0);
  assert.equal((await db.prepare('SELECT text_cost_tenths FROM messages WHERE user_id=?').get(users[0])).text_cost_tenths, 5);
  for (const userId of users) await invariant(db, userId);
});

pgTest('PostgreSQL chat, manual voice and order fulfillment honor immutable price snapshots', async t => {
  const db = await database(t), f = await fixture(t, { db, config: config(), providers: { chat: async function* () { yield 'A completed answer.'; } } });
  const user = await f.register(), body = chatBody();
  const first = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body });
  assert.equal(first.response.status, 200);
  const done = parseEvents(first.data).find(event => event.event === 'done').data;
  const order = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: 'starter', requestId: randomUUID() } });
  assert.equal(order.response.status, 201);
  await f.billing.updatePricing({ ...await f.billing.getPricing(), textTenths: 12, standardTenths: 45 });
  await f.billing.updatePackages([{ key: 'starter', name: 'Changed', amountCents: 1500, pointsTenths: 900 }]);
  const voiced = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: done.message.id } });
  assert.equal(voiced.response.status, 200); assert.equal(voiced.data.message.voiceCostTenths, 25);
  assert.equal(voiced.data.account.balanceTenths, 70);
  const replay = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body });
  assert.equal(replay.data.reused, true); assert.equal(replay.data.account.balanceTenths, 70);
  const next = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody() });
  assert.equal(parseEvents(next.data).find(event => event.event === 'done').data.costTenths, 12);
  const paid = await Promise.all(Array.from({ length: 12 }, () => f.request(`/api/orders/${order.data.order.id}/demo-pay`, { method: 'POST', cookie: user.cookie, body: {} })));
  assert.ok(paid.every(result => result.response.status === 200));
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 658);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='recharge'").get()).n, 1);
  const newOrder = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: 'starter', requestId: randomUUID() } });
  assert.equal(newOrder.data.order.amountCents, 1500); assert.equal(newOrder.data.order.pointsTenths, 900);
  await invariant(db, user.user.id);
});

pgTest('PostgreSQL in-flight chat retains its reserved price and failures refund without crossing user boundaries', async t => {
  const db = await database(t);
  let release, started, mode = 'held';
  const providerStarted = new Promise(resolve => { started = resolve; });
  const providerBarrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { db, config: config(), providers: {
    chat: async function* () {
      if (mode === 'held') { started(); await providerBarrier; }
      yield mode === 'failure' ? 'incomplete reply' : 'A completed reply.';
      if (mode === 'failure') throw new Error('upstream interrupted');
    },
    tts: async () => { throw new Error('voice upstream unavailable'); },
  } });
  const user = await f.register(), other = await f.register(), body = chatBody();
  const pending = f.request('/api/chat', { method: 'POST', cookie: user.cookie, body });
  await providerStarted;
  try {
    await f.billing.updatePricing({ ...await f.billing.getPricing(), textTenths: 12, standardTenths: 45 });
    assert.equal((await f.billing.account(user.user.id)).heldTenths, 5);
  } finally { release(); }
  const done = parseEvents((await pending).data).find(event => event.event === 'done').data;
  assert.equal(done.costTenths, 5); assert.equal(done.account.balanceTenths, 95);
  for (const [path, method, body] of [
    [`/api/chat/conversations/${done.message.conversationId}`, 'GET'],
    [`/api/messages/${done.message.id}/audio`, 'GET'],
    ['/api/tts', 'POST', { messageId: done.message.id }],
  ]) assert.equal((await f.request(path, { method, cookie: other.cookie, body })).response.status, 404);
  mode = 'failure';
  const failed = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('failed request', { ttsEnabled: true }) });
  assert.ok(parseEvents(failed.data).some(event => event.event === 'error'));
  assert.deepEqual(await f.billing.account(user.user.id), { balanceTenths: 95, heldTenths: 0, availableTenths: 95 });
  mode = 'complete';
  const voiceFailed = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('voice failure', { ttsEnabled: true }) });
  const textDone = parseEvents(voiceFailed.data).find(event => event.event === 'done').data;
  assert.equal(textDone.costTenths, 12); assert.ok(textDone.voiceError);
  assert.deepEqual(await f.billing.account(user.user.id), { balanceTenths: 83, heldTenths: 0, availableTenths: 83 });
  assert.deepEqual(await f.billing.account(other.user.id), { balanceTenths: 100, heldTenths: 0, availableTenths: 100 });
  for (const id of [user.user.id, other.user.id]) await invariant(db, id);
});

pgTest('PostgreSQL signed duplicate payment events credit the original order exactly once', async t => {
  const db = await database(t), secret = 'whsec_postgres_fixture', sdk = new Stripe('sk_test_not_real');
  const stripeClient = { webhooks: sdk.webhooks, checkout: { sessions: { create: async params => ({ id: `cs_${params.client_reference_id}`, url: 'https://checkout.stripe.com/test' }) } } };
  const f = await fixture(t, { db, config: { ...config(), paymentProvider: 'stripe', stripeSecret: 'sk_test_not_real', stripeWebhookSecret: secret }, stripeClient });
  const user = await f.register();
  const order = (await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: 'starter', requestId: randomUUID() } })).data.order;
  await f.billing.updatePackages([{ key: 'starter', name: 'Repriced', amountCents: 1500, pointsTenths: 900 }]);
  const session = { id: `cs_${order.id}`, metadata: { orderId: order.id }, client_reference_id: order.id, mode: 'payment', amount_total: 990, currency: 'cny', payment_status: 'paid' };
  const hook = async (eventId, patch = {}) => {
    const payload = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { ...session, ...patch } } });
    return fetch(f.base + '/api/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret }) }, body: payload });
  };
  assert.equal((await hook('evt_bad_amount', { amount_total: 1500 })).status, 400);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 100);
  const responses = await Promise.all(Array.from({ length: 16 }, (_, index) => hook(`evt_parallel_${index % 4}`)));
  assert.ok(responses.every(response => response.status === 200));
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 700);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='recharge'").get()).n, 1);
  assert.equal((await db.prepare('SELECT status FROM orders WHERE id=?').get(order.id)).status, 'paid');
  await invariant(db, user.user.id);
});

pgTest('PostgreSQL ownership rejects a second service and releases cleanly on close', async t => {
  const db = await database(t);
  await assert.rejects(openDatabase(config()), /Another service process owns this database/);
  assert.equal((await db.prepare('SELECT 1 AS ok').get()).ok, 1);
  await db.close();
  const reopened = await openDatabase(config());
  assert.equal((await reopened.prepare('SELECT 1 AS ok').get()).ok, 1);
  await reopened.close();
});

pgTest('PostgreSQL admin access, atomic adjustments, frozen balance and audit are enforced', async t => {
  const db = await database(t), f = await fixture(t, { db, config: config() });
  const admin = await f.register(), user = await f.register();
  await db.prepare("UPDATE users SET role='admin' WHERE id=?").run(admin.user.id);
  for (const path of ['/api/admin/summary', '/api/admin/users', '/api/admin/orders', '/api/admin/ledger', '/api/admin/audit', '/api/admin/catalog']) {
    assert.equal((await f.request(path)).response.status, 401);
    assert.equal((await f.request(path, { cookie: user.cookie })).response.status, 403);
    assert.equal((await f.request(path, { cookie: admin.cookie })).response.status, 200);
  }
  const summary = (await f.request('/api/admin/summary', { cookie: admin.cookie })).data;
  assert.deepEqual(summary.users, { total: 2, active: 2, disabled: 0 });
  assert.deepEqual(summary.orders, { total: 0, paid: 0, pending: 0, paidAmountCents: 0 });
  const adjustmentPath = `/api/admin/users/${user.user.id}/adjustments`;
  const adjustment = { deltaTenths: 50, reason: 'Customer support correction', requestId: randomUUID() };
  assert.equal((await f.request(adjustmentPath, { method: 'POST', cookie: user.cookie, body: adjustment })).response.status, 403);
  assert.equal((await f.request(adjustmentPath, { method: 'POST', cookie: admin.cookie, body: { ...adjustment, reason: '' } })).response.status, 400);
  for (const deltaTenths of [0, 1.5, 100000001, '50']) assert.equal((await f.request(adjustmentPath, { method: 'POST', cookie: admin.cookie, body: { ...adjustment, deltaTenths } })).response.status, 400);
  const adjusted = await Promise.all(Array.from({ length: 12 }, () => f.request(adjustmentPath, { method: 'POST', cookie: admin.cookie, body: adjustment })));
  assert.ok(adjusted.every(result => result.response.status === 200));
  assert.equal(adjusted.filter(result => !result.data.reused).length, 1);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 150);
  assert.equal((await f.request(adjustmentPath, { method: 'POST', cookie: admin.cookie, body: { ...adjustment, deltaTenths: 51 } })).response.status, 409);
  const hold = await f.billing.reserve({ userId: user.user.id, kind: 'tts', key: randomUUID(), hash: 'held', amount: 140 });
  const denied = await f.request(adjustmentPath, { method: 'POST', cookie: admin.cookie, body: { ...adjustment, deltaTenths: -11, requestId: randomUUID() } });
  assert.equal(denied.response.status, 409); assert.equal(denied.data.code, 'HELD_BALANCE');
  assert.deepEqual(await f.billing.account(user.user.id), { balanceTenths: 150, heldTenths: 140, availableTenths: 10 });
  const audit = (await db.prepare("SELECT * FROM admin_audit WHERE action='credits.adjust'").all());
  assert.equal(audit.length, 1); assert.equal(audit[0].actor_id, admin.user.id); assert.equal(audit[0].target_id, user.user.id);
  assert.equal(audit[0].reason, adjustment.reason); assert.equal(JSON.parse(audit[0].before_json).balanceTenths, 100); assert.equal(JSON.parse(audit[0].after_json).balanceTenths, 150);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='admin_adjustment'").get()).n, 1);
  await f.billing.settle(hold.operation.id, 0, 'failed', null);
  const pricing = await f.billing.getPricing();
  assert.equal((await f.request('/api/admin/pricing', { method: 'PUT', cookie: user.cookie, body: { pricing, reason: 'Unauthorized change' } })).response.status, 403);
  assert.equal((await f.request('/api/admin/pricing', { method: 'PUT', cookie: admin.cookie, body: { pricing: { ...pricing, textTenths: 0 }, reason: 'Invalid price rejected' } })).response.status, 400);
  assert.equal((await f.billing.getPricing()).version, pricing.version);
  const changed = await f.request('/api/admin/pricing', { method: 'PUT', cookie: admin.cookie, body: { pricing: { ...pricing, textTenths: 8 }, reason: 'Revised text pricing' } });
  assert.equal(changed.response.status, 200); assert.equal(changed.data.pricing.textTenths, 8);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action='pricing.update'").get()).n, 1);
  const order = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: 'starter', requestId: randomUUID() } });
  assert.equal((await f.request(`/api/admin/orders/${order.data.order.id}`, { method: 'PATCH', cookie: admin.cookie, body: { status: 'paid', reason: 'Attempt unsupported settlement' } })).response.status, 404);
  assert.equal((await db.prepare('SELECT status FROM orders WHERE id=?').get(order.data.order.id)).status, 'pending');
  const disabled = await f.request(`/api/admin/users/${user.user.id}/status`, { method: 'PATCH', cookie: admin.cookie, body: { status: 'disabled', reason: 'Account review requested' } });
  assert.equal(disabled.response.status, 200);
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } })).response.status, 401);
  await invariant(db, user.user.id);
});

pgTest('PostgreSQL ownership connection loss rejects all subsequent writes', async t => {
  const db = await database(t), userId = await seed(db), billing = createBilling(db);
  const { pid } = await db.prepare('SELECT pg_backend_pid() AS pid').get();
  let fatal;
  db.onFatalLockLoss(error => { fatal = error; });
  const breaker = new Client(connection); await breaker.connect();
  try { assert.equal((await breaker.query('SELECT pg_terminate_backend($1) AS killed', [pid])).rows[0].killed, true); }
  finally { await breaker.end(); }
  await waitFor(() => fatal);
  await assert.rejects(billing.credit(userId, 50, 'must-not-credit'), /ownership lost/);
  await assert.rejects(db.prepare('UPDATE accounts SET balance_tenths=999 WHERE user_id=?').run(userId), /ownership lost/);
  const observer = new Client(connection); await observer.connect();
  try { assert.equal(Number((await observer.query('SELECT balance_tenths FROM accounts WHERE user_id=$1', [userId])).rows[0].balance_tenths), 100); }
  finally { await observer.end(); }
});

pgTest('SQLite import preserves funds, identity and snapshots without modifying source or reusing a target', async t => {
  await resetDatabase();
  const directory = await mkdtemp(path.join(tmpdir(), 'fengge-pg-import-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'legacy.sqlite'), source = await openDatabase(filename);
  const billing = createBilling(source), legacy = await seed(source), verified = await seed(source);
  const verifiedAt = Date.now(), orderId = randomUUID(), messageId = randomUUID(), conversationId = randomUUID();
  await source.prepare('UPDATE users SET email=NULL,phone=? WHERE id=?').run('13900000000', legacy);
  await source.prepare('UPDATE users SET email_verified_at=? WHERE id=?').run(verifiedAt, verified);
  await source.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run('old-session', legacy, Date.now() + 60000, Date.now());
  await source.prepare('INSERT INTO conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(conversationId, legacy, 'saved', Date.now(), Date.now());
  await source.prepare('INSERT INTO messages (id,conversation_id,user_id,role,content,status,text_complete,pricing_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(messageId, conversationId, legacy, 'assistant', 'old complete reply', 'complete', 1, null, Date.now());
  await billing.reserve({ userId: legacy, kind: 'tts', key: 'pending-voice', hash: 'old', amount: 30, resourceId: messageId });
  await source.prepare('UPDATE operations SET pricing_json=NULL').run();
  await source.prepare('INSERT INTO orders (id,user_id,request_key,package_key,amount_cents,points_tenths,currency,provider,status,expires_at,paid_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(orderId, legacy, randomUUID(), 'starter', 990, 600, 'cny', 'demo', 'paid', Date.now(), Date.now(), Date.now());
  await source.prepare('INSERT INTO payment_events (event_id,order_id,provider,created_at) VALUES (?,?,?,?)').run('historical-payment', orderId, 'demo', Date.now());
  await billing.credit(legacy, 600, orderId);
  await source.close();
  const before = await readFile(filename);
  const preview = await importSqlite(filename, config());
  assert.equal(preview.mode, 'dry-run'); assert.equal(preview.balanceTenths, 800); assert.equal(preview.heldTenths, 30);
  assert.equal(preview.needsEmailLinking, 1); assert.equal(preview.revoked.sessions, 1);
  assert.deepEqual(await readFile(filename), before);
  const imported = await importSqlite(filename, config(), { apply: true });
  assert.equal(imported.mode, 'applied'); assert.deepEqual(imported.checksums, preview.checksums);
  assert.deepEqual(await readFile(filename), before);
  const target = await openDatabase(config());
  try {
    const legacyUser = await target.prepare('SELECT * FROM users WHERE id=?').get(legacy);
    assert.equal(legacyUser.email, null); assert.equal(legacyUser.email_verified_at, null); assert.equal(legacyUser.phone, '13900000000');
    assert.equal((await target.prepare('SELECT email_verified_at FROM users WHERE id=?').get(verified)).email_verified_at, verifiedAt);
    assert.equal((await target.prepare('SELECT COUNT(*) AS n FROM sessions').get()).n, 0);
    const order = await target.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    assert.equal(order.status, 'paid'); assert.equal(order.amount_cents, 990); assert.equal(order.points_tenths, 600);
    assert.equal(JSON.parse((await target.prepare('SELECT pricing_json FROM messages WHERE id=?').get(messageId)).pricing_json).textTenths, 5);
    for (const id of [legacy, verified]) await invariant(target, id);
    assert.deepEqual(await createBilling(target).account(legacy), { balanceTenths: 700, heldTenths: 30, availableTenths: 670 });
  } finally { await target.close(); }
  await assert.rejects(importSqlite(filename, config(), { apply: true }), /empty|existing|initialized|table/i);
  assert.deepEqual(await readFile(filename), before);
  const final = await openDatabase(config());
  try {
    assert.equal((await final.prepare('SELECT COUNT(*) AS n FROM users').get()).n, 2);
    assert.equal((await createBilling(final).account(legacy)).balanceTenths, 700);
  } finally { await final.close(); }
});
