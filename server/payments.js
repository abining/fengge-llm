import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { fail } from './errors.js';
import { validate } from './auth.js';

export function createPayments({ db, billing, auth, config, stripeClient }) {
  const stripe = stripeClient || (config.paymentProvider === 'stripe' ? new Stripe(config.stripeSecret, { maxNetworkRetries: 1, timeout: 20000 }) : null);
  const view = order => ({ id: order.id, packageKey: order.package_key, amountCents: order.amount_cents, pointsTenths: order.points_tenths, currency: order.currency, status: order.status, provider: order.provider, checkoutUrl: order.checkout_url, createdAt: order.created_at, expiresAt: order.expires_at, paidAt: order.paid_at });
  const owned = async (id, userId) => {
    const order = await db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(id, userId);
    if (!order) fail(404, 'ORDER_NOT_FOUND', '订单不存在。');
    if (['pending', 'creating'].includes(order.status) && order.expires_at <= Date.now()) {
      await db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status IN ('pending','creating')").run(id);
      return await db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(id, userId);
    }
    return order;
  };
  const fulfill = db.transaction(async ({ eventId, orderId, checkoutId, amount, currency, provider }) => {
    const owner = await db.prepare('SELECT user_id FROM orders WHERE id=?').get(orderId);
    if (!owner) fail(400, 'UNKNOWN_ORDER', '支付回调关联的订单不存在。');
    await db.lockAccount(owner.user_id);
    const order = await db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (order.provider !== provider || order.amount_cents !== amount || order.currency !== currency || (provider === 'stripe' && order.checkout_id !== checkoutId)) fail(400, 'PAYMENT_MISMATCH', '支付订单校验失败。');
    const existing = await db.prepare('SELECT order_id FROM payment_events WHERE event_id=?').get(eventId);
    if (existing) {
      if (existing.order_id !== orderId) fail(400, 'EVENT_CONFLICT', '支付事件不匹配。');
      return { order: view(order), duplicate: true };
    }
    await db.prepare('INSERT INTO payment_events (event_id,order_id,provider,created_at) VALUES (?,?,?,?)').run(eventId, orderId, provider, Date.now());
    if (order.status === 'paid') return { order: view(order), duplicate: true };
    await db.prepare("UPDATE orders SET status='paid',paid_at=? WHERE id=?").run(Date.now(), orderId);
    await billing.credit(order.user_id, order.points_tenths, order.id, 'recharge', provider === 'demo' ? '演示充值（测试积分）' : '充值到账');
    return { order: view(await db.prepare('SELECT * FROM orders WHERE id=?').get(orderId)), duplicate: false };
  });
  const prepareOrder = db.transaction(async (input, userId) => {
    await db.lockAccount(userId);
    let order = await db.prepare('SELECT * FROM orders WHERE user_id=? AND request_key=?').get(userId, input.requestId);
    if (order && order.package_key !== input.packageKey) fail(409, 'IDEMPOTENCY_CONFLICT', '相同请求编号不能用于不同套餐。');
    if (order) order = await owned(order.id, userId);
    if (order?.status === 'creating' && order.provider === 'stripe' && order.expires_at - Date.now() < 31 * 60000) {
      await db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status='creating'").run(order.id);
      order.status = 'expired';
    }
    if (order) return order;
    const pkg = (await billing.listPackages()).find(item => item.key === input.packageKey);
    if (!pkg) fail(400, 'PACKAGE_UNAVAILABLE', '该充值套餐已下架，请重新选择。');
    const id = randomUUID(), now = Date.now();
    await db.prepare('INSERT INTO orders (id,user_id,request_key,package_key,amount_cents,points_tenths,currency,provider,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, userId, input.requestId, pkg.key, pkg.amountCents, pkg.pointsTenths, config.currency, config.paymentProvider, 'creating', now + 3600000, now);
    return await db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  });
  const attachCheckout = db.transaction(async (order, checkoutId, checkoutUrl) => {
    await db.lockAccount(order.user_id);
    await db.prepare("UPDATE orders SET status='pending',checkout_id=?,checkout_url=? WHERE id=? AND status='creating'").run(checkoutId, checkoutUrl, order.id);
    return await owned(order.id, order.user_id);
  });
  const webhook = async (req, res) => {
    if (!stripe || config.paymentProvider !== 'stripe') return res.status(404).json({ error: '支付回调未启用。', code: 'NOT_FOUND' });
    let event;
    try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], config.stripeWebhookSecret); }
    catch { return res.status(400).json({ error: '支付签名校验失败。', code: 'INVALID_SIGNATURE' }); }
    if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) return res.json({ received: true, ignored: true });
    const session = event.data.object;
    if (session.payment_status !== 'paid') return res.json({ received: true, pending: true });
    const orderId = session.metadata?.orderId;
    if (!orderId || session.client_reference_id !== orderId || session.mode !== 'payment') fail(400, 'PAYMENT_BINDING', '支付回调缺少有效的订单绑定。');
    const result = await fulfill.immediate({ eventId: event.id, orderId, checkoutId: session.id, amount: session.amount_total, currency: session.currency, provider: 'stripe' });
    res.json({ received: true, duplicate: result.duplicate });
  };
  const mount = app => {
    app.get('/api/credits', auth.requireUser, async (req, res) => res.json({ account: await billing.account(req.user.id), packages: await billing.listPackages() }));
    app.get('/api/credits/ledger', auth.requireUser, async (req, res) => {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const rows = await db.prepare("SELECT id,kind,delta_tenths,hold_delta_tenths,balance_after,reference_id,note,created_at FROM ledger WHERE user_id=? AND kind NOT IN ('hold','hold_adjustment') ORDER BY created_at DESC,id DESC LIMIT ?").all(req.user.id, Math.floor(limit));
      res.json({ entries: rows.map(row => ({ id: row.id, kind: row.kind, deltaTenths: row.delta_tenths, balanceAfter: row.balance_after, referenceId: row.reference_id, note: row.note, createdAt: row.created_at })) });
    });
    app.get('/api/orders', auth.requireUser, async (req, res) => {
      await db.prepare("UPDATE orders SET status='expired' WHERE user_id=? AND status IN ('pending','creating') AND expires_at<=?").run(req.user.id, Date.now());
      res.json({ orders: (await db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 50').all(req.user.id)).map(view) });
    });
    app.get('/api/orders/:id', auth.requireUser, async (req, res) => res.json({ order: view(await owned(req.params.id, req.user.id)), account: await billing.account(req.user.id) }));
    app.post('/api/credits/recharge', auth.requireUser, async (req, res) => {
      const input = validate(z.object({ packageKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), requestId: z.string().uuid() }), req.body);
      await auth.rateLimit('checkout', req.user.id, 15, 600000);
      if (!['stripe', 'demo'].includes(config.paymentProvider) || (config.production && config.paymentProvider === 'demo')) fail(503, 'PAYMENT_UNAVAILABLE', '支付尚未配置。');
      const order = await prepareOrder.immediate(input, req.user.id);
      if (['expired', 'cancelled'].includes(order.status)) fail(409, 'ORDER_EXPIRED', '该订单已关闭，请重新选择套餐。');
      if (order.checkout_url || order.status !== 'creating') return res.json({ order: view(order), checkoutUrl: order.checkout_url });
      let updated;
      if (order.provider === 'demo') {
        updated = await attachCheckout.immediate(order, null, `/checkout/${order.id}`);
      } else {
        if (!stripe) fail(503, 'PAYMENT_UNAVAILABLE', '支付尚未配置。');
        let session;
        try {
          session = await stripe.checkout.sessions.create({
            mode: 'payment', client_reference_id: order.id, metadata: { orderId: order.id },
            line_items: [{ price_data: { currency: order.currency, unit_amount: order.amount_cents, product_data: { name: `AI 对话 · ${order.points_tenths / 10} 积分` } }, quantity: 1 }],
            success_url: `${config.origin}/payment/return?order=${order.id}`,
            cancel_url: `${config.origin}/payment/return?order=${order.id}&cancelled=1`,
            expires_at: Math.floor(order.expires_at / 1000),
          }, { idempotencyKey: `recharge-${order.id}` });
        } catch { fail(502, 'CHECKOUT_FAILED', '支付订单创建暂时失败，请重试同一订单。'); }
        if (!session.id || !session.url || !session.url.startsWith('https://checkout.stripe.com/')) fail(502, 'CHECKOUT_INVALID', '支付平台未返回有效收银台。');
        updated = await attachCheckout.immediate(order, session.id, session.url);
      }
      res.status(201).json({ order: view(updated), checkoutUrl: updated.checkout_url });
    });
    app.post('/api/orders/:id/cancel', auth.requireUser, async (req, res) => {
      let order = await owned(req.params.id, req.user.id);
      if (order.status === 'paid') fail(409, 'ORDER_PAID', '订单已支付，不能取消。');
      if (order.status === 'creating') fail(409, 'CHECKOUT_CREATING', '支付订单仍在创建，请稍后刷新再取消。');
      if (order.provider === 'stripe' && order.checkout_id && order.status === 'pending') {
        try { await stripe.checkout.sessions.expire(order.checkout_id); }
        catch { fail(409, 'PAYMENT_PROCESSING', '订单正在处理，请刷新查看支付结果。'); }
      }
      order = await db.transaction(async () => {
        await db.lockAccount(req.user.id);
        const current = await owned(order.id, req.user.id);
        if (current.status === 'paid') fail(409, 'ORDER_PAID', '订单已支付，不能取消。');
        await db.prepare("UPDATE orders SET status='cancelled' WHERE id=? AND status IN ('creating','pending')").run(order.id);
        return await owned(order.id, req.user.id);
      }).immediate();
      res.json({ order: view(order) });
    });
    if (!config.production && config.paymentProvider === 'demo') {
      app.post('/api/orders/:id/demo-pay', auth.requireUser, async (req, res) => {
        const result = await db.transaction(async () => {
          await db.lockAccount(req.user.id);
          const order = await owned(req.params.id, req.user.id);
          if (!['pending', 'paid'].includes(order.status)) fail(409, 'ORDER_CLOSED', '该订单已关闭，请重新创建。');
          return await fulfill.immediate({ eventId: `demo:${order.id}`, orderId: order.id, checkoutId: null, amount: order.amount_cents, currency: order.currency, provider: 'demo' });
        }).immediate();
        res.json({ ...result, account: await billing.account(req.user.id) });
      });
    }
  };
  return { mount, webhook, fulfill: fulfill.immediate };
}
