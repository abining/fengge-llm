import { randomUUID, createHash } from 'node:crypto';
import { fail } from './errors.js';
import { LEGACY_PRICING } from '../migrations/schema.js';

export const PACKAGES = Object.freeze([
  { key: 'starter', name: '9.9 元', amountCents: 990, pointsTenths: 600, badge: '60 积分', description: '先试试水，约 120 轮纯文字 / 20 轮语音对话', active: true },
  { key: 'plus', name: '29.9 元', amountCents: 2990, pointsTenths: 2200, badge: '220 积分', description: '日常最顺手，约 440 轮纯文字 / 73 轮语音对话', promoLabel: '常用', active: true },
  { key: 'pro', name: '59.9 元', amountCents: 5990, pointsTenths: 5200, badge: '520 积分', description: '约 1040 轮纯文字 / 173 轮语音对话', promoLabel: '推荐', active: true },
]);
const LONG_WORDS = ['详细', '展开', '长文', '完整', '深入', '系统地', '逐步', '全流程', '多说一点', '讲清楚'];
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const classifyTier = text => text.trim().length >= 180 || LONG_WORDS.some(word => text.includes(word)) ? 'long' : 'standard';
export const estimateCost = (text, voice, pricing = LEGACY_PRICING) => !voice ? pricing.textTenths : classifyTier(text) === 'long' ? pricing.longEstimateTenths : pricing.standardTenths;
export function voiceTotal(message, pricing = LEGACY_PRICING) {
  const length = [...message.content].length;
  if (message.voice_tier !== 'long' && length <= pricing.includedChars) return pricing.standardTenths;
  return pricing.longBaseTenths + Math.max(0, Math.ceil((length - pricing.includedChars) / pricing.extraChars)) * pricing.extraTenths;
}

export function validatePricing(value) {
  const fields = ['textTenths', 'standardTenths', 'longBaseTenths', 'longEstimateTenths', 'includedChars', 'extraChars', 'extraTenths'];
  for (const field of fields) if (!Number.isSafeInteger(value?.[field]) || value[field] < 1 || value[field] > 1000000) fail(400, 'INVALID_PRICING', '费率必须是范围内的正整数。');
  if (value.standardTenths < value.textTenths || value.longBaseTenths < value.textTenths || value.longEstimateTenths < value.longBaseTenths) fail(400, 'INVALID_PRICING', '语音总费用不能低于文字费用，长语音预留不能低于基础费用。');
  return Object.fromEntries(fields.map(field => [field, value[field]]));
}
export function validatePackages(packages) {
  if (!Array.isArray(packages) || packages.length < 1 || packages.length > 30) fail(400, 'INVALID_PACKAGES', '请提供 1 至 30 个套餐。');
  const seen = new Set();
  return packages.map(pkg => {
    if (!/^[a-z0-9][a-z0-9_-]{0,49}$/.test(pkg?.key || '') || seen.has(pkg.key)) fail(400, 'INVALID_PACKAGE_KEY', '套餐编号必须唯一且仅包含英文小写字母、数字、短横线或下划线。');
    seen.add(pkg.key);
    for (const field of ['amountCents', 'pointsTenths']) if (!Number.isSafeInteger(pkg[field]) || pkg[field] < 1 || pkg[field] > 100000000) fail(400, 'INVALID_PACKAGE_AMOUNT', '套餐金额和积分必须是范围内的正整数。');
    if (typeof pkg.name !== 'string' || !pkg.name.trim() || pkg.name.length > 100) fail(400, 'INVALID_PACKAGE_NAME', '套餐名称不能为空且不能超过 100 字。');
    if (pkg.active != null && typeof pkg.active !== 'boolean') fail(400, 'INVALID_PACKAGE_ACTIVE', '套餐启用状态必须是布尔值。');
    const result = { key: pkg.key, name: pkg.name.trim(), amountCents: pkg.amountCents, pointsTenths: pkg.pointsTenths, active: pkg.active !== false };
    for (const field of ['badge', 'description', 'promoLabel']) { if (pkg[field] != null && (typeof pkg[field] !== 'string' || pkg[field].length > 500)) fail(400, 'INVALID_PACKAGE_TEXT', '套餐说明过长或格式错误。'); result[field] = pkg[field] || ''; }
    return result;
  });
}

export function createBilling(db) {
  const account = async userId => {
    const row = await db.prepare('SELECT * FROM accounts WHERE user_id=?').get(userId);
    if (!row) fail(404, 'ACCOUNT_NOT_FOUND', '积分账户不存在。');
    return { balanceTenths: row.balance_tenths, heldTenths: row.held_tenths, availableTenths: row.balance_tenths - row.held_tenths };
  };
  const lock = async userId => { if (!await db.lockAccount(userId)) fail(404, 'ACCOUNT_NOT_FOUND', '积分账户不存在。'); };
  const ledger = async (userId, kind, delta, holdDelta, referenceId, note) => {
    const a = await account(userId);
    await db.prepare('INSERT INTO ledger (id,user_id,kind,delta_tenths,hold_delta_tenths,balance_after,held_after,reference_id,note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), userId, kind, delta, holdDelta, a.balanceTenths, a.heldTenths, referenceId, note, Date.now());
  };
  const getPricing = async () => {
    const row = await db.prepare('SELECT pricing_json FROM pricing_versions ORDER BY version DESC LIMIT 1').get();
    if (!row) throw new Error('Pricing catalog is missing');
    const pricing = JSON.parse(row.pricing_json); validatePricing(pricing); return pricing;
  };
  const listPackages = async (options = {}) => {
    const row = await db.prepare('SELECT version,packages_json FROM package_versions ORDER BY version DESC LIMIT 1').get();
    const packages = row ? JSON.parse(row.packages_json) : PACKAGES.map(pkg => ({ ...pkg }));
    return (options.includeInactive ? packages : packages.filter(pkg => pkg.active !== false)).map(pkg => ({ ...pkg, version: row?.version || 1 }));
  };
  const updatePricing = db.transaction(async value => {
    const before = await getPricing(), version = before.version + 1;
    const pricing = { ...validatePricing(value), version };
    await db.prepare('INSERT INTO pricing_versions (version,pricing_json,created_at) VALUES (?,?,?)').run(version, JSON.stringify(pricing), Date.now());
    return pricing;
  });
  const updatePackages = db.transaction(async value => {
    const packages = validatePackages(value);
    const current = await db.prepare('SELECT version FROM package_versions ORDER BY version DESC LIMIT 1').get();
    const version = (current?.version || 1) + 1;
    await db.prepare('INSERT INTO package_versions (version,packages_json,created_at) VALUES (?,?,?)').run(version, JSON.stringify(packages), Date.now());
    return packages.map(pkg => ({ ...pkg, version }));
  });
  const credit = db.transaction(async (userId, amount, referenceId, kind = 'recharge', note = '充值到账') => {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Credit must be a positive integer');
    await lock(userId);
    const current = await account(userId);
    if (!Number.isSafeInteger(current.balanceTenths + amount)) fail(400, 'BALANCE_LIMIT', '积分余额超过允许范围。');
    await db.prepare('UPDATE accounts SET balance_tenths=balance_tenths+? WHERE user_id=?').run(amount, userId);
    await ledger(userId, kind, amount, 0, referenceId, note);
    return account(userId);
  });
  const reserve = db.transaction(async ({ userId, kind, key, hash, amount, resourceId, pricing }) => {
    await lock(userId);
    const existing = await db.prepare('SELECT * FROM operations WHERE user_id=? AND kind=? AND request_key=?').get(userId, kind, key);
    if (existing) { if (existing.request_hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', '相同请求编号不能用于不同内容。'); return { operation: existing, reused: true }; }
    if (kind === 'chat' && await db.prepare("SELECT id FROM operations WHERE user_id=? AND kind='chat' AND status='running'").get(userId)) fail(409, 'GENERATION_ACTIVE', '上一条回复还在生成，请稍候。');
    if (kind === 'tts' && await db.prepare("SELECT id FROM operations WHERE user_id=? AND kind='tts' AND resource_id=? AND status='running'").get(userId, resourceId)) fail(409, 'VOICE_ACTIVE', '这段语音正在生成，请稍候。');
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid hold amount');
    const a = await account(userId);
    if (a.availableTenths < amount) fail(402, 'INSUFFICIENT_CREDITS', '积分不足，请充值后继续。', { requiredTenths: amount, availableTenths: a.availableTenths });
    const snapshot = pricing || await getPricing(); validatePricing(snapshot);
    const id = randomUUID(), now = Date.now();
    await db.prepare('UPDATE accounts SET held_tenths=held_tenths+? WHERE user_id=?').run(amount, userId);
    await db.prepare('INSERT INTO operations (id,user_id,kind,request_key,request_hash,resource_id,status,hold_tenths,pricing_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, userId, kind, key, hash, resourceId || null, 'running', amount, JSON.stringify(snapshot), now, now);
    await ledger(userId, 'hold', 0, amount, id, kind === 'chat' ? '对话预留积分' : '语音预留积分');
    return { operation: await db.prepare('SELECT * FROM operations WHERE id=?').get(id), reused: false };
  });
  const resizeHold = db.transaction(async (operationId, target) => {
    let op = await db.prepare('SELECT * FROM operations WHERE id=?').get(operationId);
    if (!op) fail(409, 'OPERATION_CLOSED', '该请求已结束。');
    await lock(op.user_id); op = await db.prepare('SELECT * FROM operations WHERE id=?').get(operationId);
    if (op.status !== 'running') fail(409, 'OPERATION_CLOSED', '该请求已结束。');
    if (!Number.isSafeInteger(target) || target < 0) throw new Error('Invalid hold target');
    const difference = target - op.hold_tenths;
    if (difference > (await account(op.user_id)).availableTenths) fail(402, 'INSUFFICIENT_VOICE_CREDITS', '文字已生成，剩余积分不足以生成这段语音。');
    await db.prepare('UPDATE accounts SET held_tenths=held_tenths+? WHERE user_id=?').run(difference, op.user_id);
    await db.prepare('UPDATE operations SET hold_tenths=?,updated_at=? WHERE id=?').run(target, Date.now(), operationId);
    if (difference) await ledger(op.user_id, 'hold_adjustment', 0, difference, op.id, '按实际语音长度调整预留');
  });
  const settle = db.transaction(async (operationId, cost, status, result, error = null) => {
    let op = await db.prepare('SELECT * FROM operations WHERE id=?').get(operationId);
    if (!op) return op;
    await lock(op.user_id); op = await db.prepare('SELECT * FROM operations WHERE id=?').get(operationId);
    if (op.status !== 'running') return op;
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > op.hold_tenths) throw new Error('Settlement exceeds reserved amount');
    await db.prepare('UPDATE accounts SET balance_tenths=balance_tenths-?,held_tenths=held_tenths-? WHERE user_id=?').run(cost, op.hold_tenths, op.user_id);
    await db.prepare('UPDATE operations SET status=?,cost_tenths=?,hold_tenths=0,result_json=?,error=?,updated_at=? WHERE id=?').run(status, cost, result ? JSON.stringify(result) : null, error, Date.now(), op.id);
    await ledger(op.user_id, cost ? 'spend' : 'release', -cost, -op.hold_tenths, op.id, cost ? (op.kind === 'chat' ? '对话结算' : '手动语音结算') : '请求未完成，释放预留');
    return db.prepare('SELECT * FROM operations WHERE id=?').get(op.id);
  });
  const recover = async () => {
    const rows = await db.prepare("SELECT * FROM operations WHERE status='running' ORDER BY user_id,id").all();
    for (const row of rows) await db.transaction(async () => {
      await lock(row.user_id);
      const op = await db.prepare('SELECT * FROM operations WHERE id=?').get(row.id);
      if (op.status !== 'running') return;
      const message = op.resource_id ? await db.prepare('SELECT * FROM messages WHERE id=?').get(op.resource_id) : null;
      const textReady = op.kind === 'chat' && message?.text_complete === 1;
      const pricing = JSON.parse(op.pricing_json); validatePricing(pricing);
      const cost = textReady ? pricing.textTenths : 0;
      if (textReady) await db.prepare("UPDATE messages SET status='complete',text_cost_tenths=? WHERE id=?").run(cost, message.id);
      else if (op.kind === 'chat' && message) await db.prepare("UPDATE messages SET status='interrupted' WHERE id=?").run(message.id);
      await settle(op.id, cost, textReady ? 'complete' : 'failed', textReady ? { messageId: message.id, recovered: true, voiceError: '服务重启，语音尚未生成。', costTenths: cost } : null, '服务重启，已恢复积分。');
    }).immediate();
    return rows.length;
  };
  const adjust = db.transaction(async ({ actorId, userId, deltaTenths, reason, requestId }) => {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.trim().length > 500) fail(400, 'REASON_REQUIRED', '请填写 3 至 500 字的操作原因。');
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,191}$/.test(requestId)) fail(400, 'INVALID_REQUEST_ID', '请提供有效的唯一请求编号。');
    await lock(userId);
    const hash = fingerprint({ userId, deltaTenths, reason });
    const prior = await db.prepare('SELECT * FROM admin_adjustments WHERE actor_id=? AND request_key=?').get(actorId, requestId);
    if (prior) { if (prior.request_hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', '相同请求编号不能用于不同调整。'); return { account: await account(userId), reused: true }; }
    if (!Number.isSafeInteger(deltaTenths) || deltaTenths === 0 || Math.abs(deltaTenths) > 100000000) fail(400, 'INVALID_ADJUSTMENT', '调整积分必须是范围内的非零整数。');
    const before = await account(userId);
    if (deltaTenths < 0 && before.availableTenths < -deltaTenths) fail(409, 'HELD_BALANCE', '可用积分不足，不能扣除预留中的积分。');
    if (!Number.isSafeInteger(before.balanceTenths + deltaTenths)) fail(400, 'BALANCE_LIMIT', '积分余额超过允许范围。');
    const id = randomUUID();
    await db.prepare('UPDATE accounts SET balance_tenths=balance_tenths+? WHERE user_id=?').run(deltaTenths, userId);
    await ledger(userId, 'admin_adjustment', deltaTenths, 0, id, reason);
    await db.prepare('INSERT INTO admin_adjustments (id,actor_id,user_id,request_key,request_hash,delta_tenths,reason,created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, actorId, userId, requestId, hash, deltaTenths, reason, Date.now());
    const after = await account(userId);
    await db.prepare('INSERT INTO admin_audit (id,actor_id,target_id,action,reason,request_key,before_json,after_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(randomUUID(), actorId, userId, 'credits.adjust', reason, requestId, JSON.stringify(before), JSON.stringify(after), Date.now());
    return { account: after, reused: false };
  });
  return { account, credit, reserve, resizeHold, settle, recover, getPricing, listPackages, updatePricing, updatePackages, adjust };
}
