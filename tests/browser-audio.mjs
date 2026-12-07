import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';

const directory = await mkdtemp(path.join(tmpdir(), 'fengge-browser-audio-'));
const rate = 16000, seconds = 2, dataLength = rate * seconds * 2;
const wav = Buffer.alloc(44 + dataLength);
wav.write('RIFF'); wav.writeUInt32LE(36 + dataLength, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(dataLength, 40);
for (let i = 0; i < rate * seconds; i++) wav.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 220 / rate) * 300), 44 + i * 2);
let requests = 0;
const upstream = http.createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  if (req.url !== '/audio/speech') { res.writeHead(404).end(); return; }
  requests++;
  const body = JSON.parse(Buffer.concat(chunks));
  assert.equal(body.voice, 'fixture-voice'); assert.equal(typeof body.input, 'string');
  res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end(wav);
});
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
const config = loadConfig({ APP_MODE: 'demo', DATABASE_PATH: ':memory:', AUDIO_PATH: directory, SESSION_SECRET: 'browser-audio-test-secret-32-characters', TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: `http://127.0.0.1:${upstream.address().port}`, TTS_API_KEY: 'fixture-key', TTS_MODEL: 'fixture-model', TTS_VOICE: 'fixture-voice' });
const service = (await createApp({ config }));
const server = service.app.listen(0, '127.0.0.1'); await once(server, 'listening');
config.port = server.address().port; config.origin = `http://127.0.0.1:${config.port}`;
const executable = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ headless: true, ...(existsSync(executable) ? { executablePath: executable } : {}) });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
const page = await context.newPage(); page.setDefaultTimeout(12000);
const pageErrors = []; page.on('pageerror', error => pageErrors.push(error.message));
const output = path.resolve('test-results/browser-audio'); await mkdir(output, { recursive: true });
let passed = false;
try {
  await page.goto(config.origin, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: '登录', exact: true }).tap();
  await page.getByRole('button', { name: '一键体验', exact: true }).tap();
  await page.getByRole('button', { name: '查看积分', exact: true }).waitFor();
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('你好，语音测试');
  await page.getByRole('button', { name: '发送消息', exact: true }).tap();
  await page.getByRole('button', { name: '开麦', exact: true }).waitFor();
  const audioRequest = page.waitForResponse(response => /\/api\/messages\/.+\/audio$/.test(response.url()));
  await page.getByRole('button', { name: '开麦', exact: true }).tap();
  const audioResponse = await audioRequest;
  assert.ok([200, 206].includes(audioResponse.status()));
  assert.match(audioResponse.headers()['content-type'], /audio\/wav/);
  assert.equal(audioResponse.headers()['cache-control'], 'private, no-store');
  const player = page.locator('.voice-player'); await player.waitFor();
  if (await player.getAttribute('aria-label') === '播放语音') await player.tap();
  await page.getByRole('button', { name: '暂停语音', exact: true }).waitFor();
  await page.getByRole('button', { name: '暂停语音', exact: true }).tap();
  await page.waitForFunction(() => document.querySelector('.voice-player').textContent.includes('0:02'));
  const before = await (await context.request.get(config.origin + '/api/credits')).json();
  assert.equal(before.account.availableTenths, 70); assert.equal(requests, 1);
  await player.tap();
  await page.getByRole('button', { name: '暂停语音', exact: true }).waitFor();
  await page.getByRole('button', { name: '暂停语音', exact: true }).tap();
  const after = await (await context.request.get(config.origin + '/api/credits')).json();
  assert.equal(after.account.availableTenths, 70); assert.equal(requests, 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(pageErrors, []);
  await page.screenshot({ path: path.join(output, 'touch-audio-playback.png'), fullPage: true });
  passed = true;
  console.log('PASS touch browser decodes real WAV from HTTP TTS adapter, pauses/replays and charges once');
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), passed, requests, pageErrors, fixture: 'locally generated 2-second WAV; no real TTS provider' }, null, 2));
  await browser.close(); await service.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
