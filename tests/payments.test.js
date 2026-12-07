import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { fixture, testConfig, invariant, waitFor } from './helpers.js';

test('demo checkout uses server packages, credits once under concurrent payment, and isolates ownership', async t => {
  const f = await fixture(t), a = await f.register(), b = await f.register();
  const body = { packageKey: 'starter', requestId: randomUUID(), amountCents: 1, pointsTenths: 999999, paid: true };
  const created = await f.request('/api/credits/recharge', { method: 'POST', cookie: a.cookie, body });
  assert.equal(created.response.status, 201);
  assert.equal(created.data.order.amountCents, 990); assert.equal(created.data.order.pointsTenths, 600);
  const id = created.data.order.id;
  const repeated = await f.request('/api/credits/recharge', { method: 'POST', cookie: a.cookie, body });
  assert.equal(repeated.data.order.id, id);
  assert.equal((await f.request('/api/credits/recharge', { method: 'POST', cookie: a.cookie, body: { ...body, packageKey: 'pro' } })).response.status, 409);
  assert.equal((await f.request(`/api/orders/${id}`, { cookie: b.cookie })).response.status, 404);
  assert.equal((await f.request(`/api/orders/${id}/demo-pay`, { method: 'POST', cookie: b.cookie, body: {} })).response.status, 404);
  const paid = await Promise.all(Array.from({ length: 12 }, () => f.request(`/api/orders/${id}/demo-pay`, { method: 'POST', cookie: a.cookie, body: {} })));
  assert.ok(paid.every(result => result.response.status === 200));
  assert.equal((await f.billing.account(a.user.id)).balanceTenths, 700);
  assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='recharge'").get()).n, 1);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM payment_events').get()).n, 1);
  assert.equal((await f.request(`/api/orders/${id}/cancel`, { method: 'POST', cookie: a.cookie, body: {} })).response.status, 409);
  (await invariant(f.db, a.user.id)); (await invariant(f.db, b.user.id));
});

test('all packages have correct prices; cancelled and expired demo orders cannot be paid', async t => {
  const f = await fixture(t), user = await f.register();
  for (const [key, amount, tenths] of [['starter', 990, 600], ['plus', 2990, 2200], ['pro', 5990, 5200]]) {
    const result = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: key, requestId: randomUUID() } });
    assert.equal(result.data.order.amountCents, amount); assert.equal(result.data.order.pointsTenths, tenths);
    const id = result.data.order.id;
    if (key === 'plus') (await f.db.prepare('UPDATE orders SET expires_at=0 WHERE id=?').run(id));
    else await f.request(`/api/orders/${id}/cancel`, { method: 'POST', cookie: user.cookie, body: {} });
    assert.equal((await f.request(`/api/orders/${id}/demo-pay`, { method: 'POST', cookie: user.cookie, body: {} })).response.status, 409);
  }
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 100); (await invariant(f.db, user.user.id));
});

test('Stripe raw-body signatures, amount, currency, session and order binding are verified before credit', async t => {
  const secret = 'whsec_unit_test_secret';
  const sdk = new Stripe('sk_test_not_a_real_key');
  const captures = [];
  const mock = { webhooks: sdk.webhooks, checkout: { sessions: {
    create: async (params, options) => { captures.push({ params, options }); return { id: `cs_test_${params.client_reference_id}`, url: `https://checkout.stripe.com/c/pay/${params.client_reference_id}` }; },
    expire: async () => ({}),
  } } };
  const f = await fixture(t, { config: testConfig({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_not_real', STRIPE_WEBHOOK_SECRET: secret }), stripeClient: mock });
  const user = await f.register();
  const created = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body: { packageKey: 'plus', requestId: randomUUID(), price: 1 } });
  const id = created.data.order.id;
  assert.equal(captures[0].params.line_items[0].price_data.unit_amount, 2990);
  assert.equal(captures[0].options.idempotencyKey, `recharge-${id}`);
  const baseSession = { id: `cs_test_${id}`, metadata: { orderId: id }, client_reference_id: id, mode: 'payment', amount_total: 2990, currency: 'cny', payment_status: 'paid' };
  const hook = async (session = baseSession, eventId = `evt_${randomUUID()}`, signatureOverride) => {
    const payload = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: session } });
    const signature = signatureOverride || sdk.webhooks.generateTestHeaderString({ payload, secret });
    const response = await fetch(f.base + '/api/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signature }, body: payload });
    return { response, data: await response.json() };
  };
  assert.equal((await hook(baseSession, 'evt_bad_signature', 't=1,v1=bad')).response.status, 400);
  for (const patch of [{ amount_total: 1 }, { currency: 'usd' }, { id: 'cs_wrong' }, { client_reference_id: 'wrong' }, { metadata: { orderId: 'missing' } }, { mode: 'subscription' }]) assert.equal((await hook({ ...baseSession, ...patch })).response.status, 400);
  assert.equal((await hook({ ...baseSession, payment_status: 'unpaid' })).data.pending, true);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 100);
  assert.equal((await f.request(`/payment/return?order=${id}`, { cookie: user.cookie })).response.status, 200);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 100, 'return page never fulfills');
  const outcomes = await Promise.all(Array.from({ length: 10 }, () => hook(baseSession, 'evt_one_payment')));
  assert.ok(outcomes.every(result => result.response.status === 200));
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 2300);
  const secondEvent = await hook(baseSession, 'evt_another_id_same_order');
  assert.equal(secondEvent.data.duplicate, true);
  assert.equal((await f.billing.account(user.user.id)).balanceTenths, 2300);
  assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='recharge'").get()).n, 1);
  assert.equal((await f.request(`/api/orders/${id}/demo-pay`, { method: 'POST', cookie: user.cookie, body: {} })).response.status, 404);
  (await invariant(f.db, user.user.id));
});

test('failed Stripe checkout retries the same server order and idempotency key', async t => {
  let calls = 0;
  const keys = [];
  const mock = { webhooks: {}, checkout: { sessions: { create: async (params, options) => {
    keys.push(options.idempotencyKey); calls++;
    if (calls === 1) throw new Error('network timeout');
    return { id: `cs_${params.client_reference_id}`, url: `https://checkout.stripe.com/c/pay/${params.client_reference_id}` };
  } } } };
  const f = await fixture(t, { config: testConfig({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' }), stripeClient: mock }), user = await f.register();
  const body = { packageKey: 'starter', requestId: randomUUID() };
  assert.equal((await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body })).response.status, 502);
  assert.equal((await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body })).response.status, 201);
  assert.equal(keys[0], keys[1]); assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM orders').get()).n, 1);
});

test('expired checkout retries close locally before contacting Stripe', async t => {
  let calls = 0;
  const mock = { webhooks: {}, checkout: { sessions: { create: async () => { calls++; throw new Error('timeout'); } } } };
  const f = await fixture(t, { config: testConfig({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' }), stripeClient: mock }), user = await f.register();
  const body = { packageKey: 'starter', requestId: randomUUID() };
  assert.equal((await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body })).response.status, 502);
  (await f.db.prepare('UPDATE orders SET expires_at=?').run(Date.now() + 30 * 60000));
  const retry = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body });
  assert.equal(retry.response.status, 409); assert.equal(retry.data.code, 'ORDER_EXPIRED');
  assert.equal(calls, 1); assert.equal((await f.db.prepare('SELECT status FROM orders').get()).status, 'expired');
  (await invariant(f.db, user.user.id));
});

test('cancelling a creating Stripe order cannot orphan its in-flight checkout', async t => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const mock = { webhooks: {}, checkout: { sessions: {
    create: async params => { await ready; return { id: `cs_${params.client_reference_id}`, url: `https://checkout.stripe.com/c/pay/${params.client_reference_id}` }; },
    expire: async () => ({}),
  } } };
  const f = await fixture(t, { config: testConfig({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' }), stripeClient: mock }), user = await f.register();
  const body = { packageKey: 'starter', requestId: randomUUID() };
  const creating = f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body });
  await waitFor(async () => (await f.db.prepare('SELECT COUNT(*) AS n FROM orders').get()).n === 1);
  const id = (await f.db.prepare('SELECT id FROM orders').get()).id;
  try {
    const denied = await f.request(`/api/orders/${id}/cancel`, { method: 'POST', cookie: user.cookie, body: {} });
    assert.equal(denied.response.status, 409); assert.equal(denied.data.code, 'CHECKOUT_CREATING');
  } finally { release(); }
  assert.equal((await creating).response.status, 201);
  assert.equal((await f.db.prepare('SELECT checkout_id FROM orders WHERE id=?').get(id)).checkout_id, `cs_${id}`);
  assert.equal((await f.request(`/api/orders/${id}/cancel`, { method: 'POST', cookie: user.cookie, body: {} })).data.order.status, 'cancelled');
  const retry = await f.request('/api/credits/recharge', { method: 'POST', cookie: user.cookie, body });
  assert.equal(retry.response.status, 409); assert.equal(retry.data.code, 'ORDER_EXPIRED');
  (await invariant(f.db, user.user.id));
});
