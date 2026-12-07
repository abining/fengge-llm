import { openSync, closeSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const lockPath = `${config.databasePath}.lock`;
const lockToken = randomUUID();
let locked = false;
if (config.databaseProvider !== 'postgres' && config.databasePath !== ':memory:') {
  mkdirSync(path.dirname(config.databasePath), { recursive: true, mode: 0o700 });
  try {
    const old = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (!Number.isInteger(old.pid) || !old.token) throw new Error('Database lock is unreadable; inspect it before starting');
    try { process.kill(old.pid, 0); throw new Error('Another service process owns this database'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    unlinkSync(lockPath);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const descriptor = openSync(lockPath, 'wx', 0o600);
  writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token: lockToken }));
  closeSync(descriptor); locked = true;
}
const releaseLock = () => {
  if (!locked) return;
  try { if (JSON.parse(readFileSync(lockPath, 'utf8')).token === lockToken) unlinkSync(lockPath); } catch {}
  locked = false;
};
process.on('exit', releaseLock);
let service;
try { service = await createApp({ config }); } catch (error) { releaseLock(); throw error; }
const server = service.app.listen(config.port, config.host, () => {
  console.log(`Fengge Chat listening at http://${config.host}:${config.port} (${config.mode})`);
  if (service.recovered) console.log(`Recovered ${service.recovered} interrupted request(s).`);
});
server.on('error', async error => { console.error(error.code || error.message); await service.close(); releaseLock(); process.exit(1); });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const closed = new Promise(resolve => server.close(resolve));
  await service.chat.shutdown();
  server.closeIdleConnections();
  await closed;
  await service.close();
  releaseLock();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

service.db.onFatalLockLoss?.(() => { console.error('[database] connection/ownership lost; stopping service'); server.close(); service.chat.shutdown().finally(() => process.exit(1)); });
