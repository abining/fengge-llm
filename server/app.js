import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, publicConfig } from './config.js';
import { openDatabase } from './db.js';
import { createBilling } from './billing.js';
import { createEmailSender } from './email.js';
import { createAdmin } from './admin.js';
import { createAuth } from './auth.js';
import { createProviders } from './providers.js';
import { createPayments } from './payments.js';
import { createChat } from './chat.js';
import { AppError, errorPayload } from './errors.js';

export async function createApp(options = {}) {
  const config = options.config || loadConfig();
  const db = options.db || await openDatabase(config);
  let maintenance;
  try {
  const billing = createBilling(db, config);
  const recovered = await billing.recover();
  const cleanupExpiredAuthentication = async () => {
    const now = Date.now();
    await db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now);
    await db.prepare('DELETE FROM otp_challenges WHERE expires_at<?').run(now - 86400000);
    await db.prepare('DELETE FROM rate_limits WHERE resets_at<=?').run(now);
  };
  await cleanupExpiredAuthentication();
  maintenance = setInterval(() => cleanupExpiredAuthentication().catch(() => console.error('[maintenance] database unavailable')), 3600000);
  maintenance.unref();
  const providers = { ...createProviders(config), ...options.providers };
  const auth = createAuth({ db, config, billing, sendEmail: options.sendEmail || options.providers?.sendEmail || createEmailSender(config) });
  const payments = createPayments({ db, config, billing, auth, stripeClient: options.stripeClient });
  const chat = createChat({ db, config, billing, auth, providers });
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'], fontSrc: ["'self'"], mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"],
        upgradeInsecureRequests: config.production ? [] : null,
      },
    },
    strictTransportSecurity: config.production ? { maxAge: 31536000, includeSubDomains: true } : false,
  }));
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), payments.webhook);
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    const allowed = new Set([config.origin]);
    if (!config.production) {
      allowed.add('http://localhost:4317'); allowed.add('http://127.0.0.1:4317');
      allowed.add(`http://127.0.0.1:${config.port}`); allowed.add(`http://localhost:${config.port}`);
    }
    if (origin && !allowed.has(origin)) return next(new AppError(403, 'INVALID_ORIGIN', '请求来源无效。'));
    if (req.headers['sec-fetch-site'] === 'cross-site') return next(new AppError(403, 'CROSS_SITE_REQUEST', '不允许跨站请求。'));
    if (!req.is('application/json')) return next(new AppError(415, 'JSON_REQUIRED', '请使用 JSON 请求。'));
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  app.use('/api', auth.middleware);
  app.get('/api/health', async (req, res) => res.json({ ok: true, mode: config.mode, database: (await db.prepare('SELECT 1 AS ok').get()).ok === 1 }));
  app.get('/api/config', async (req, res) => res.json({ ...publicConfig(config), pricing: await billing.getPricing(), packages: await billing.listPackages() }));
  auth.mount(app);
  payments.mount(app);
  chat.mount(app);
  createAdmin({ db, billing, auth, config }).mount(app);
  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在。', code: 'NOT_FOUND' }));
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
  if (existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false, maxAge: 3600000 }));
    app.get('/{*path}', (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(dist, 'index.html')));
  } else app.get('/', (req, res) => res.status(503).send('前端尚未构建。开发请使用 npm run dev，正式启动前请运行 npm run build。'));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.too.large') return res.status(413).json({ error: '请求内容过大。', code: 'BODY_TOO_LARGE' });
    if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: 'JSON 格式无效。', code: 'INVALID_JSON' });
    if (!(error instanceof AppError)) console.error('[request-error]', error.name, error.code || 'INTERNAL_ERROR');
    if (error.status === 429 && error.details?.retryAfter) res.set('Retry-After', String(error.details.retryAfter));
    res.status(error instanceof AppError ? error.status : 500).json(errorPayload(error));
  });
  const close = async () => { clearInterval(maintenance); await chat.shutdown(); if (!options.db) await db.close(); };
  return { app, db, config, billing, payments, chat, close, recovered };
  } catch (error) {
    clearInterval(maintenance);
    if (!options.db) await db.close().catch(() => {});
    throw error;
  }
}
