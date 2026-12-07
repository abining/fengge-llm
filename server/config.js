import path from 'node:path';
import { randomBytes } from 'node:crypto';

const integer = (value, fallback, min, max) => {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`Invalid numeric configuration: ${value}`);
  return number;
};

export function loadConfig(env = process.env) {
  const mode = env.APP_MODE || 'demo';
  if (!['demo', 'production', 'test'].includes(mode)) throw new Error('APP_MODE must be demo, production, or test');
  const production = mode === 'production';
  const ttsProvider = env.TTS_PROVIDER || (production ? '' : 'demo');
  const port = integer(env.PORT, 4318, 1, 65535);
  const origin = env.APP_ORIGIN || `http://localhost:${port}`;
  const parsedOrigin = new URL(origin);
  if (parsedOrigin.origin !== origin || (production && parsedOrigin.protocol !== 'https:')) throw new Error('APP_ORIGIN must be a bare origin, using HTTPS in production');
  const config = {
    mode, production, port,
    host: env.HOST || '127.0.0.1',
    trustProxy: env.TRUST_PROXY || '',
    origin,
    databaseProvider: env.DATABASE_PROVIDER || (production ? 'postgres' : 'sqlite'),
    postgresHost: env.PGHOST || '127.0.0.1',
    postgresPort: integer(env.PGPORT, 5432, 1, 65535),
    postgresUser: env.PGUSER || '',
    postgresPassword: env.PGPASSWORD || '',
    postgresDatabase: env.PGDATABASE || '',
    postgresConnectionLimit: integer(env.PGPOOL_MAX, 10, 1, 100),
    postgresSsl: env.PGSSL ? env.PGSSL === 'true' : !['127.0.0.1', 'localhost', '::1'].includes(env.PGHOST || '127.0.0.1'),
    databasePath: env.DATABASE_PATH === ':memory:' ? ':memory:' : path.resolve(env.DATABASE_PATH || './data/fengge.sqlite'),
    audioPath: path.resolve(env.AUDIO_PATH || './data/audio'),
    sessionSecret: env.SESSION_SECRET || '',
    welcomeTenths: integer(env.WELCOME_CREDIT_TENTHS, 100, 0, 100000),
    chatProvider: env.CHAT_PROVIDER || (production ? '' : 'demo'),
    modelBaseUrl: (env.MODEL_BASE_URL || '').replace(/\/$/, ''),
    modelKey: env.MODEL_API_KEY || '',
    model: env.MODEL_NAME || '',
    modelTimeout: integer(env.MODEL_TIMEOUT_MS, 90000, 1000, 180000),
    modelMaxTokens: integer(env.MODEL_MAX_TOKENS, 1500, 100, 4000),
    ttsProvider,
    ttsBaseUrl: (env.TTS_BASE_URL || (ttsProvider === 'fish-audio' ? 'https://api.fish.audio/v1' : '')).replace(/\/$/, ''),
    ttsKey: env.TTS_API_KEY || '',
    ttsModel: env.TTS_MODEL || (ttsProvider === 'fish-audio' ? 's2.1-pro' : ''),
    ttsVoice: env.TTS_VOICE || '',
    emailProvider: env.EMAIL_PROVIDER || (production ? 'smtp' : 'demo'),
    smtpHost: env.SMTP_HOST || '',
    smtpPort: integer(env.SMTP_PORT, 587, 1, 65535),
    smtpSecure: env.SMTP_SECURE === 'true',
    smtpRequireTLS: production || env.SMTP_REQUIRE_TLS !== 'false',
    smtpUser: env.SMTP_USER || '',
    smtpPassword: env.SMTP_PASSWORD || '',
    smtpFrom: env.SMTP_FROM || '',
    smsProvider: env.SMS_PROVIDER || 'demo',
    smsGatewayUrl: env.SMS_GATEWAY_URL || '',
    smsGatewayToken: env.SMS_GATEWAY_TOKEN || '',
    paymentProvider: env.PAYMENT_PROVIDER || (production ? 'disabled' : 'demo'),
    stripeSecret: env.STRIPE_SECRET_KEY || '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    currency: (env.PAYMENT_CURRENCY || 'cny').toLowerCase(),
    longIncludedChars: integer(env.LONG_VOICE_INCLUDED_CHARS, 400, 100, 2000),
    longExtraChars: integer(env.LONG_VOICE_EXTRA_CHARS, 200, 50, 1000),
    longExtraTenths: integer(env.LONG_VOICE_EXTRA_TENTHS, 10, 1, 100),
  };
  if (!['demo', 'openai-compatible'].includes(config.chatProvider)) throw new Error('Invalid CHAT_PROVIDER');
  if (!['demo', 'openai-compatible', 'fish-audio'].includes(config.ttsProvider)) throw new Error('Invalid TTS_PROVIDER');
  if (config.ttsProvider === 'fish-audio' && !['s1', 's2-pro', 's2.1-pro', 's2.1-pro-free', 'drama-3', 's3-pro'].includes(config.ttsModel)) throw new Error('Invalid Fish Audio TTS_MODEL; refusing an unknown model to avoid upstream billing fallback');
  if (env.PGSSL && !['true', 'false'].includes(env.PGSSL)) throw new Error('PGSSL must be true or false');
  if (!['sqlite', 'postgres'].includes(config.databaseProvider)) throw new Error('Invalid DATABASE_PROVIDER');
  if (!['demo', 'smtp'].includes(config.emailProvider)) throw new Error('Invalid EMAIL_PROVIDER');
  if (!['demo', 'webhook'].includes(config.smsProvider)) throw new Error('Invalid SMS_PROVIDER');
  if (!['demo', 'stripe', 'disabled'].includes(config.paymentProvider)) throw new Error('Invalid PAYMENT_PROVIDER');
  if (config.currency !== 'cny') throw new Error('This price catalog is denominated in CNY; PAYMENT_CURRENCY must be cny');
  if (config.trustProxy && config.trustProxy !== 'loopback') throw new Error('TRUST_PROXY must be empty or loopback');
  if (production) {
    if (config.sessionSecret.length < 32 || config.sessionSecret.startsWith('replace-')) throw new Error('Production requires a strong SESSION_SECRET (32+ characters)');
    if ([config.chatProvider, config.ttsProvider, config.emailProvider, config.paymentProvider].includes('demo')) throw new Error('Demo integrations are forbidden in production');
    if (config.databaseProvider !== 'postgres') throw new Error('Production requires DATABASE_PROVIDER=postgres');
  } else if (!config.sessionSecret) config.sessionSecret = randomBytes(32).toString('hex');
  if (mode === 'demo' && !['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw new Error('Demo mode must bind to loopback');
  const integrationUrl = (value, name) => {
    let url;
    try { url = new URL(value); } catch { throw new Error(`${name} is required`); }
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error(`${name} is invalid`);
    if (production && url.protocol !== 'https:') throw new Error(`${name} must use HTTPS in production`);
  };
  if (config.chatProvider !== 'demo') {
    integrationUrl(config.modelBaseUrl, 'MODEL_BASE_URL');
    if (!config.modelKey || !config.model) throw new Error('MODEL_API_KEY and MODEL_NAME are required');
  }
  if (config.ttsProvider !== 'demo') {
    integrationUrl(config.ttsBaseUrl, 'TTS_BASE_URL');
    if (!config.ttsKey || !config.ttsModel || !config.ttsVoice) throw new Error('TTS_API_KEY, TTS_MODEL and TTS_VOICE are required');
  }
  if (config.databaseProvider === 'postgres' && (!config.postgresUser || !config.postgresDatabase || (production && !config.postgresPassword))) throw new Error('PostgreSQL requires PGUSER and PGDATABASE; production also requires PGPASSWORD');
  if (config.emailProvider === 'smtp') {
    if (!config.smtpHost || !config.smtpFrom || !config.smtpUser || !config.smtpPassword) throw new Error('SMTP_HOST, SMTP_FROM, SMTP_USER and SMTP_PASSWORD are required');
    if (/[\r\n]/.test(config.smtpFrom) || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(config.smtpFrom)) throw new Error('SMTP_FROM must be a plain email address');
  }
  if (config.smsProvider !== 'demo') {
    integrationUrl(config.smsGatewayUrl, 'SMS_GATEWAY_URL');
    if (!config.smsGatewayToken) throw new Error('SMS_GATEWAY_TOKEN is required');
  }
  if (config.paymentProvider === 'stripe' && (!config.stripeSecret || !config.stripeWebhookSecret)) throw new Error('Stripe secret and webhook signing secret are required');
  if (mode === 'demo' && config.paymentProvider === 'stripe' && !/^[sr]k_test_/.test(config.stripeSecret)) throw new Error('Demo mode only permits Stripe test keys');
  return config;
}

export function publicConfig(config) {
  return {
    mode: config.mode,
    demo: config.mode !== 'production',
    providers: { chat: config.chatProvider, tts: config.ttsProvider, email: config.emailProvider, payment: config.paymentProvider },
    paymentsEnabled: config.paymentProvider !== 'disabled',
    paymentsTest: config.paymentProvider === 'demo' || /^[sr]k_test_/.test(config.stripeSecret),
    pricing: { textTenths: 5, standardTenths: 30, longBaseTenths: 40, longEstimateTenths: 60, includedChars: config.longIncludedChars, extraChars: config.longExtraChars, extraTenths: config.longExtraTenths },
    welcomeTenths: config.welcomeTenths,
  };
}
