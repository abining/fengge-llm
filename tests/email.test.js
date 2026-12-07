import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, testConfig } from './helpers.js';
import { createEmailSender } from '../server/email.js';
import { createInitialAdmin, promoteVerifiedAdmin, readPasswordFile } from '../scripts/admin-user.mjs';
import { publicConfig } from '../server/config.js';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sendOtp = (f, email, purpose = 'register') => f.request('/api/auth/otp', { method: 'POST', body: { email, purpose } });
const signup = (f, email, otp) => f.request('/api/auth/register', { method: 'POST', body: { email, password: 'verified-password-123', challengeId: otp.challengeId, code: otp.demoCode } });

test('email normalization and OTP proof create one verified identity', async t => {
  const f = await fixture(t);
  const otp = await sendOtp(f, '  Alice@Example.com  ');
  assert.equal(otp.response.status, 200);
  const result = await signup(f, ' ALICE@example.COM ', otp.data);
  assert.equal(result.response.status, 201);
  assert.equal(result.data.user.email, 'alice@example.com');
  assert.equal(result.data.user.displayName, 'alice@example.com');
  assert.equal(result.data.user.role, 'user');
  assert.equal(result.data.user.emailVerified, true);
  assert.equal(result.data.user.phone, undefined);
  const stored = await f.db.prepare('SELECT email_verified_at,phone FROM users WHERE id=?').get(result.data.user.id);
  assert.ok(stored.email_verified_at);
  assert.equal(stored.phone, null);
  assert.equal((await signup(f, 'alice@example.com', otp.data)).response.status, 400);
});

test('concurrent OTP requests enforce one cooldown across normalized email forms', async t => {
  const f = await fixture(t, { config: testConfig({ APP_MODE: 'demo' }) });
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => sendOtp(f, index % 2 ? 'RACE@example.com' : 'race@example.com')));
  assert.equal(results.filter(result => result.response.status === 200).length, 1);
  assert.equal(results.filter(result => result.response.status === 429).length, 5);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM otp_challenges WHERE email=? AND consumed_at IS NULL').get('race@example.com')).n, 1);
});

test('concurrent signup cannot reuse OTP or duplicate welcome credit', async t => {
  const f = await fixture(t), email = 'signup-race@example.com';
  const otp = (await sendOtp(f, email)).data;
  const results = await Promise.all([signup(f, email, otp), signup(f, email, otp)]);
  assert.deepEqual(results.map(result => result.response.status).sort(), [201, 400]);
  const user = await f.db.prepare('SELECT id FROM users WHERE email=?').get(email);
  assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE user_id=? AND kind='welcome'").get(user.id)).n, 1);
});

test('failed delivery invalidates OTP and returns no code', async t => {
  const f = await fixture(t, { providers: { sendEmail: async () => { throw new Error('SMTP failure'); } } });
  const result = await sendOtp(f, 'delivery@example.com');
  assert.equal(result.response.status, 502);
  assert.equal(result.data.code, 'EMAIL_FAILED');
  assert.equal(result.data.demoCode, undefined);
  assert.ok((await f.db.prepare('SELECT consumed_at FROM otp_challenges WHERE email=?').get('delivery@example.com')).consumed_at);
});

test('unverified and disabled email users cannot log in or access existing sessions', async t => {
  const f = await fixture(t), user = await f.register();
  await f.db.prepare('UPDATE users SET email_verified_at=NULL WHERE id=?').run(user.user.id);
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
  const login = () => f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } });
  assert.equal((await login()).response.status, 401);
  await f.db.prepare("UPDATE users SET email_verified_at=?,status='disabled' WHERE id=?").run(Date.now(), user.user.id);
  assert.equal((await login()).response.status, 401);
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
});

test('administrator promotion requires an existing verified account, revokes sessions and writes audit', async t => {
  const f = await fixture(t), user = await f.register();
  await assert.rejects(promoteVerifiedAdmin(f.db, 'missing@example.com'), /verify/);
  await f.db.prepare('UPDATE users SET email_verified_at=NULL WHERE id=?').run(user.user.id);
  await assert.rejects(promoteVerifiedAdmin(f.db, user.email), /verify/);
  await f.db.prepare('UPDATE users SET email_verified_at=? WHERE id=?').run(Date.now(), user.user.id);
  await promoteVerifiedAdmin(f.db, user.email.toUpperCase());
  assert.equal((await f.db.prepare('SELECT role FROM users WHERE id=?').get(user.user.id)).role, 'admin');
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
  const audit = await f.db.prepare("SELECT * FROM admin_audit WHERE action='offline_admin_promote'").get();
  assert.equal(audit.actor_id, user.user.id);
  assert.equal(JSON.parse(audit.after_json).emailVerified, true);
});

test('offline first administrator is explicitly unverified, usable, audited and cannot be duplicated', async t => {
  const f = await fixture(t), email = 'owner@example.com', password = 'owner-secure-password-123';
  const owner = await createInitialAdmin(f.db, 'OWNER@example.com', password);
  assert.equal(owner.emailVerified, false);
  const stored = await f.db.prepare('SELECT * FROM users WHERE id=?').get(owner.id);
  assert.equal(stored.email_verified_at, null);
  assert.equal(stored.role, 'admin');
  assert.notEqual(stored.password_hash, password);
  assert.deepEqual(await f.billing.account(owner.id), { balanceTenths: 0, heldTenths: 0, availableTenths: 0 });
  const audit = await f.db.prepare("SELECT * FROM admin_audit WHERE action='offline_admin_create'").get();
  assert.equal(audit.actor_id, owner.id);
  assert.equal(JSON.parse(audit.after_json).emailVerified, false);
  assert.equal(JSON.stringify(audit).includes(password), false);
  await assert.rejects(createInitialAdmin(f.db, 'second@example.com', password), /already exists/);
  const login = await f.request('/api/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.user.emailVerified, false);
  assert.equal((await f.request('/api/admin/users', { cookie: login.cookie })).response.status, 200);
  await f.db.prepare("UPDATE users SET role='user' WHERE id=?").run(owner.id);
  assert.equal((await f.request('/api/admin/users', { cookie: login.cookie })).response.status, 401);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { email, password } })).response.status, 401);
});

test('email recovery proves the offline administrator mailbox and revokes prior sessions', async t => {
  const f = await fixture(t), email = 'recover-owner@example.com', password = 'owner-secure-password-123';
  await createInitialAdmin(f.db, email, password);
  const login = await f.request('/api/auth/login', { method: 'POST', body: { email, password } });
  const otp = (await sendOtp(f, email, 'reset')).data;
  const reset = await f.request('/api/auth/reset-password', { method: 'POST', body: { email, password: 'replacement-owner-password', challengeId: otp.challengeId, code: otp.demoCode } });
  assert.equal(reset.response.status, 200);
  assert.equal((await f.request('/api/credits', { cookie: login.cookie })).response.status, 401);
  const recovered = await f.request('/api/auth/login', { method: 'POST', body: { email, password: 'replacement-owner-password' } });
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.data.user.emailVerified, true);
});

test('bootstrap password file requires private ownership and refuses symbolic links', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fengge-admin-password-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'password');
  await writeFile(filename, 'private-initial-password\n', { mode: 0o600 });
  assert.equal(await readPasswordFile(filename), 'private-initial-password');
  await chmod(filename, 0o644);
  await assert.rejects(readPasswordFile(filename), /0600/);
  await chmod(filename, 0o600);
  const linked = path.join(directory, 'linked');
  await symlink(filename, linked);
  await assert.rejects(readPasswordFile(linked));
  await writeFile(filename, 'first\nsecond');
  await assert.rejects(readPasswordFile(filename), /one password line/);
});

test('SMTP sender uses configured identity and rejects failed delivery without network in tests', async () => {
  let delivered;
  const config = { emailProvider: 'smtp', production: true, smtpFrom: 'noreply@example.com' };
  const sender = createEmailSender(config, { transport: { sendMail: async message => { delivered = message; return { accepted: [message.to], rejected: [] }; } } });
  await sender({ email: 'person@example.com', code: '123456', purpose: 'reset' });
  assert.equal(delivered.from, config.smtpFrom);
  assert.equal(delivered.to, 'person@example.com');
  assert.match(delivered.text, /123456/);
  assert.match(delivered.subject, /重置密码/);
  const rejected = createEmailSender(config, { transport: { sendMail: async () => ({ accepted: [], rejected: ['person@example.com'] }) } });
  await assert.rejects(rejected({ email: 'person@example.com', code: '123456', purpose: 'register' }), /rejected/);
  assert.throws(() => createEmailSender({ emailProvider: 'demo', production: true }), /forbidden/);
});

test('production requires PostgreSQL and SMTP while payment can remain disabled', () => {
  const env = { APP_MODE: 'production', APP_ORIGIN: 'https://example.com', DATABASE_PROVIDER: 'postgres', PGUSER: 'app', PGPASSWORD: 'test-password', PGDATABASE: 'fengge', EMAIL_PROVIDER: 'smtp', SMTP_HOST: 'smtp.example.com', SMTP_USER: 'mailer', SMTP_PASSWORD: 'test-password', SMTP_FROM: 'noreply@example.com', CHAT_PROVIDER: 'openai-compatible', MODEL_BASE_URL: 'https://model.example.com/v1', MODEL_API_KEY: 'test', MODEL_NAME: 'test', TTS_PROVIDER: 'fish-audio', TTS_API_KEY: 'test', TTS_VOICE: 'test', PAYMENT_PROVIDER: 'disabled' };
  const config = testConfig(env);
  assert.equal(config.databaseProvider, 'postgres');
  assert.equal(config.smtpRequireTLS, true);
  assert.equal(publicConfig(config).providers.email, 'smtp');
  assert.equal(publicConfig(config).paymentsEnabled, false);
  assert.throws(() => testConfig({ ...env, DATABASE_PROVIDER: 'sqlite' }), /PostgreSQL|postgres/);
  assert.throws(() => testConfig({ ...env, EMAIL_PROVIDER: 'demo' }), /forbidden/);
  assert.throws(() => testConfig({ ...env, SMTP_PASSWORD: '' }), /SMTP/);
});
