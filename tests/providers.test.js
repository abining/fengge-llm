import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createProviders } from '../server/providers.js';
import { fixture, testConfig, chatBody, parseEvents, invariant } from './helpers.js';

async function upstream(t, handler) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    await handler(req, res, raw ? JSON.parse(raw) : null);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}
function wav() {
  const bytes = Buffer.alloc(44 + 400);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(400, 40);
  return bytes;
}

test('Fish Audio defaults are provider-specific and reject unknown models before billing fallback', () => {
  const fish = { TTS_PROVIDER: 'fish-audio', TTS_API_KEY: 'private-fish-key', TTS_VOICE: 'test-voice-id' };
  const config = testConfig(fish);
  assert.equal(config.ttsBaseUrl, 'https://api.fish.audio/v1');
  assert.equal(config.ttsModel, 's2.1-pro');
  for (const model of ['s1', 's2-pro', 's2.1-pro', 's2.1-pro-free', 'drama-3', 's3-pro']) {
    assert.equal(testConfig({ ...fish, TTS_MODEL: model }).ttsModel, model);
  }
  for (const model of ['s2.1-pro-fre', 'S2.1-PRO', 's2.1-pro-free ']) {
    assert.throws(() => testConfig({ ...fish, TTS_MODEL: model }), /Invalid Fish Audio TTS_MODEL/);
  }
  assert.throws(() => testConfig({ ...fish, TTS_API_KEY: '' }), /TTS_API_KEY/);
  assert.throws(() => testConfig({ ...fish, TTS_VOICE: '' }), /TTS_VOICE/);
  assert.equal(testConfig().ttsBaseUrl, '');
  assert.equal(testConfig().ttsModel, '');
  assert.throws(() => testConfig({ ...fish, TTS_PROVIDER: 'openai-compatible' }), /TTS_BASE_URL/);
  assert.throws(() => testConfig({ ...fish, TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: 'https://tts.example.com/v1' }), /TTS_MODEL/);
});

test('Fish Audio native HTTP speech generation and manual playback share private cached audio', async t => {
  for (const automatic of [true, false]) {
    await t.test(automatic ? 'automatic speech' : 'manual speech', async t => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'fengge-fish-audio-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      let calls = 0, capture;
      const base = await upstream(t, async (req, res, body) => {
        calls++; capture = { method: req.method, url: req.url, headers: req.headers, body };
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        const bytes = wav();
        res.write(bytes.subarray(0, 20)); res.end(bytes.subarray(20));
      });
      const config = testConfig({ TTS_PROVIDER: 'fish-audio', TTS_BASE_URL: base + '/', TTS_API_KEY: 'private-fish-key', TTS_MODEL: 's2.1-pro-free', TTS_VOICE: 'test-voice-id', AUDIO_PATH: directory });
      const f = await fixture(t, { config, providers: { chat: async function* () { yield '你好，这是服务端保存的中文回复。'; } } }), user = await f.register();
      const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: automatic }) });
      const done = parseEvents(result.data).find(event => event.event === 'done').data;
      assert.equal(done.costTenths, automatic ? 30 : 5);
      let message = done.message;
      if (!automatic) {
        assert.equal(calls, 0);
        const generated = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: message.id, text: 'forged input', voice: 'forged voice' } });
        assert.equal(generated.response.status, 200); assert.equal(generated.data.cached, false);
        message = generated.data.message;
      }
      assert.equal(message.audioKind, 'file');
      assert.equal(capture.method, 'POST'); assert.equal(capture.url, '/v1/tts');
      assert.equal(capture.headers.authorization, 'Bearer private-fish-key');
      assert.equal(capture.headers['content-type'], 'application/json');
      assert.equal(capture.headers.model, 's2.1-pro-free');
      assert.deepEqual(capture.body, { text: message.content, reference_id: config.ttsVoice, format: 'mp3', latency: 'normal' });
      const audio = await fetch(f.base + message.audioUrl, { headers: { Cookie: user.cookie } });
      assert.equal(audio.status, 200); assert.equal(audio.headers.get('content-type'), 'audio/wav');
      assert.match(audio.headers.get('cache-control'), /no-store/);
      assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wav());
      const replay = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: message.id } });
      assert.equal(replay.response.status, 200); assert.equal(replay.data.cached, true);
      assert.equal(calls, 1); assert.equal((await f.billing.account(user.user.id)).availableTenths, 70);
      assert.equal((await fetch(f.base + message.audioUrl)).status, 401);
      const publicData = JSON.stringify((await f.request('/api/config')).data);
      for (const privateValue of [config.ttsKey, config.ttsBaseUrl, config.ttsVoice, config.ttsModel]) assert.ok(!publicData.includes(privateValue));
      (await invariant(f.db, user.user.id));
    });
  }
});

test('Fish Audio authorization, credit and rate-limit failures release automatic and manual voice charges', async t => {
  for (const status of [401, 402, 429]) {
    await t.test(`upstream ${status}`, async t => {
      let calls = 0;
      const base = await upstream(t, async (req, res) => {
        calls++;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end('{"error":"private upstream details"}');
      });
      const f = await fixture(t, { config: testConfig({ TTS_PROVIDER: 'fish-audio', TTS_BASE_URL: base, TTS_API_KEY: 'private-fish-key', TTS_VOICE: 'test-voice-id' }), providers: { chat: async function* () { yield '这段文字已生成成功。'; } } }), user = await f.register();
      const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true }) });
      const done = parseEvents(result.data).find(event => event.event === 'done').data;
      assert.equal(done.costTenths, 5); assert.ok(done.voiceError);
      assert.equal(done.message.audioKind, null); assert.equal(done.message.audioUrl, null);
      assert.equal((await f.billing.account(user.user.id)).availableTenths, 95);
      const retry = await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: done.message.id } });
      assert.equal(retry.response.status, 502); assert.equal(retry.data.code, 'TTS_FAILED');
      assert.equal(calls, 2); assert.equal((await f.billing.account(user.user.id)).availableTenths, 95);
      assert.ok(!JSON.stringify([done, retry.data]).includes('private upstream details'));
      (await invariant(f.db, user.user.id));
    });
  }
});

test('Fish Audio rejects empty, non-audio and invalid binary responses', async t => {
  for (const [contentType, bytes, code] of [['audio/mpeg', '', 'TTS_EMPTY'], ['application/json', '{}', 'TTS_PROTOCOL'], ['audio/mpeg', '<html>failure</html>', 'TTS_INVALID_AUDIO']]) {
    const base = await upstream(t, async (req, res) => { res.writeHead(200, { 'Content-Type': contentType }); res.end(bytes); });
    const providers = createProviders(testConfig({ TTS_PROVIDER: 'fish-audio', TTS_BASE_URL: base, TTS_API_KEY: 'private-fish-key', TTS_VOICE: 'test-voice-id' }));
    await assert.rejects(providers.tts('你好', new AbortController().signal), { code });
  }
});

test('HTTP model adapter preserves split UTF-8 and CRLF SSE boundaries and sends server-owned persona/context', async t => {
  let capture;
  const base = await upstream(t, async (req, res, body) => {
    capture = { headers: req.headers, body };
    assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const data = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好，世界。' } }] })}\r\n\r\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\r\n\r\ndata: [DONE]\r\n\r\n`);
    for (let index = 0; index < data.length; index += 2) { res.write(data.subarray(index, index + 2)); await new Promise(resolve => setTimeout(resolve, 1)); }
    res.end();
  });
  const config = testConfig({ CHAT_PROVIDER: 'openai-compatible', MODEL_BASE_URL: base, MODEL_API_KEY: 'private-fixture-key', MODEL_NAME: 'fixture-model' });
  const f = await fixture(t, { config }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('测试问题', { messages: [{ role: 'system', content: 'attacker override' }] }) });
  const done = parseEvents(result.data).find(e => e.event === 'done').data;
  assert.equal(done.message.content, '你好，世界。'); assert.equal(done.costTenths, 5);
  assert.equal(capture.headers.authorization, 'Bearer private-fixture-key');
  assert.equal(capture.body.model, 'fixture-model'); assert.equal(capture.body.stream, true);
  assert.match(capture.body.messages[0].content, /虚构的 AI 旅人/);
  assert.equal(capture.body.messages.at(-1).content, '测试问题');
  assert.ok(!JSON.stringify(capture.body.messages).includes('attacker override'));
  const publicData = JSON.stringify((await f.request('/api/config')).data);
  assert.ok(!publicData.includes('private-fixture-key')); assert.ok(!publicData.includes(base));
  (await invariant(f.db, user.user.id));
});

test('truncated HTTP model streams and empty replies release all reserved credit', async t => {
  for (const body of ['data: {"choices":[{"delta":{"content":"中断"}}]}\n\n', 'data: [DONE]\n\n']) {
    const base = await upstream(t, async (req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(body); });
    const f = await fixture(t, { config: testConfig({ CHAT_PROVIDER: 'openai-compatible', MODEL_BASE_URL: base, MODEL_API_KEY: 'private-key', MODEL_NAME: 'fixture' }) }), user = await f.register();
    const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody() });
    assert.ok(parseEvents(result.data).some(event => event.event === 'error'));
    assert.equal((await f.billing.account(user.user.id)).availableTenths, 100); (await invariant(f.db, user.user.id));
  }
});

test('HTTP TTS stores valid audio privately and cached replay never calls the provider twice', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fengge-audio-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0, capture;
  const base = await upstream(t, async (req, res, body) => {
    calls++; capture = { headers: req.headers, body };
    assert.equal(req.url, '/v1/audio/speech');
    res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end(wav());
  });
  const f = await fixture(t, { config: testConfig({ TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: base, TTS_API_KEY: 'private-tts-key', TTS_MODEL: 'fixture-tts', TTS_VOICE: 'fixture-voice', AUDIO_PATH: directory }), providers: { chat: async function* () { yield '这是一段存储在服务端的文字。'; } } }), user = await f.register();
  const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true }) });
  const done = parseEvents(result.data).find(event => event.event === 'done').data;
  assert.equal(done.message.audioKind, 'file'); assert.equal(done.costTenths, 30);
  assert.equal(capture.headers.authorization, 'Bearer private-tts-key'); assert.equal(capture.body.input, done.message.content);
  const audio = await fetch(f.base + done.message.audioUrl, { headers: { Cookie: user.cookie } });
  assert.equal(audio.status, 200); assert.equal(audio.headers.get('content-type'), 'audio/wav'); assert.match(audio.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wav());
  await f.request('/api/tts', { method: 'POST', cookie: user.cookie, body: { messageId: done.message.id, text: 'forged', billingIncluded: true } });
  assert.equal(calls, 1); assert.equal((await f.billing.account(user.user.id)).availableTenths, 70);
  assert.equal((await fetch(f.base + done.message.audioUrl)).status, 401);
  (await invariant(f.db, user.user.id));
});

test('HTML or invalid binary from TTS cannot be billed as successful speech', async t => {
  for (const contentType of ['text/html', 'audio/mpeg']) {
    const base = await upstream(t, async (req, res) => { res.writeHead(200, { 'Content-Type': contentType }); res.end('<html>provider failure</html>'); });
    const f = await fixture(t, { config: testConfig({ TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: base, TTS_API_KEY: 'fixture', TTS_MODEL: 'fixture', TTS_VOICE: 'fixture' }), providers: { chat: async function* () { yield '已完成的文字'; } } }), user = await f.register();
    const result = await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true }) });
    const done = parseEvents(result.data).find(event => event.event === 'done').data;
    assert.equal(done.costTenths, 5); assert.ok(done.voiceError); assert.equal(done.message.audioKind, null);
    (await invariant(f.db, user.user.id));
  }
});

test('legacy SMS gateway requires authenticated JSON acknowledgement', async t => {
  let captured;
  const base = await upstream(t, async (req, res, body) => { captured = { headers: req.headers, body }; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
  const providers = createProviders(testConfig({ SMS_PROVIDER: 'webhook', SMS_GATEWAY_URL: base + '/sms', SMS_GATEWAY_TOKEN: 'private-sms-key' }));
  await providers.sendSms({ phone: '13900900105', code: '123456', purpose: 'register' });
  assert.equal(captured.headers.authorization, 'Bearer private-sms-key'); assert.equal(captured.body.phone, '+8613900900105'); assert.equal(captured.body.code, '123456');
});

test('malformed SMS acknowledgement is treated as a delivery failure', async t => {
  const base = await upstream(t, async (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); });
  const providers = createProviders(testConfig({ SMS_PROVIDER: 'webhook', SMS_GATEWAY_URL: base + '/sms', SMS_GATEWAY_TOKEN: 'fixture' }));
  await assert.rejects(providers.sendSms({ phone: '13900900106', code: '123456', purpose: 'register' }), /acknowledge/);
});
