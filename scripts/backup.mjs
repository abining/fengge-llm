if (process.env.DATABASE_PROVIDER === 'postgres' || process.env.APP_MODE === 'production') throw new Error('PostgreSQL production backup uses deploy/backup.sh on the server; this command is SQLite-only.');
import path from 'node:path';
import { mkdir, chmod, copyFile, writeFile } from 'node:fs/promises';
import Database from 'better-sqlite3';
const filename = path.resolve(process.env.DATABASE_PATH || './data/fengge.sqlite');
const directory = path.resolve(process.env.BACKUP_PATH || './data/backups');
await mkdir(directory, { recursive: true, mode: 0o700 });
const db = new Database(filename, { readonly: true, fileMustExist: true });
const snapshot = path.join(directory, `fengge-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const destination = path.join(snapshot, 'fengge.sqlite');
await mkdir(snapshot, { mode: 0o700 });
try {
  await db.backup(destination); await chmod(destination, 0o600);
  const copy = new Database(destination, { readonly: true });
  let files;
  try { files = copy.prepare("SELECT DISTINCT audio_path FROM messages WHERE audio_kind='file' AND audio_path IS NOT NULL").all(); }
  finally { copy.close(); }
  await mkdir(path.join(snapshot, 'audio'), { mode: 0o700 });
  for (const { audio_path: filename } of files) {
    if (path.basename(filename) !== filename) throw new Error('Invalid stored audio path');
    const target = path.join(snapshot, 'audio', filename);
    await copyFile(path.resolve(process.env.AUDIO_PATH || './data/audio', filename), target);
    await chmod(target, 0o600);
  }
  await writeFile(path.join(snapshot, 'manifest.json'), JSON.stringify({ createdAt: new Date().toISOString(), schemaVersion: 1, audioFiles: files.length, complete: true }, null, 2), { mode: 0o600 });
  console.log(snapshot);
} finally { db.close(); }
