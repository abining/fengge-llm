import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';

const output = path.resolve('test-results/browser');
await mkdir(output, { recursive: true });
const config = loadConfig({ APP_MODE: 'demo', DATABASE_PATH: ':memory:', SESSION_SECRET: 'browser-test-secret-32-characters-long' });
const service = (await createApp({ config }));
const server = service.app.listen(0, '127.0.0.1');
await once(server, 'listening');
config.port = server.address().port; config.origin = `http://127.0.0.1:${config.port}`;
const executable = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ headless: true, ...(existsSync(executable) ? { executablePath: executable } : {}) });
const context = await browser.newContext({ viewport: { width: 1440, height: 913 }, locale: 'zh-CN', reducedMotion: 'reduce' });
await context.tracing.start({ screenshots: true, snapshots: true });
const page = await context.newPage();
page.setDefaultTimeout(12000);
const pageErrors = [], results = [];
page.on('pageerror', error => pageErrors.push(error.message));
const shot = async name => {
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  return page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: 'disabled' });
};
const balance = async () => (await (await context.request.get(config.origin + '/api/credits')).json()).account;
const step = async (name, action) => {
  const started = Date.now();
  try { await action(); results.push({ name, status: 'passed', ms: Date.now() - started }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, status: 'failed', error: error.message, ms: Date.now() - started }); throw error; }
};
let firstConversation, orderId;
const email = 'browser@example.com', password = 'browser-test-password';
try {
  await step('desktop home matches required structure without horizontal overflow', async () => {
    await page.goto(config.origin, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: '解答世间万物', exact: true }).waitFor();
    assert.equal(await page.locator('.suggestions button').count(), 4);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await shot('01-home-desktop');
  });
  await step('avatar follows the pointer and respects reduced motion', async () => {
    const pupil = page.locator('.welcome .eye-mask img').first();
    const initial = await pupil.getAttribute('style');
    await page.mouse.move(100, 100);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await pupil.getAttribute('style'), initial);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: '解答世间万物', exact: true }).waitFor();
    await page.mouse.move(1200, 800);
    await page.waitForFunction(() => document.querySelector('.welcome .eye-mask img').style.transform !== 'translate(calc(-50% + 0px), calc(-50% + 0px))');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload({ waitUntil: 'networkidle' });
  });
  await step('install manifest and PNG icons are served correctly without API caching', async () => {
    const manifest = await (await context.request.get(config.origin + '/manifest.webmanifest')).json();
    assert.equal(manifest.start_url, '/');
    for (const icon of manifest.icons) {
      const response = await context.request.get(config.origin + icon.src);
      assert.equal(response.status(), 200); assert.equal(response.headers()['content-type'], 'image/png');
      const binary = await response.body(); assert.equal(binary.readUInt32BE(16), Number(icon.sizes.split('x')[0]));
    }
    const session = await context.request.get(config.origin + '/api/auth/session');
    assert.equal(session.headers()['cache-control'], 'no-store');
    assert.equal(await page.evaluate(async () => { const all = await caches.keys(); for (const name of all) { const entries = await (await caches.open(name)).keys(); if (entries.some(entry => new URL(entry.url).pathname.startsWith('/api/'))) return true; } return false; }), false);
  });
  await step('suggestion survives login and email registration UI', async () => {
    await page.getByRole('button', { name: '峰哥，给我讲讲光模块吧', exact: true }).click();
    await page.getByRole('dialog').waitFor(); await shot('02-login-desktop');
    await page.getByRole('button', { name: '立即注册', exact: true }).click();
    await page.getByRole('textbox', { name: '邮箱', exact: true }).fill(email);
    await page.getByRole('button', { name: '发送验证码', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '本地测试验证码' }).waitFor();
    const code = /验证码：(\d{6})/.exec(await page.locator('.notice').innerText())[1];
    await page.getByRole('textbox', { name: '验证码', exact: true }).fill(code);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByLabel('确认密码', { exact: true }).fill(password);
    await shot('03-register-desktop');
    await page.getByRole('button', { name: '注册', exact: true }).click();
    await page.waitForURL('**/chat/**');
    await page.getByRole('button', { name: '复制回复', exact: true }).waitFor();
    firstConversation = page.url().split('/chat/')[1];
    assert.equal((await balance()).availableTenths, 95);
    assert.equal(await page.locator('.user-row').count(), 1);
    assert.match(await page.locator('.assistant-row').innerText(), /光模块/);
    await shot('04-chat-desktop');
  });
  await step('manual speech is cached and refresh restores history and account', async () => {
    await page.getByRole('button', { name: '开麦', exact: true }).click();
    await page.getByRole('button', { name: /播放语音|暂停语音/ }).waitFor();
    assert.equal((await balance()).availableTenths, 70);
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '播放语音', exact: true }).waitFor();
    assert.equal((await balance()).availableTenths, 70);
    assert.equal(await page.locator('.assistant-row').count(), 1);
    await shot('05-chat-voice');
  });
  await step('wallet and demo checkout complete a 29.9 yuan / 220 point recharge once', async () => {
    await page.getByRole('button', { name: '查看积分', exact: true }).click();
    await page.locator('.wallet-popover').waitFor(); await shot('06-wallet-desktop');
    await page.getByRole('button').filter({ hasText: '29.9 元' }).click();
    await page.waitForURL('**/checkout/**');
    orderId = page.url().split('/checkout/')[1];
    await page.getByRole('button', { name: '模拟支付成功', exact: true }).waitFor(); await shot('07-checkout');
    await page.getByRole('button', { name: '模拟支付成功', exact: true }).click();
    await page.getByRole('heading', { name: '充值成功', exact: true }).waitFor();
    assert.equal((await balance()).availableTenths, 2270);
    await context.request.post(`${config.origin}/api/orders/${orderId}/demo-pay`, { data: {} });
    assert.equal((await balance()).availableTenths, 2270);
    await shot('08-payment-success');
    await page.getByRole('button', { name: '继续对话', exact: true }).click();
    await page.getByRole('heading', { name: '解答世间万物', exact: true }).waitFor();
  });
  await step('automatic speech charges the combined price and stop releases a new request', async () => {
    await page.getByRole('button', { name: '打开自动语音', exact: true }).click();
    await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('你好，今天我们聊什么？');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByRole('button', { name: '复制回复', exact: true }).waitFor();
    assert.equal((await balance()).availableTenths, 2240);
    await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('详细讲讲怎样准备一段旅行');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByRole('button', { name: '停止生成', exact: true }).click();
    await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
    await page.waitForFunction(async () => (await (await fetch('/api/credits')).json()).account.heldTenths === 0);
    assert.equal((await balance()).availableTenths, 2240);
  });
  await step('history navigation, renaming and ledger are functional', async () => {
    await page.getByRole('button', { name: '打开历史对话', exact: true }).click();
    await page.locator('.history-item').first().waitFor();
    assert.equal(await page.locator('.history-item').count(), 2); await shot('09-sidebar');
    await page.locator('.history-item').filter({ hasText: '峰哥，给我讲讲光模块吧' }).hover();
    await page.getByRole('button', { name: '重命名对话：峰哥，给我讲讲光模块吧', exact: true }).click();
    await page.getByRole('textbox', { name: '对话名称', exact: true }).fill('光模块与生活');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('.history-select').filter({ hasText: '光模块与生活' }).click();
    await page.waitForURL(`**/chat/${firstConversation}`);
    await page.getByRole('button', { name: '查看积分', exact: true }).click();
    await page.getByRole('button', { name: '积分明细', exact: true }).click();
    await page.locator('.record-row').first().waitFor();
    assert.match(await page.locator('.records-list').innerText(), /演示充值/); await shot('10-ledger');
    await page.getByRole('button', { name: '充值记录', exact: true }).click();
    assert.match(await page.locator('.records-list').innerText(), /已支付/);
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
  });
  await step('mobile viewport, popover and drawer fit without overflow', async () => {
    await page.keyboard.press('Meta+k');
    await page.waitForURL(config.origin + '/');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('11-home-mobile');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('button', { name: '查看积分', exact: true }).click();
    const box = await page.locator('.wallet-popover').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 391); await shot('12-wallet-mobile');
    await page.getByRole('button', { name: '关闭积分面板', exact: true }).click();
    await page.getByRole('button', { name: '打开历史对话', exact: true }).click();
    await page.locator('.history-select').filter({ hasText: '光模块与生活' }).click();
    await page.locator('.assistant-row').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await shot('13-chat-mobile');
  });
  await step('offline state prevents sending; logout removes access to private history', async () => {
    await context.setOffline(true);
    await page.locator('.offline').waitFor();
    await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('网络断开时不能发送');
    assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true);
    await context.setOffline(false);
    await page.locator('.offline').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '打开历史对话', exact: true }).click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByRole('button', { name: '登录', exact: true }).waitFor();
    const response = await context.request.get(`${config.origin}/api/chat/conversations/${firstConversation}`);
    assert.equal(response.status(), 401);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.getByRole('button', { name: '查看积分', exact: true }).count(), 0);
  });
  await step('cancelling authentication does not later send or bill an abandoned draft', async () => {
    await page.getByRole('button', { name: '女朋友把我绿了怎么办', exact: true }).click();
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('textbox', { name: '邮箱', exact: true }).fill(email);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('dialog').getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name: '查看积分', exact: true }).waitFor();
    assert.equal(page.url(), config.origin + '/');
    assert.equal((await balance()).availableTenths, 2240);
    assert.equal(await page.locator('.message-row').count(), 0);
  });
  await step('switching accounts clears prior billing rows while the next account is loading', async () => {
    await page.getByRole('button', { name: '查看积分', exact: true }).click();
    await page.getByRole('button', { name: '充值记录', exact: true }).click();
    await page.locator('.record-row').filter({ hasText: '充值 220 积分' }).waitFor();
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
    await page.getByRole('button', { name: '打开历史对话', exact: true }).click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name: '一键体验', exact: true }).click();
    await page.getByRole('button', { name: '查看积分', exact: true }).waitFor();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/orders', async route => { await gate; await route.continue(); });
    try {
      await page.getByRole('button', { name: '查看积分', exact: true }).click();
      await page.getByRole('button', { name: '充值记录', exact: true }).click();
      await page.getByRole('dialog').waitFor();
      assert.equal(await page.locator('.record-row').count(), 0);
      assert.doesNotMatch(await page.locator('.records-list').innerText(), /220|已支付/);
    } finally { release(); }
    await page.getByText('还没有充值记录', { exact: true }).waitFor();
    await page.unroute('**/api/orders');
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
    assert.equal((await balance()).availableTenths, 100);
  });
  await step('no uncaught browser JavaScript errors', async () => assert.deepEqual(pageErrors, []));
} catch (error) {
  await shot('failure').catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results, pageErrors }, null, 2));
  await context.tracing.stop({ path: path.join(output, 'trace.zip') });
  await context.close(); await browser.close(); await service.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
