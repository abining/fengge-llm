import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, testConfig, waitFor } from './helpers.js';
import { hashPassword } from '../server/auth.js';
import { openDatabase } from '../server/db.js';
import { createHash } from 'node:crypto';

test('registration creates a hashed password, HttpOnly session, and welcome ledger', async t => {
  const f = await fixture(t), user = await f.register();
  const stored = (await f.db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.user.id));
  assert.notEqual(stored.password_hash, user.password);
  assert.match(stored.password_hash, /^[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.equal((await f.request('/api/auth/session', { cookie: user.cookie })).data.user.id, user.user.id);
  assert.deepEqual((await f.billing.account(user.user.id)), { balanceTenths: 100, heldTenths: 0, availableTenths: 100 });
  const login = await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } });
  assert.match(login.response.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.response.headers.get('set-cookie'), /SameSite=Lax/);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'wrong-password' } })).response.status, 401);
  await f.request('/api/auth/logout', { method: 'POST', cookie: user.cookie, body: {} });
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
});

test('OTP failures persist their attempt counter and lock after five attempts', async t => {
  const f = await fixture(t), email = 'attempts@example.com';
  const otp = (await f.request('/api/auth/otp', { method: 'POST', body: { email, purpose: 'register' } })).data;
  for (let i = 0; i < 5; i++) {
    const result = await f.request('/api/auth/register', { method: 'POST', body: { email, password: 'password-123', challengeId: otp.challengeId, code: '000000' } });
    assert.equal(result.response.status, 400);
  }
  assert.equal((await f.db.prepare('SELECT attempts FROM otp_challenges WHERE id=?').get(otp.challengeId)).attempts, 5);
  const locked = await f.request('/api/auth/register', { method: 'POST', body: { email, password: 'password-123', challengeId: otp.challengeId, code: otp.demoCode } });
  assert.equal(locked.response.status, 400);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).n, 0);
});

test('OTP purpose, email and expiry are enforced; consumed OTP cannot reset a password', async t => {
  const f = await fixture(t), user = await f.register();
  const input = { email: user.email, password: 'new-password-123', code: user.otp.demoCode, challengeId: user.otp.challengeId };
  assert.equal((await f.request('/api/auth/reset-password', { method: 'POST', body: input })).response.status, 400);
  const otp = (await f.request('/api/auth/otp', { method: 'POST', body: { email: user.email, purpose: 'reset' } })).data;
  assert.equal((await f.request('/api/auth/reset-password', { method: 'POST', body: { ...input, email: 'other@example.com', code: otp.demoCode, challengeId: otp.challengeId } })).response.status, 400);
  (await f.db.prepare('UPDATE otp_challenges SET expires_at=0 WHERE id=?').run(otp.challengeId));
  assert.equal((await f.request('/api/auth/reset-password', { method: 'POST', body: { ...input, code: otp.demoCode, challengeId: otp.challengeId } })).response.status, 400);
});

test('password reset revokes all prior sessions and allows only the new password', async t => {
  const f = await fixture(t), user = await f.register();
  const otp = (await f.request('/api/auth/otp', { method: 'POST', body: { email: user.email, purpose: 'reset' } })).data;
  const reset = await f.request('/api/auth/reset-password', { method: 'POST', body: { email: user.email, password: 'replacement-123', code: otp.demoCode, challengeId: otp.challengeId } });
  assert.equal(reset.response.status, 200);
  assert.equal((await f.request('/api/credits', { cookie: user.cookie })).response.status, 401);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } })).response.status, 401);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'replacement-123' } })).response.status, 200);
});

test('invalid origins, cross-site submissions and non-JSON mutations are rejected', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/auth/logout', { method: 'POST', body: {}, headers: { Origin: 'https://attacker.example' } })).response.status, 403);
  assert.equal((await f.request('/api/auth/logout', { method: 'POST', body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } })).response.status, 403);
  assert.equal((await fetch(f.base + '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await f.request('/api/credits')).response.status, 401);
});

test('production fails closed for demo integrations and missing secrets', () => {
  assert.throws(() => testConfig({ APP_MODE: 'production' }));
  assert.throws(() => testConfig({ APP_MODE: 'production', APP_ORIGIN: 'https://chat.example.com', CHAT_PROVIDER: 'demo', TTS_PROVIDER: 'demo', SMS_PROVIDER: 'demo', PAYMENT_PROVIDER: 'demo' }), /forbidden/);
  assert.throws(() => testConfig({ APP_MODE: 'demo', HOST: '0.0.0.0' }), /loopback/);
});

test('OTP resend cooldown is enforced in demo mode', async t => {
  const f = await fixture(t, { config: testConfig({ APP_MODE: 'demo' }) });
  const body = { email: 'cooldown@example.com', purpose: 'register' };
  assert.equal((await f.request('/api/auth/otp', { method: 'POST', body })).response.status, 200);
  const limited = await f.request('/api/auth/otp', { method: 'POST', body });
  assert.equal(limited.response.status, 429);
  assert.ok(Number(limited.response.headers.get('retry-after')) > 0);
});

test('expired sessions lose all protected access and a new login restores it', async t => {
  const f = await fixture(t), user = await f.register();
  (await f.db.prepare('UPDATE sessions SET expires_at=0 WHERE user_id=?').run(user.user.id));
  for (const path of ['/api/credits', '/api/credits/ledger', '/api/orders', '/api/chat/conversations']) assert.equal((await f.request(path, { cookie: user.cookie })).response.status, 401);
  assert.equal((await f.request('/api/auth/session', { cookie: user.cookie })).data.user, null);
  const login = await f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } });
  assert.equal((await f.request('/api/credits', { cookie: login.cookie })).response.status, 200);
});

test('catalog currency and trusted proxy settings fail closed on unsupported values', () => {
  assert.throws(() => testConfig({ PAYMENT_CURRENCY: 'usd' }), /CNY/);
  assert.throws(() => testConfig({ TRUST_PROXY: 'true' }), /TRUST_PROXY/);
  assert.equal(testConfig({ TRUST_PROXY: 'loopback' }).trustProxy, 'loopback');
  assert.throws(() => testConfig({ APP_MODE: 'demo', PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_live_example', STRIPE_WEBHOOK_SECRET: 'whsec_example' }), /test keys/);
});

test('production exposes no demo authentication or payment endpoint and keeps OTPs private', async t => {
  let delivered;
  const config = testConfig({ APP_MODE: 'production', APP_ORIGIN: 'https://chat.example.com', CHAT_PROVIDER: 'openai-compatible', MODEL_BASE_URL: 'https://model.example.com/v1', MODEL_API_KEY: 'test-key', MODEL_NAME: 'configured-model', TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: 'https://voice.example.com/v1', TTS_API_KEY: 'test-tts-key', TTS_MODEL: 'configured-tts', TTS_VOICE: 'configured-voice', DATABASE_PROVIDER: 'postgres', PGUSER: 'test', PGPASSWORD: 'test', PGDATABASE: 'fengge_test', EMAIL_PROVIDER: 'smtp', SMTP_HOST: 'smtp.example.com', SMTP_USER: 'test@example.com', SMTP_PASSWORD: 'smtp-test-token', SMTP_FROM: 'test@example.com', PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' });
  const db = await openDatabase(':memory:');
  t.after(() => db.close());
  const f = await fixture(t, { config, db, sendEmail: async message => { delivered = message; } });
  const email = 'production@example.com', password = 'production-test-password';
  const otp = await f.request('/api/auth/otp', { method: 'POST', body: { email, purpose: 'register' } });
  assert.equal(otp.response.status, 200); assert.equal(otp.data.demoCode, undefined);
  const result = await f.request('/api/auth/register', { method: 'POST', body: { email, password, code: delivered.code, challengeId: otp.data.challengeId } });
  assert.equal(result.response.status, 201);
  assert.match(result.response.headers.get('set-cookie'), /^__Host-fengge_session=/); assert.match(result.response.headers.get('set-cookie'), /Secure/);
  assert.equal((await f.request('/api/auth/demo', { method: 'POST', body: {} })).response.status, 404);
  assert.equal((await f.request('/api/orders/test/demo-pay', { method: 'POST', body: {}, cookie: result.cookie })).response.status, 404);
  assert.equal((await f.request('/api/credits', { cookie: result.cookie })).response.status, 200);
});

test('an in-flight old-password login cannot recreate a session after a password reset commits', async t => {
  const f = await fixture(t), user = await f.register();
  const replacement = await hashPassword('replacement-password-123');
  const key = createHash('sha256').update(`login-email:${user.email}`).digest('hex');
  const pending = f.request('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } });
  await waitFor(async () => !!(await f.db.prepare('SELECT "key" FROM rate_limits WHERE "key"=?').get(key)));
  (await f.db.transaction(async () => {
    (await f.db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(replacement, user.user.id));
    (await f.db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.user.id));
  }).immediate());
  assert.equal((await pending).response.status, 401);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(user.user.id)).n, 0);
});
