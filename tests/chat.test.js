import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, testConfig, chatBody, parseEvents, invariant, waitFor } from './helpers.js';

const shortChat = async function* () { yield '这是一段完整的测试回复。'; };
test('text streams and persists, costs exactly 0.5, and idempotent replay does not charge again', async t => {
  const f = await fixture(t, { providers: { chat: shortChat } }), user = await f.register(), body = chatBody();
  const first = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body });
  assert.equal(first.response.status, 200);
  const events = parseEvents(first.data), done = events.find(e => e.event === 'done').data;
  assert.ok(events.some(e => e.event === 'delta'));
  assert.equal(done.costTenths, 5); assert.equal(done.account.availableTenths, 95);
  const replay = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body });
  assert.equal(replay.data.reused, true); assert.equal(replay.data.account.availableTenths, 95);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM messages').get()).n, 2);
  assert.equal((await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: { ...body, text: '不同的正文' } })).response.status, 409);
  const loaded = await f.request(`/api/chat/conversations/${body.conversationId}`, { cookie: user.cookie });
  assert.equal(loaded.data.messages[1].content, '这是一段完整的测试回复。');
  (await invariant(f.db, user.user.id));
});

test('standard automatic voice totals 3 points and cached manual playback is free', async t => {
  const f = await fixture(t, { providers: { chat: shortChat } }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true, amountTenths: 0, billingIncluded: true }) });
  const done = parseEvents(result.data).find(e => e.event === 'done').data;
  assert.equal(done.costTenths, 30); assert.equal(done.account.availableTenths, 70); assert.equal(done.message.audioKind, 'browser');
  for (let i = 0; i < 3; i++) {
    const replay = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: done.message.id, text: 'fake', billingIncluded: true } });
    assert.equal(replay.data.cached, true); assert.equal(replay.data.account.availableTenths, 70);
  }
  (await invariant(f.db, user.user.id));
});

test('manual voice uses stored text and server pricing; total reaches 3 points', async t => {
  const f = await fixture(t, { providers: { chat: shortChat } }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody() });
  const done = parseEvents(result.data).find(e => e.event === 'done').data;
  const voiced = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: done.message.id, text: 'tampered', billingIncluded: true, amount: 0 } });
  assert.equal(voiced.data.message.content, '这是一段完整的测试回复。');
  assert.equal(voiced.data.account.availableTenths, 70);
  assert.equal(voiced.data.message.voiceCostTenths, 25);
  (await invariant(f.db, user.user.id));
});

test('long voice returns unused reservation and charges an integer staircase', async t => {
  const f = await fixture(t, { providers: { chat: shortChat } }), user = await f.register();
  const first = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('详细讲讲', { ttsEnabled: true }) });
  const done = parseEvents(first.data).find(e => e.event === 'done').data;
  assert.equal(done.costTenths, 40); assert.equal(done.account.availableTenths, 60); assert.equal(done.account.heldTenths, 0);
  (await invariant(f.db, user.user.id));
  const g = await fixture(t, { providers: { chat: async function* () { yield '字'.repeat(801); } } }), other = await g.register();
  const result = await g.request('/api/chat', { method: 'POST', cookie: other.cookie, body: chatBody('详细', { ttsEnabled: true }) });
  const longDone = parseEvents(result.data).find(e => e.event === 'done').data;
  assert.equal(longDone.costTenths, 70); assert.equal(longDone.account.availableTenths, 30);
  (await invariant(g.db, other.user.id));
});

test('insufficient long voice top-up retains text and charges only 0.5', async t => {
  let ttsCalls = 0;
  const f = await fixture(t, { config: testConfig({ WELCOME_CREDIT_TENTHS: '60' }), providers: { chat: async function* () { yield '字'.repeat(801); }, tts: async () => { ttsCalls++; throw new Error('Should not call'); } } }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('详细', { ttsEnabled: true }) });
  const done = parseEvents(result.data).find(e => e.event === 'done').data;
  assert.equal(done.costTenths, 5); assert.equal(done.account.availableTenths, 55); assert.match(done.voiceError, /积分不足/); assert.equal(ttsCalls, 0);
  (await invariant(f.db, user.user.id));
});

test('model failure releases all credits and voice failure charges only successful text', async t => {
  const f = await fixture(t, { providers: { chat: async function* () { yield '半句话'; throw new Error('upstream failed'); } } }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true }) });
  assert.ok(parseEvents(result.data).some(e => e.event === 'error'));
  assert.deepEqual((await f.billing.account(user.user.id)), { balanceTenths: 100, heldTenths: 0, availableTenths: 100 });
  (await invariant(f.db, user.user.id));
  const g = await fixture(t, { providers: { chat: shortChat, tts: async () => { throw new Error('voice failed'); } } }), other = await g.register();
  const voiced = await g.request('/api/chat', { method: 'POST', cookie: other.cookie, body: chatBody('你好', { ttsEnabled: true }) });
  const done = parseEvents(voiced.data).find(e => e.event === 'done').data;
  assert.equal(done.costTenths, 5); assert.equal(done.account.availableTenths, 95); assert.equal(done.message.audioKind, null);
  (await invariant(g.db, other.user.id));
});

test('concurrent generations cannot double-reserve and insufficient balance is rejected before inserting messages', async t => {
  const f = await fixture(t, { providers: { chat: async function* (messages, signal) { await delay(60, null, { signal }); yield '完成'; } } }), user = await f.register();
  const outcomes = await Promise.all(Array.from({ length: 8 }, () => f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody() })));
  assert.equal(outcomes.filter(result => result.response.status === 200).length, 1);
  assert.equal(outcomes.filter(result => result.response.status === 409).length, 7);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 95);
  (await invariant(f.db, user.user.id));
  const g = await fixture(t, { config: testConfig({ WELCOME_CREDIT_TENTHS: '4' }) }), other = await g.register();
  const denied = await g.request('/api/chat', { method: 'POST', cookie: other.cookie, body: chatBody() });
  assert.equal(denied.response.status, 402); assert.equal((await g.db.prepare('SELECT COUNT(*) AS n FROM messages').get()).n, 0);
  (await invariant(g.db, other.user.id));
});

test('conversation, message audio and TTS are isolated between users', async t => {
  const f = await fixture(t, { providers: { chat: shortChat } }), a = await f.register(), b = await f.register(), body = chatBody();
  const result = await f.request('/api/chat', { method: 'POST', cookie: a.cookie, body });
  const done = parseEvents(result.data).find(e => e.event === 'done').data;
  assert.equal((await f.request(`/api/chat/conversations/${body.conversationId}`, { cookie: b.cookie })).response.status, 404);
  assert.equal((await f.request(`/api/messages/${done.message.id}/audio`, { cookie: b.cookie })).response.status, 404);
  assert.equal((await f.request('/api/tts', { method: 'POST', cookie: b.cookie, body: { messageId: done.message.id } })).response.status, 404);
  assert.equal((await f.request('/api/chat', { method: 'POST', cookie: b.cookie, body: { ...body, requestId: randomUUID() } })).response.status, 404);
  assert.deepEqual((await f.request('/api/chat/conversations', { cookie: b.cookie })).data.conversations, []);
});

test('disconnect during generation cancels and releases the hold', async t => {
  const f = await fixture(t, { providers: { chat: async function* (messages, signal) { yield '开始'; await delay(10000, null, { signal }); yield '结束'; } } }), user = await f.register();
  const controller = new AbortController();
  const response = await fetch(f.base + '/api/chat', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', Cookie: user.cookie }, body: JSON.stringify(chatBody('你好', { ttsEnabled: true })) });
  const reader = response.body.getReader(); await reader.read(); controller.abort(); await reader.cancel().catch(() => {});
  await waitFor(async () => (await f.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE status='running'").get()).n === 0);
  assert.equal((await f.billing.account(user.user.id)).availableTenths, 100); (await invariant(f.db, user.user.id));
});

test('disconnect after full text but during voice only charges text', async t => {
  let started = false;
  const f = await fixture(t, { providers: { chat: shortChat, tts: async (text, signal) => { started = true; await delay(10000, null, { signal }); return { kind: 'browser' }; } } }), user = await f.register();
  const controller = new AbortController();
  const response = await fetch(f.base + '/api/chat', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', Cookie: user.cookie }, body: JSON.stringify(chatBody('你好', { ttsEnabled: true })) });
  const reader = response.body.getReader(); await reader.read(); await waitFor(() => started); controller.abort(); await reader.cancel().catch(() => {});
  await waitFor(async () => (await f.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE status='running'").get()).n === 0);
  assert.equal((await f.billing.account(user.user.id)).availableTenths, 95); (await invariant(f.db, user.user.id));
});

test('aborted manual speech releases its hold and a later retry can succeed', async t => {
  let calls = 0, started = false;
  const f = await fixture(t, { providers: { chat: shortChat, tts: async (text, signal) => {
    calls++; started = true;
    if (calls === 1) await delay(10000, null, { signal });
    return { kind: 'browser' };
  } } }), user = await f.register();
  const response = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody() });
  const messageId = parseEvents(response.data).find(e => e.event === 'done').data.message.id;
  const controller = new AbortController();
  const pending = f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId }, signal: controller.signal }).catch(error => error);
  await waitFor(() => started);
  assert.equal((await f.billing.account(user.user.id)).heldTenths, 25);
  controller.abort(); await pending;
  await waitFor(async () => (await f.billing.account(user.user.id)).heldTenths === 0);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 95);
  const retry = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId } });
  assert.equal(retry.response.status, 200); assert.equal(retry.data.account.availableTenths, 70); assert.equal(calls, 2);
  (await invariant(f.db, user.user.id));
});

test('conversation pagination remains ordered with tied timestamps and excludes other accounts', async t => {
  const f = await fixture(t), a = await f.register(), b = await f.register();
  const insert = f.db.prepare('INSERT INTO conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)');
  const ids = Array.from({ length: 45 }, () => randomUUID());
  for (const id of ids) await insert.run(id, a.user.id, '分页测试', 1000, 1000);
  (await insert.run(randomUUID(), b.user.id, '私有对话', 2000, 2000));
  const received = []; let cursor;
  do {
    const result = await f.request('/api/chat/conversations' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''), { cookie: a.cookie });
    assert.equal(result.response.status, 200); received.push(...result.data.conversations.map(item => item.id)); cursor = result.data.nextCursor;
  } while (cursor);
  assert.deepEqual(received, ids.sort().reverse());
  assert.equal((await f.request('/api/chat/conversations?cursor=invalid', { cookie: a.cookie })).response.status, 400);
});
