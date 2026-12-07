import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDatabase } from '../server/db.js';
import { createBilling } from '../server/billing.js';
import { invariant } from './helpers.js';

async function seed(db, billing, balance = 100) {
  const userId = randomUUID();
  (await db.prepare('INSERT INTO users (id,phone,password_hash,created_at) VALUES (?,?,?,?)').run(userId, randomUUID(), 'not-used-for-auth', Date.now()));
  (await db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(userId));
  (await billing.credit(userId, balance, userId, 'welcome', 'test seed'));
  return userId;
}

test('many independent reservations cannot overdraw, and repeat settlement is harmless', async () => {
  const db = (await openDatabase(':memory:'));
  try {
    const billing = createBilling(db), userId = (await seed(db, billing, 100)), operations = [];
    for (let i = 0; i < 50; i++) {
      try { operations.push((await billing.reserve({ userId, kind: 'tts', key: randomUUID(), hash: 'test', amount: 30 })).operation); }
      catch (error) { assert.equal(error.status, 402); }
    }
    assert.equal(operations.length, 3); assert.equal((await billing.account(userId)).availableTenths, 10);
    (await invariant(db, userId));
    for (const operation of operations) { (await billing.settle(operation.id, 25, 'complete', {})); (await billing.settle(operation.id, 25, 'complete', {})); }
    assert.deepEqual((await billing.account(userId)), { balanceTenths: 25, heldTenths: 0, availableTenths: 25 });
    (await invariant(db, userId));
  } finally { (await db.close()); }
});

test('reopening a persisted database recovers full text, partial generation and voice holds exactly once', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fengge-recovery-'));
  const filename = path.join(directory, 'test.sqlite');
  let db = (await openDatabase(filename));
  const ids = [];
  try {
    let billing = createBilling(db);
    for (const state of ['full', 'partial', 'tts']) {
      const userId = (await seed(db, billing)), conversationId = randomUUID(), messageId = randomUUID(); ids.push(userId);
      (await db.prepare('INSERT INTO conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(conversationId, userId, state, Date.now(), Date.now()));
      (await db.prepare('INSERT INTO messages (id,conversation_id,user_id,role,content,status,text_complete,created_at) VALUES (?,?,?,?,?,?,?,?)').run(messageId, conversationId, userId, 'assistant', 'saved text', 'voice_pending', state === 'full' ? 1 : 0, Date.now()));
      (await billing.reserve({ userId, kind: state === 'tts' ? 'tts' : 'chat', key: randomUUID(), hash: 'saved', amount: 60, resourceId: messageId }));
    }
    (await db.close()); db = (await openDatabase(filename)); billing = createBilling(db);
    assert.equal((await billing.recover()), 3);
    assert.equal((await billing.account(ids[0])).availableTenths, 95);
    assert.equal((await billing.account(ids[1])).availableTenths, 100);
    assert.equal((await billing.account(ids[2])).availableTenths, 100);
    assert.equal((await billing.recover()), 0);
    for (const id of ids) (await invariant(db, id));
  } finally { (await db.close()); await rm(directory, { recursive: true, force: true }); }
});

test('exceptions roll back both reservation and account changes', async () => {
  const db = (await openDatabase(':memory:'));
  try {
    const billing = createBilling(db), userId = (await seed(db, billing));
    await assert.rejects(async () => (await db.transaction(async () => { (await billing.reserve({ userId, kind: 'tts', key: 'x', hash: 'x', amount: 40 })); throw new Error('forced rollback'); }).immediate()));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM operations').get()).n, 0);
    assert.equal((await billing.account(userId)).availableTenths, 100);
    (await invariant(db, userId));
  } finally { (await db.close()); }
});
