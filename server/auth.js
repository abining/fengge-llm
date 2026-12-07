import { randomBytes, randomInt, randomUUID, createHash, createHmac, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { parseCookie, stringifySetCookie } from 'cookie';
import { z } from 'zod';
import { AppError, fail } from './errors.js';

const scryptAsync = promisify(scrypt);
const sha = value => createHash('sha256').update(value).digest('hex');
export const emailSchema = z.string().trim().toLowerCase().pipe(z.string().email('请输入有效的邮箱地址。').max(254, '邮箱地址过长。'));
const passwordSchema = z.string().min(8, '密码至少需要 8 位。').max(128, '密码最多 128 位。');
const formSchema = z.object({ email: emailSchema, password: passwordSchema });
const verifiedSchema = formSchema.extend({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/, '请输入 6 位验证码。') });
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export function validate(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, 'INVALID_INPUT', result.error.issues[0]?.message || '输入有误。');
  return result.data;
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await scryptAsync(password, salt, 64);
  return `${salt}:${hash.toString('hex')}`;
}
async function verifyPassword(password, value) {
  const [salt, expected] = value.split(':');
  const actual = await scryptAsync(password, salt, 64);
  const buffer = Buffer.from(expected, 'hex');
  return buffer.length === actual.length && timingSafeEqual(buffer, actual);
}

export function createAuth({ db, config, billing, sendEmail }) {
  const cookieName = config.production ? '__Host-fengge_session' : 'fengge_session';
  const locked = sql => sql + (db.dialect === 'postgres' ? ' FOR UPDATE' : '');
  const otpHash = (id, code) => createHmac('sha256', config.sessionSecret).update(`${id}:${code}`).digest('hex');
  // immediate transactions are serialized by the database adapter, including absent rows.
  const limitTransaction = db.transaction(async (key, max, windowMs) => {
    const now = Date.now();
    const current = await db.prepare(locked('SELECT * FROM rate_limits WHERE "key"=?')).get(key);
    if (!current) {
      await db.prepare('INSERT INTO rate_limits ("key",count,resets_at) VALUES (?,1,?)').run(key, now + windowMs);
      return 0;
    }
    if (current.resets_at <= now) {
      await db.prepare('UPDATE rate_limits SET count=1,resets_at=? WHERE "key"=?').run(now + windowMs, key);
      return 0;
    }
    if (current.count >= max) return Math.ceil((current.resets_at - now) / 1000);
    await db.prepare('UPDATE rate_limits SET count=count+1 WHERE "key"=?').run(key);
    return 0;
  });
  const rateLimit = async (scope, identifier, maximum, windowMs) => {
    const retryAfter = await limitTransaction.immediate(sha(`${scope}:${identifier}`), maximum, windowMs);
    if (retryAfter) fail(429, 'RATE_LIMITED', '操作太频繁，请稍后重试。', { retryAfter });
  };
  const insertSession = async userId => {
    const token = randomBytes(32).toString('base64url');
    await db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(sha(token), userId, Date.now() + SESSION_MS, Date.now());
    return token;
  };
  const setSessionCookie = (res, token) => res.setHeader('Set-Cookie', stringifySetCookie({ name: cookieName, value: token, httpOnly: true, secure: config.production, sameSite: 'lax', path: '/', maxAge: SESSION_MS / 1000 }));
  const clearSession = res => res.setHeader('Set-Cookie', stringifySetCookie({ name: cookieName, value: '', httpOnly: true, secure: config.production, sameSite: 'lax', path: '/', maxAge: 0 }));
  const userView = user => ({ id: user.id, email: user.email || null, emailVerified: Boolean(user.email_verified_at), displayName: user.email || (user.phone?.startsWith('demo-') ? '体验用户' : '待绑定邮箱用户'), role: user.role || 'user', createdAt: user.created_at });
  const canAuthenticate = user => user?.status === 'active' && (user.email_verified_at || user.role === 'admin' || (config.mode === 'demo' && !user.email && user.phone?.startsWith('demo-')));
  const middleware = async (req, res, next) => {
    try {
      let token;
      try { token = parseCookie(req.headers.cookie || '')[cookieName]; } catch { token = null; }
      if (token) {
        const user = await db.prepare('SELECT users.id,users.phone,users.email,users.email_verified_at,users.role,users.status,users.created_at FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at>?').get(sha(token), Date.now());
        if (canAuthenticate(user)) { req.user = user; req.sessionHash = sha(token); }
      }
      next();
    } catch (error) { next(error); }
  };
  const requireUser = (req, res, next) => {
    if (!req.user) return next(new AppError(401, 'AUTH_REQUIRED', '请先登录。'));
    next();
  };
  const requireAdmin = async (req, res, next) => {
    try {
      if (!req.user) return next(new AppError(401, 'AUTH_REQUIRED', '请先登录。'));
      const current = await db.prepare('SELECT role,status FROM users WHERE id=?').get(req.user.id);
      if (current?.role !== 'admin' || current.status !== 'active') return next(new AppError(403, 'ADMIN_REQUIRED', '需要管理员权限。'));
      next();
    } catch (error) { next(error); }
  };
  const consumeOtp = async (email, purpose, id, code) => {
    const challenge = await db.prepare(locked('SELECT * FROM otp_challenges WHERE id=?')).get(id);
    if (!challenge || challenge.email !== email || challenge.purpose !== purpose || challenge.consumed_at || challenge.expires_at <= Date.now() || challenge.attempts >= 5) return '验证码已失效，请重新获取。';
    const expected = Buffer.from(challenge.code_hash, 'hex');
    const actual = Buffer.from(otpHash(id, code), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      await db.prepare('UPDATE otp_challenges SET attempts=attempts+1 WHERE id=?').run(id);
      return '验证码不正确。';
    }
    await db.prepare('UPDATE otp_challenges SET consumed_at=? WHERE id=?').run(Date.now(), id);
    return null;
  };
  const register = db.transaction(async (input, passwordHash) => {
    const otpError = await consumeOtp(input.email, 'register', input.challengeId, input.code);
    if (otpError) return { error: otpError, code: 'INVALID_OTP' };
    if (await db.prepare(locked('SELECT id FROM users WHERE email=?')).get(input.email)) return { error: '该邮箱已注册，请直接登录。', code: 'ACCOUNT_EXISTS' };
    const user = { id: randomUUID(), email: input.email, created_at: Date.now(), role: 'user', status: 'active' };
    user.email_verified_at = user.created_at;
    await db.prepare('INSERT INTO users (id,email,password_hash,created_at,email_verified_at,role,status) VALUES (?,?,?,?,?,?,?)').run(user.id, user.email, passwordHash, user.created_at, user.created_at, user.role, user.status);
    await db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(user.id);
    if (config.welcomeTenths > 0) await billing.credit(user.id, config.welcomeTenths, user.id, 'welcome', config.mode === 'demo' ? '新用户测试积分' : '新用户赠送积分');
    return { user, token: await insertSession(user.id) };
  });
  const resetPassword = db.transaction(async (input, passwordHash) => {
    const otpError = await consumeOtp(input.email, 'reset', input.challengeId, input.code);
    if (otpError) return { error: otpError };
    const user = await db.prepare(locked('SELECT id,email_verified_at,role,status FROM users WHERE email=?')).get(input.email);
    if (user?.status === 'active' && (user.email_verified_at || user.role === 'admin')) {
      await db.prepare('UPDATE users SET password_hash=?,email_verified_at=? WHERE id=?').run(passwordHash, user.email_verified_at || Date.now(), user.id);
      await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    }
    return { ok: true };
  });
  const mount = app => {
    app.get('/api/auth/session', (req, res) => res.json({ user: req.user ? userView(req.user) : null }));
    if (config.mode === 'demo') app.post('/api/auth/demo', async (req, res) => {
      await rateLimit('demo-account', req.ip, 12, 3600000);
      if (req.user) return res.json({ user: userView(req.user), account: await billing.account(req.user.id) });
      const user = { id: randomUUID(), phone: `demo-${randomUUID()}`, email: null, role: 'user', status: 'active', created_at: Date.now() };
      const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
      const token = await db.transaction(async () => {
        await db.prepare('INSERT INTO users (id,phone,password_hash,created_at,role,status) VALUES (?,?,?,?,?,?)').run(user.id, user.phone, passwordHash, user.created_at, user.role, user.status);
        await db.prepare('INSERT INTO accounts (user_id) VALUES (?)').run(user.id);
        if (config.welcomeTenths > 0) await billing.credit(user.id, config.welcomeTenths, user.id, 'welcome', '新用户测试积分');
        return insertSession(user.id);
      }).immediate();
      setSessionCookie(res, token);
      res.status(201).json({ user: userView(user), account: await billing.account(user.id) });
    });
    app.post('/api/auth/otp', async (req, res) => {
      const input = validate(z.object({ email: emailSchema, purpose: z.enum(['register', 'reset']) }), req.body);
      await rateLimit('otp-ip', req.ip, config.mode === 'test' ? 100 : 12, 3600000);
      await rateLimit('otp-email-hour', input.email, 5, 3600000);
      await rateLimit('otp-email-cooldown', input.email, 1, config.mode === 'test' ? 1 : 60000);
      const challengeId = randomUUID(), code = String(randomInt(100000, 1000000)), now = Date.now();
      await db.transaction(async () => {
        await db.prepare('UPDATE otp_challenges SET consumed_at=? WHERE email=? AND purpose=? AND consumed_at IS NULL').run(now, input.email, input.purpose);
        await db.prepare('INSERT INTO otp_challenges (id,email,purpose,code_hash,expires_at,created_at) VALUES (?,?,?,?,?,?)').run(challengeId, input.email, input.purpose, otpHash(challengeId, code), now + 300000, now);
      }).immediate();
      try { await sendEmail({ email: input.email, code, purpose: input.purpose }); }
      catch {
        await db.prepare('UPDATE otp_challenges SET consumed_at=? WHERE id=?').run(Date.now(), challengeId);
        fail(502, 'EMAIL_FAILED', '验证码邮件发送失败，请稍后再试。');
      }
      res.json({ challengeId, expiresIn: 300, retryAfter: 60, ...(config.emailProvider === 'demo' && !config.production ? { demoCode: code } : {}) });
    });
    app.post('/api/auth/register', async (req, res) => {
      const input = validate(verifiedSchema, req.body);
      await rateLimit('register', req.ip, config.mode === 'test' ? 100 : 20, 3600000);
      const result = await register.immediate(input, await hashPassword(input.password));
      if (result.error) fail(400, result.code, result.error);
      setSessionCookie(res, result.token);
      res.status(201).json({ user: userView(result.user), account: await billing.account(result.user.id) });
    });
    app.post('/api/auth/login', async (req, res) => {
      const input = validate(formSchema, req.body);
      await rateLimit('login-ip', req.ip, config.mode === 'test' ? 200 : 50, 900000);
      await rateLimit('login-email', input.email, 15, 900000);
      const user = await db.prepare('SELECT * FROM users WHERE email=?').get(input.email);
      const candidate = user?.password_hash || `${'0'.repeat(32)}:${'0'.repeat(128)}`;
      const valid = await verifyPassword(input.password, candidate);
      const result = await db.transaction(async () => {
        const current = user ? await db.prepare(locked('SELECT * FROM users WHERE id=?')).get(user.id) : null;
        if (!valid || !canAuthenticate(current) || current.password_hash !== candidate) return null;
        return { user: current, token: await insertSession(current.id) };
      }).immediate();
      if (!result) fail(401, 'INVALID_CREDENTIALS', '邮箱或密码不正确。');
      setSessionCookie(res, result.token);
      res.json({ user: userView(result.user), account: await billing.account(result.user.id) });
    });
    app.post('/api/auth/reset-password', async (req, res) => {
      const input = validate(verifiedSchema, req.body);
      await rateLimit('reset', req.ip, config.mode === 'test' ? 100 : 20, 3600000);
      const result = await resetPassword.immediate(input, await hashPassword(input.password));
      if (result.error) fail(400, 'INVALID_OTP', result.error);
      clearSession(res);
      res.json({ ok: true });
    });
    app.post('/api/auth/logout', async (req, res) => {
      if (req.sessionHash) await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.sessionHash);
      clearSession(res);
      res.json({ ok: true });
    });
  };
  return { middleware, requireUser, requireAdmin, rateLimit, mount, userView };
}
