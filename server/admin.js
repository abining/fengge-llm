import { randomUUID } from 'node:crypto';
import { fail } from './errors.js';

function reasonFrom(value) {
  if (typeof value !== 'string' || value.trim().length < 3 || value.trim().length > 500) fail(400, 'REASON_REQUIRED', '请填写 3 至 500 字的操作原因。');
  return value.trim();
}
function pagination(query) {
  const page = query.page === undefined ? 1 : Number(query.page), limit = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400, 'INVALID_PAGINATION', '分页参数无效，每页最多 100 条。');
  return { page, limit, offset: (page - 1) * limit };
}
export function createAdmin({ db, billing, auth }) {
  const audit = (actorId, targetId, action, reason, before, after) => db.prepare('INSERT INTO admin_audit (id,actor_id,target_id,action,reason,before_json,after_json,created_at) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(), actorId, targetId, action, reason, JSON.stringify(before), JSON.stringify(after), Date.now());
  const actor = async req => {
    const user = await db.prepare('SELECT role,status FROM users WHERE id=?').get(req.user.id);
    if (user?.role !== 'admin' || user.status !== 'active') fail(403, 'ADMIN_REQUIRED', '需要管理员权限。');
  };
  const mount = app => {
    app.use('/api/admin', auth.requireAdmin);
    app.get('/api/admin/summary', async (req, res) => {
      const result = await db.transaction(async () => {
        const users = await db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status='active' THEN 1 ELSE 0 END),0) AS active, COALESCE(SUM(CASE WHEN status='disabled' THEN 1 ELSE 0 END),0) AS disabled FROM users").get();
        const orders = await db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END),0) AS paid, COALESCE(SUM(CASE WHEN status IN ('pending','creating') THEN 1 ELSE 0 END),0) AS pending, COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) AS paid_amount_cents FROM orders").get();
        const totals = await db.prepare('SELECT COALESCE(SUM(balance_tenths),0) AS balance_tenths, COALESCE(SUM(held_tenths),0) AS held_tenths FROM accounts').get();
        return { users, orders: { total: orders.total, paid: orders.paid, pending: orders.pending, paidAmountCents: orders.paid_amount_cents }, accounts: { balanceTenths: totals.balance_tenths, heldTenths: totals.held_tenths, availableTenths: totals.balance_tenths - totals.held_tenths } };
      }).immediate();
      res.json(result);
    });
    const lists = {
      users: { table: 'users', select: 'u.id,u.phone,u.email,u.email_verified_at,u.role,u.status,u.created_at,a.balance_tenths,a.held_tenths', from: 'users u LEFT JOIN accounts a ON a.user_id=u.id', order: 'u.created_at DESC,u.id DESC' },
      orders: { table: 'orders' }, ledger: { table: 'ledger' }, audit: { table: 'admin_audit' },
    };
    for (const [name, definition] of Object.entries(lists)) app.get(`/api/admin/${name}`, async (req, res) => {
      const { page, limit, offset } = pagination(req.query);
      const result = await db.transaction(async () => {
        const { total } = await db.prepare(`SELECT COUNT(*) AS total FROM ${definition.table}`).get();
        const rows = await db.prepare(`SELECT ${definition.select || '*'} FROM ${definition.from || definition.table} ORDER BY ${definition.order || 'created_at DESC,id DESC'} LIMIT ? OFFSET ?`).all(limit, offset);
        const items = name === 'audit' ? rows.map(row => ({ ...row, before: row.before_json ? JSON.parse(row.before_json) : null, after: row.after_json ? JSON.parse(row.after_json) : null })) : rows;
        return { items, page, limit, total };
      }).immediate();
      res.json(result);
    });
    app.get('/api/admin/catalog', async (req, res) => res.json(await db.transaction(async () => ({ pricing: await billing.getPricing(), packages: await billing.listPackages({ includeInactive: true }) })).immediate()));
    app.put('/api/admin/pricing', async (req, res) => {
      const reason = reasonFrom(req.body?.reason);
      const pricing = await db.transaction(async () => {
        await actor(req);
        const before = await billing.getPricing(), after = await billing.updatePricing(req.body.pricing || req.body);
        await audit(req.user.id, null, 'pricing.update', reason, before, after);
        return after;
      }).immediate();
      res.json({ pricing });
    });
    app.put('/api/admin/packages', async (req, res) => {
      const reason = reasonFrom(req.body?.reason);
      const packages = await db.transaction(async () => {
        await actor(req);
        const before = await billing.listPackages({ includeInactive: true }), after = await billing.updatePackages(req.body.packages);
        await audit(req.user.id, null, 'packages.update', reason, before, after);
        return after;
      }).immediate();
      res.json({ packages });
    });
    app.post('/api/admin/users/:id/adjustments', async (req, res) => {
      const reason = reasonFrom(req.body?.reason), requestId = req.body?.requestId;
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,191}$/.test(requestId)) fail(400, 'INVALID_REQUEST_ID', '请提供 8 至 191 位的唯一请求编号。');
      const result = await db.transaction(async () => { await actor(req); return billing.adjust({ actorId: req.user.id, userId: req.params.id, deltaTenths: req.body.deltaTenths, reason, requestId }); }).immediate();
      res.json(result);
    });
    app.patch('/api/admin/users/:id/status', async (req, res) => {
      const reason = reasonFrom(req.body?.reason), status = req.body?.status;
      if (!['active', 'disabled'].includes(status)) fail(400, 'INVALID_USER_STATUS', '账户状态无效。');
      if (req.params.id === req.user.id && status !== 'active') fail(409, 'SELF_DISABLE', '不能停用当前管理员账户。');
      const user = await db.transaction(async () => {
        await actor(req);
        const before = await db.prepare('SELECT id,email,phone,role,status,email_verified_at,created_at FROM users WHERE id=?').get(req.params.id);
        if (!before) fail(404, 'USER_NOT_FOUND', '用户不存在。');
        await db.prepare('UPDATE users SET status=? WHERE id=?').run(status, before.id);
        if (status === 'disabled') await db.prepare('DELETE FROM sessions WHERE user_id=?').run(before.id);
        const after = { ...before, status };
        await audit(req.user.id, before.id, 'user.status', reason, before, after);
        return after;
      }).immediate();
      res.json({ user });
    });
  };
  return { mount };
}
