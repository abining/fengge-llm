import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import assert from 'node:assert/strict';

let emailCounter = 0;
export const testConfig = overrides => loadConfig({ APP_MODE: 'test', DATABASE_PATH: ':memory:', SESSION_SECRET: 'testing-secret-at-least-32-characters-long', ...overrides });
export async function fixture(t, options = {}) {
  const service = (await createApp({ config: options.config || testConfig(), ...options }));
  const server = service.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await service.close(); await new Promise(resolve => server.close(resolve)); });
  const request = async (url, { method = 'GET', body, cookie, headers = {}, signal } = {}) => {
    const response = await fetch(base + url, { method, signal, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : await response.text();
    return { response, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const register = async () => {
    const email = `test-${++emailCounter}@example.com`, password = 'test-password-123';
    const otp = await request('/api/auth/otp', { method: 'POST', body: { email, purpose: 'register' } });
    assert.equal(otp.response.status, 200, JSON.stringify(otp.data));
    const result = await request('/api/auth/register', { method: 'POST', body: { email, password, code: otp.data.demoCode, challengeId: otp.data.challengeId } });
    assert.equal(result.response.status, 201, JSON.stringify(result.data));
    return { email, password, user: result.data.user, cookie: result.cookie, otp: otp.data };
  };
  return { ...service, server, base, request, register };
}
export const chatBody = (text = '你好', extra = {}) => ({ conversationId: randomUUID(), requestId: randomUUID(), text, ttsEnabled: false, ...extra });
export function parseEvents(raw) {
  return raw.split('\n\n').flatMap(block => {
    const event = block.split('\n').find(line => line.startsWith('event:'))?.slice(6).trim();
    const data = block.split('\n').find(line => line.startsWith('data:'))?.slice(5).trim();
    return event && data ? [{ event, data: JSON.parse(data) }] : [];
  });
}
export async function invariant(db, userId) {
  const account = (await db.prepare('SELECT * FROM accounts WHERE user_id=?').get(userId));
  const sums = (await db.prepare('SELECT COALESCE(SUM(delta_tenths),0) AS balance,COALESCE(SUM(hold_delta_tenths),0) AS held FROM ledger WHERE user_id=?').get(userId));
  assert.equal(account.balance_tenths, sums.balance);
  assert.equal(account.held_tenths, sums.held);
  assert.ok(account.balance_tenths >= account.held_tenths);
  assert.ok(account.held_tenths >= 0);
}
export async function waitFor(predicate, timeout = 3000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeout) throw new Error('Condition timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
