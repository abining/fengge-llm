import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import net from 'node:net';
import Database from 'better-sqlite3';
import { fixture, testConfig, chatBody, waitFor } from './helpers.js';

const exec = promisify(execFile);
const project = path.resolve(new URL('..', import.meta.url).pathname);
test('online backup includes a consistent database and every referenced audio file', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fengge-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'live.sqlite'), audioPath = path.join(directory, 'audio');
  const bytes = Buffer.from('ID3-test-backup-audio');
  const f = await fixture(t, { config: { ...testConfig({ DATABASE_PATH: filename }), audioPath }, providers: { chat: async function* () { yield '备份验证'; }, tts: async () => ({ kind: 'file', contentType: 'audio/mpeg', bytes }) } });
  const user = await f.register();
  await f.request('/api/chat', { method: 'POST', cookie: user.cookie, body: chatBody('你好', { ttsEnabled: true }) });
  const result = await exec(process.execPath, ['scripts/backup.mjs'], { cwd: project, env: { ...process.env, DATABASE_PATH: filename, AUDIO_PATH: audioPath, BACKUP_PATH: path.join(directory, 'backups') } });
  const snapshot = result.stdout.trim();
  const manifest = JSON.parse(await readFile(path.join(snapshot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.complete, true); assert.equal(manifest.audioFiles, 1);
  const restored = new Database(path.join(snapshot, 'fengge.sqlite'), { readonly: true });
  try {
    assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal((await restored.prepare('SELECT balance_tenths FROM accounts').get()).balance_tenths, 70);
    const filename = (await restored.prepare("SELECT audio_path FROM messages WHERE audio_kind='file'").get()).audio_path;
    assert.deepEqual(await readFile(path.join(snapshot, 'audio', filename)), bytes);
    assert.equal((await stat(path.join(snapshot, 'fengge.sqlite'))).mode & 0o777, 0o600);
  } finally { (await restored.close()); }
});

test('a second process cannot open the same live database and graceful stop removes its lock', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fengge-lock-'));
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const filename = path.join(directory, 'live.sqlite');
  const env = { ...process.env, APP_MODE: 'demo', HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: filename, SESSION_SECRET: 'isolated-process-test-secret-32-characters', CHAT_PROVIDER: 'demo', TTS_PROVIDER: 'demo', SMS_PROVIDER: 'demo', PAYMENT_PROVIDER: 'demo' };
  const child = spawn(process.execPath, ['server/index.js'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', part => { output += part; }); child.stderr.on('data', part => { output += part; });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await closed; } await rm(directory, { recursive: true, force: true }); });
  await waitFor(() => output.includes('listening at'), 5000);
  await assert.rejects(exec(process.execPath, ['server/index.js'], { cwd: project, env }), error => { assert.match(error.stderr, /Another service process owns this database/); return true; });
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).ok, true);
  child.kill('SIGTERM'); const [code] = await closed; assert.equal(code, 0);
  await assert.rejects(readFile(filename + '.lock'), error => error.code === 'ENOENT');
});
