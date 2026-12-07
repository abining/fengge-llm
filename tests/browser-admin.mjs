import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { hashPassword } from '../server/auth.js';

const output = path.resolve('test-results/production/browser-admin');
await mkdir(output, { recursive: true });
const config = loadConfig({ APP_MODE: 'test', DATABASE_PATH: ':memory:', PAYMENT_PROVIDER: 'disabled', SESSION_SECRET: 'browser-admin-test-secret-32-characters' });
const service = await createApp({ config });
const password = 'browser-acceptance-password';
const accounts = {};
for (const role of ['admin', 'user']) {
  const id = randomUUID(), email = `${role}-browser@example.com`;
  await service.db.prepare('INSERT INTO users (id,email,password_hash,email_verified_at,role,created_at) VALUES (?,?,?,?,?,?)').run(id, email, await hashPassword(password), Date.now(), role, Date.now());
  await service.db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(id);
  await service.billing.credit(id, 100, id, 'welcome', 'Browser fixture');
  accounts[role] = { id, email };
}
const server = service.app.listen(0, '127.0.0.1'); await once(server, 'listening');
config.port = server.address().port; config.origin = `http://127.0.0.1:${config.port}`;
const executable = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ headless: true, ...(existsSync(executable) ? { executablePath: executable } : {}) });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
await context.tracing.start({ screenshots: true, snapshots: true });
const page = await context.newPage(); page.setDefaultTimeout(12000);
const pageErrors = [], results = [];
page.on('pageerror', error => pageErrors.push(error.message));
const shot = async name => {
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: 'disabled' });
};
const step = async (name, fn) => {
  const start = Date.now();
  try { await fn(); results.push({ name, status: 'passed', ms: Date.now() - start }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, status: 'failed', error: error.message }); throw error; }
};
const tab = async label => {
  const endpoint = { '概览': 'summary', '用户与积分': 'users', '价格与套餐': 'catalog', '充值订单': 'orders', '积分流水': 'ledger', '操作审计': 'audit' }[label];
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === `/api/admin/${endpoint}` && response.request().method() === 'GET');
  await page.locator('.admin-nav').getByRole('button', { name: label, exact: true }).click();
  assert.equal((await loaded).status(), 200);
  await page.getByRole('heading', { name: label, exact: true }).waitFor();
  await page.getByText('正在读取数据…', { exact: true }).waitFor({ state: 'hidden' });
};
const login = async (target, email) => {
  await target.getByRole('textbox', { name: '邮箱', exact: true }).fill(email);
  await target.getByLabel('密码', { exact: true }).fill(password);
  await target.getByRole('dialog').getByRole('button', { name: '登录', exact: true }).click();
};
let userContext;
try {
  await step('administrator signs in through the browser and sees disabled-payment overview', async () => {
    await page.goto(config.origin + '/admin', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '管理员登录', exact: true }).click();
    await login(page, accounts.admin.email);
    await page.getByRole('heading', { name: '概览', exact: true }).waitFor();
    await page.getByText('支付状态：未开通充值。语音提供方：demo。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await shot('01-overview-desktop');
  });
  await step('all administration tabs load without leaked password hashes', async () => {
    for (const label of ['用户与积分', '价格与套餐', '充值订单', '积分流水', '操作审计', '概览']) await tab(label);
    const users = await (await context.request.get(config.origin + '/api/admin/users')).json();
    assert.equal(users.items.length, 2); assert.ok(users.items.every(user => !('password_hash' in user)));
  });
  await step('late catalog response cannot overwrite the newly selected users tab', async () => {
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const intercepted = new Promise(resolve => { entered = resolve; });
    await page.route('**/api/admin/catalog', async route => {
      const response = await route.fetch(); entered(); await gate; await route.fulfill({ response });
    });
    try {
      await page.locator('.admin-nav').getByRole('button', { name: '价格与套餐', exact: true }).click();
      await intercepted;
      await tab('用户与积分');
      assert.equal(await page.locator('.admin-content tbody tr').count(), 2);
      const lateResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/catalog');
      release(); await lateResponse;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('.admin-content tbody tr').count(), 2);
      assert.match(await page.locator('.admin-content tbody').innerText(), /user-browser@example\.com/);
    } finally { release(); await page.unroute('**/api/admin/catalog'); }
  });
  await step('price save requires a reason and persists an audited new version', async () => {
    await tab('价格与套餐');
    await page.getByLabel('文字单价（0.1 积分）', { exact: true }).fill('8');
    assert.equal(await page.getByLabel('文字单价（0.1 积分）', { exact: true }).inputValue(), '8');
    await page.getByRole('button', { name: '保存对话价格', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '请填写修改原因' }).waitFor();
    assert.equal((await service.billing.getPricing()).textTenths, 5);
    assert.equal(await page.getByLabel('文字单价（0.1 积分）', { exact: true }).inputValue(), '8');
    await page.getByLabel('修改原因', { exact: true }).fill('浏览器验收调整文字费用');
    await page.getByRole('button', { name: '保存对话价格', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '修改已保存并记录审计' }).waitFor();
    assert.equal((await service.billing.getPricing()).textTenths, 8);
    assert.equal((await service.db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action='pricing.update'").get()).n, 1);
    await shot('02-catalog-desktop');
  });
  await step('adjustment retry after a lost response keeps one request key and one credit', async () => {
    await tab('用户与积分');
    await page.getByRole('row').filter({ hasText: accounts.user.email }).getByRole('button', { name: '调整积分', exact: true }).click();
    await page.locator('.admin-edit').getByLabel('调整积分', { exact: true }).fill('2.5');
    await page.locator('.admin-edit').getByLabel('原因', { exact: true }).fill('浏览器补偿验收');
    const bodies = [];
    await page.route('**/api/admin/users/*/adjustments', async route => {
      bodies.push(route.request().postDataJSON());
      const response = await route.fetch();
      if (bodies.length === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '测试：响应丢失，请重试', code: 'TEST_RESPONSE_LOST' }) });
      else await route.fulfill({ response });
    });
    await page.getByRole('button', { name: '确认调整', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '响应丢失' }).waitFor();
    assert.equal((await service.billing.account(accounts.user.id)).balanceTenths, 125);
    await page.getByRole('button', { name: '确认调整', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '积分调整成功' }).waitFor();
    await page.locator('.admin-edit').waitFor({ state: 'hidden' });
    assert.equal(bodies.length, 2); assert.equal(bodies[0].requestId, bodies[1].requestId);
    assert.equal((await service.billing.account(accounts.user.id)).balanceTenths, 125);
    assert.equal((await service.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind='admin_adjustment'").get()).n, 1);
    assert.equal((await service.db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action='credits.adjust'").get()).n, 1);
    assert.match(await page.getByRole('row').filter({ hasText: accounts.user.email }).innerText(), /12\.5/);
    await page.unroute('**/api/admin/users/*/adjustments');
    await shot('03-users-adjusted-desktop');
    await tab('操作审计');
    await page.getByRole('row').filter({ hasText: 'credits.adjust' }).getByText('查看变更', { exact: true }).click();
    await shot('04-audit-desktop');
  });
  await step('ordinary user sees updated balance, disabled recharge and denied administration', async () => {
    userContext = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    const userPage = await userContext.newPage(); userPage.on('pageerror', error => pageErrors.push(error.message));
    await userPage.goto(config.origin, { waitUntil: 'networkidle' });
    await userPage.getByRole('button', { name: '登录', exact: true }).click(); await login(userPage, accounts.user.email);
    await userPage.getByRole('button', { name: '查看积分', exact: true }).waitFor();
    assert.doesNotMatch(await userPage.locator('body').innerText(), /undefined/);
    await userPage.getByRole('button', { name: '查看积分', exact: true }).click();
    await userPage.getByText('充值暂未开放；已有积分仍可正常使用。', { exact: true }).waitFor();
    assert.match(await userPage.locator('.balance-number').innerText(), /12\.5/);
    const packages = userPage.locator('.package-button'); assert.equal(await packages.count(), 3);
    for (let index = 0; index < await packages.count(); index++) assert.equal(await packages.nth(index).isDisabled(), true);
    assert.equal(await userPage.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await userPage.screenshot({ path: path.join(output, '05-wallet-disabled-mobile.png'), fullPage: true });
    assert.equal((await userContext.request.get(config.origin + '/api/admin/summary')).status(), 403);
    await userPage.goto(config.origin + '/admin', { waitUntil: 'networkidle' });
    await userPage.getByText('当前账号没有管理员权限。请使用已授权的管理员账号。', { exact: true }).waitFor();
    await userPage.screenshot({ path: path.join(output, '06-admin-denied-mobile.png'), fullPage: true });
  });
  await step('mobile administration fits all tabs without horizontal page overflow', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const label of ['概览', '用户与积分', '价格与套餐', '充值订单', '积分流水', '操作审计']) {
      await tab(label);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, label);
      if (label === '概览' || label === '价格与套餐') await shot(label === '概览' ? '07-overview-mobile' : '08-catalog-mobile');
    }
  });
  await step('admin and account flows produce no uncaught JavaScript errors', async () => assert.deepEqual(pageErrors, []));
} catch (error) {
  await shot('failure').catch(() => {}); console.error(error); process.exitCode = 1;
} finally {
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results, pageErrors, fixture: 'Isolated in-memory SQLite, disabled payment provider, no external services' }, null, 2));
  await context.tracing.stop({ path: path.join(output, 'trace.zip') });
  await userContext?.close(); await context.close(); await browser.close(); await service.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
