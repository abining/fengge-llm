import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db.js';
import { emailSchema, hashPassword } from '../server/auth.js';

async function auditAdmin(db, user, action, before, reason) {
  await db.prepare('INSERT INTO admin_audit (id,actor_id,target_id,action,reason,before_json,after_json,created_at) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(), user.id, user.id, action, reason, JSON.stringify(before), JSON.stringify({ email: user.email, role: 'admin', emailVerified: Boolean(user.email_verified_at) }), Date.now());
}

export async function promoteVerifiedAdmin(db, email) {
  const normalized = emailSchema.parse(email);
  return db.transaction(async () => {
    const user = await db.prepare('SELECT id,email,email_verified_at,role,status FROM users WHERE email=?' + (db.dialect === 'postgres' ? ' FOR UPDATE' : '')).get(normalized);
    if (!user || !user.email_verified_at || user.status !== 'active') throw new Error('Register and verify an active email account before granting administrator access.');
    await db.prepare("UPDATE users SET role='admin' WHERE id=?").run(user.id);
    await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    await auditAdmin(db, user, 'offline_admin_promote', { role: user.role }, 'Trusted operator promoted a verified account using the offline administrator command.');
    return { id: user.id, email: user.email };
  }).immediate();
}

export async function createInitialAdmin(db, email, password) {
  const normalized = emailSchema.parse(email);
  if (typeof password !== 'string' || password.length < 16 || password.length > 128) throw new Error('Initial administrator password must contain 16 to 128 characters.');
  const passwordHash = await hashPassword(password);
  return db.transaction(async () => {
    if (await db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get()) throw new Error('An administrator already exists; initial administrator creation is closed.');
    if (await db.prepare('SELECT id FROM users WHERE email=?').get(normalized)) throw new Error('Email already exists. Use --promote for an active verified account.');
    const user = { id: randomUUID(), email: normalized, email_verified_at: null };
    await db.prepare("INSERT INTO users (id,email,password_hash,email_verified_at,role,status,created_at) VALUES (?,?,?,NULL,'admin','active',?)").run(user.id, user.email, passwordHash, Date.now());
    await db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(user.id);
    await auditAdmin(db, user, 'offline_admin_create', null, 'Trusted operator created the initial administrator offline; mailbox ownership has not been verified.');
    return { id: user.id, email: user.email, emailVerified: false };
  }).immediate();
}

export async function readPasswordFile(filename) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid()) || info.size > 1024) throw new Error('Password file must be a regular file owned by the current user, with mode 0600 and at most 1024 bytes.');
    const password = (await handle.readFile('utf8')).replace(/\r?\n$/, '');
    if (/[\r\n\0]/.test(password)) throw new Error('Password file must contain one password line.');
    return password;
  } finally { await handle.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    const args = process.argv.slice(2);
    const create = args.length === 4 && args[0] === '--create' && args[2] === '--password-file';
    const promote = args.length === 2 && args[0] === '--promote';
    if (!create && !promote) throw new Error('Stop the application first. Usage: node --env-file-if-exists=.env scripts/admin-user.mjs --create EMAIL --password-file PATH | --promote VERIFIED_EMAIL');
    const email = emailSchema.parse(args[1]);
    const password = create ? await readPasswordFile(args[3]) : null;
    const config = loadConfig();
    // PostgreSQL openDatabase owns the same lifetime advisory lock as the server.
    // This command therefore fails while any service process is still running.
    db = await openDatabase(config);
    const user = create ? await createInitialAdmin(db, email, password) : await promoteVerifiedAdmin(db, email);
    console.log(create ? `Initial administrator created for ${user.email}. Email remains unverified. Remove the password file, restart the service, and sign in.` : `Administrator enabled for ${user.email}. Existing sessions revoked; sign in again.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { if (db) await db.close(); }
}
