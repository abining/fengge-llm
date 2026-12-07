import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { validate } from './auth.js';
import { AppError, errorPayload, fail } from './errors.js';
import { classifyTier, estimateCost, fingerprint, voiceTotal } from './billing.js';

export function createChat({ db, billing, auth, config, providers }) {
  const controllers = new Map();
  const inflight = new Set();
  let stopping = false;
  const generation = handler => async (req, res) => {
    if (stopping) fail(503, 'SERVICE_STOPPING', '服务正在重启，请稍后重试。');
    const task = handler(req, res);
    inflight.add(task);
    try { return await task; } finally { inflight.delete(task); }
  };
  const messageView = message => ({
    id: message.id, conversationId: message.conversation_id, role: message.role, content: message.content,
    status: message.status, textComplete: message.text_complete === 1,
    textCostTenths: message.text_cost_tenths, voiceCostTenths: message.voice_cost_tenths,
    voiceTier: message.voice_tier, audioKind: message.audio_kind,
    audioUrl: message.audio_kind === 'file' ? `/api/messages/${message.id}/audio` : null, createdAt: message.created_at,
  });
  const conversationView = row => ({ id: row.id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at });
  const ownedConversation = async (id, userId) => {
    const row = await db.prepare('SELECT * FROM conversations WHERE id=? AND user_id=?').get(id, userId);
    if (!row) fail(404, 'CONVERSATION_NOT_FOUND', '对话不存在。');
    return row;
  };
  const ownedMessage = async (id, userId) => {
    const row = await db.prepare('SELECT * FROM messages WHERE id=? AND user_id=?').get(id, userId);
    if (!row) fail(404, 'MESSAGE_NOT_FOUND', '消息不存在。');
    return row;
  };
  const storeAudio = async (message, result) => {
    if (result.kind === 'browser') return { kind: 'browser', filename: null, contentType: null };
    await mkdir(config.audioPath, { recursive: true, mode: 0o700 });
    const filename = `${message.id}-${randomUUID()}.audio`;
    const temporary = path.join(config.audioPath, `${filename}.tmp`);
    const destination = path.join(config.audioPath, filename);
    try {
      await writeFile(temporary, result.bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    return { kind: 'file', filename, contentType: result.contentType };
  };
  const persistAudio = async (messageId, audio, cost) => await db.prepare('UPDATE messages SET audio_kind=?,audio_path=?,audio_content_type=?,voice_cost_tenths=? WHERE id=?').run(audio.kind, audio.filename, audio.contentType, cost, messageId);
  const discardAudio = async audio => { if (audio?.filename) await unlink(path.join(config.audioPath, audio.filename)).catch(() => {}); };
  const replay = async (op, userId) => {
    if (op.status === 'running') fail(409, 'GENERATION_ACTIVE', '这个请求仍在处理中。', { operationId: op.id });
    const message = op.resource_id ? await ownedMessage(op.resource_id, userId) : null;
    if (op.status !== 'complete') fail(409, 'REQUEST_FINISHED', '这个请求已结束且未完成；请重新发送。', { status: op.status, account: await billing.account(userId) });
    return { ...(op.result_json ? JSON.parse(op.result_json) : {}), message: message ? messageView(message) : null, account: await billing.account(userId), reused: true };
  };
  const prepareChat = db.transaction(async (input, userId) => {
    await db.lockAccount(userId);
    const pricing = await billing.getPricing();
    const existing = await db.prepare('SELECT user_id FROM conversations WHERE id=?').get(input.conversationId);
    if (existing && existing.user_id !== userId) fail(404, 'CONVERSATION_NOT_FOUND', '对话不存在。');
    const assistantId = randomUUID();
    const reserved = await billing.reserve({ userId, kind: 'chat', key: input.requestId, hash: fingerprint({ conversationId: input.conversationId, text: input.text, ttsEnabled: input.ttsEnabled }), amount: estimateCost(input.text, input.ttsEnabled, pricing), resourceId: assistantId, pricing });
    if (reserved.reused) return reserved;
    const latest = await db.prepare('SELECT MAX(created_at) AS created_at FROM messages WHERE conversation_id=?').get(input.conversationId);
    const now = Math.max(Date.now(), Number(latest?.created_at || 0) + 1);
    if (!existing) await db.prepare('INSERT INTO conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(input.conversationId, userId, input.text.slice(0, 35), now, now);
    else await db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(now, input.conversationId);
    const userIdMessage = randomUUID();
    await db.prepare('INSERT INTO messages (id,conversation_id,user_id,role,content,status,text_complete,created_at) VALUES (?,?,?,?,?,?,?,?)').run(userIdMessage, input.conversationId, userId, 'user', input.text, 'complete', 1, now);
    await db.prepare('INSERT INTO messages (id,conversation_id,user_id,role,status,voice_tier,created_at,pricing_json) VALUES (?,?,?,?,?,?,?,?)').run(assistantId, input.conversationId, userId, 'assistant', 'generating', classifyTier(input.text), now + 1, JSON.stringify(pricing));
    return { ...reserved, assistantId, userMessageId: userIdMessage, pricing };
  });
  const finishChat = db.transaction(async (userId, opId, messageId, cost, audio, result, status = 'complete', error = null) => {
    await db.lockAccount(userId);
    const op = await db.prepare('SELECT * FROM operations WHERE id=?').get(opId);
    if (op?.status !== 'running') return;
    const textCost = JSON.parse(op.pricing_json).textTenths;
    if (audio) await persistAudio(messageId, audio, Math.max(0, cost - textCost));
    await db.prepare('UPDATE messages SET status=?,text_cost_tenths=? WHERE id=?').run(status === 'complete' ? 'complete' : status === 'cancelled' ? 'interrupted' : 'failed', cost >= textCost && status === 'complete' ? textCost : 0, messageId);
    await billing.settle(opId, cost, status, result, error);
  });
  const runChat = async (input, userId, prepared, emit, signal) => {
    const operation = prepared.operation;
    const pricing = prepared.pricing;
    const textCost = pricing.textTenths;
    let text = '', textReady = false, voiceError = null, audio = null;
    try {
      signal.throwIfAborted();
      const history = (await db.prepare("SELECT role,content FROM messages WHERE conversation_id=? AND status='complete' ORDER BY created_at DESC,id DESC LIMIT 20").all(input.conversationId)).reverse();
      emit('meta', { operationId: operation.id, conversationId: input.conversationId, messageId: prepared.assistantId, userMessageId: prepared.userMessageId, account: await billing.account(userId) });
      let lastSaved = 0;
      for await (const chunk of providers.chat(history, signal)) {
        signal.throwIfAborted();
        text += chunk;
        if (text.length > 12000) throw new AppError(502, 'REPLY_TOO_LONG', '回复超过允许长度，本次不会扣费。');
        emit('delta', { text: chunk });
        if (Date.now() - lastSaved > 300) {
          await db.prepare('UPDATE messages SET content=? WHERE id=?').run(text, prepared.assistantId);
          lastSaved = Date.now();
        }
      }
      if (!text.trim()) throw new AppError(502, 'EMPTY_REPLY', '回复为空，本次不会扣费。');
      signal.throwIfAborted();
      await db.prepare("UPDATE messages SET content=?,text_complete=1,status='voice_pending' WHERE id=?").run(text, prepared.assistantId);
      textReady = true;
      let cost = textCost;
      if (input.ttsEnabled) {
        try {
          const message = await ownedMessage(prepared.assistantId, userId);
          const total = voiceTotal(message, pricing);
          await billing.resizeHold(operation.id, total);
          emit('voice', { status: 'generating', totalTenths: total, account: await billing.account(userId) });
          audio = await storeAudio(message, await providers.tts(text, signal));
          signal.throwIfAborted();
          cost = total;
        } catch (error) {
          await discardAudio(audio); audio = null;
          voiceError = error instanceof AppError ? error.message : signal.aborted ? '语音已停止，仅结算文字费用。' : '语音暂时不可用，仅结算文字费用。';
        }
      }
      const result = { conversationId: input.conversationId, messageId: prepared.assistantId, voiceError, costTenths: cost };
      try {
        await finishChat.immediate(userId, operation.id, prepared.assistantId, cost, audio, result);
      } catch (error) {
        if (audio?.filename) {
          const stored = await ownedMessage(prepared.assistantId, userId).catch(() => null);
          if (stored && stored.audio_path !== audio.filename) await discardAudio(audio);
        }
        throw error;
      }
      emit('done', { ...result, message: messageView(await ownedMessage(prepared.assistantId, userId)), account: await billing.account(userId) });
    } catch (error) {
      console.error("[chat.runChat failed]", error);
      if (textReady) {
        const result = { conversationId: input.conversationId, messageId: prepared.assistantId, voiceError: '语音中断，仅结算文字费用。', costTenths: textCost };
        await finishChat.immediate(userId, operation.id, prepared.assistantId, textCost, null, result);
        emit('done', { ...result, message: messageView(await ownedMessage(prepared.assistantId, userId)), account: await billing.account(userId) });
      } else {
        const cancelled = signal.aborted;
        await finishChat.immediate(userId, operation.id, prepared.assistantId, 0, null, null, cancelled ? 'cancelled' : 'failed', cancelled ? '已停止生成' : (error instanceof AppError ? error.message : '生成失败'));
        emit('error', { ...(cancelled ? { error: '已停止生成，本次未扣费。', code: 'CANCELLED' } : errorPayload(error)), account: await billing.account(userId) });
      }
    }
  };
  const mount = app => {
    app.get('/api/chat/conversations', auth.requireUser, async (req, res) => {
      const limit = 20;
      let rows;
      if (req.query.cursor) {
        let cursor;
        try { cursor = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString()); } catch { fail(400, 'INVALID_CURSOR', '分页参数无效。'); }
        if (!Number.isSafeInteger(cursor?.time) || typeof cursor?.id !== 'string') fail(400, 'INVALID_CURSOR', '分页参数无效。');
        rows = await db.prepare('SELECT * FROM conversations WHERE user_id=? AND (updated_at<? OR (updated_at=? AND id<?)) ORDER BY updated_at DESC,id DESC LIMIT ?').all(req.user.id, cursor.time, cursor.time, cursor.id, limit + 1);
      } else rows = await db.prepare('SELECT * FROM conversations WHERE user_id=? ORDER BY updated_at DESC,id DESC LIMIT ?').all(req.user.id, limit + 1);
      const hasMore = rows.length > limit;
      const visible = rows.slice(0, limit), last = visible.at(-1);
      res.json({ conversations: visible.map(conversationView), nextCursor: hasMore ? Buffer.from(JSON.stringify({ time: last.updated_at, id: last.id })).toString('base64url') : null });
    });
    app.get('/api/chat/conversations/:id', auth.requireUser, async (req, res) => {
      const conversation = await ownedConversation(req.params.id, req.user.id);
      const messages = (await db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at,id').all(conversation.id)).map(messageView);
      const active = await db.prepare("SELECT id,resource_id FROM operations WHERE user_id=? AND status='running' AND kind='chat' AND resource_id IN (SELECT id FROM messages WHERE conversation_id=?)").get(req.user.id, conversation.id);
      res.json({ conversation: conversationView(conversation), messages, activeOperationId: active?.id || null, account: await billing.account(req.user.id) });
    });
    app.patch('/api/chat/conversations/:id', auth.requireUser, async (req, res) => {
      const input = validate(z.object({ title: z.string().trim().min(1).max(80) }), req.body);
      await ownedConversation(req.params.id, req.user.id);
      await db.prepare('UPDATE conversations SET title=?,updated_at=? WHERE id=?').run(input.title, Date.now(), req.params.id);
      res.json({ conversation: conversationView(await ownedConversation(req.params.id, req.user.id)) });
    });
    app.post('/api/chat', auth.requireUser, generation(async (req, res) => {
      const input = validate(z.object({ conversationId: z.string().uuid(), requestId: z.string().uuid(), text: z.string().trim().min(1, '请输入消息。').max(4000, '单条消息最多 4000 字。'), ttsEnabled: z.boolean().default(false) }), req.body);
      await auth.rateLimit('chat', req.user.id, config.mode === 'test' ? 300 : 60, 600000);
      const prepared = await prepareChat.immediate(input, req.user.id);
      if (prepared.reused) return res.json(await replay(prepared.operation, req.user.id));
      const controller = new AbortController();
      if (stopping) controller.abort();
      controllers.set(prepared.operation.id, { controller, userId: req.user.id });
      res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      const emit = (event, data) => { if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
      const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n'); }, 15000);
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', onClose);
      const task = runChat(input, req.user.id, prepared, emit, controller.signal);
      inflight.add(task);
      try { await task; }
      finally {
        inflight.delete(task); controllers.delete(prepared.operation.id); clearInterval(heartbeat);
        res.off('close', onClose);
        if (!res.destroyed && !res.writableEnded) res.end();
      }
    }));
    app.post('/api/operations/:id/cancel', auth.requireUser, async (req, res) => {
      const op = await db.prepare('SELECT * FROM operations WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
      if (!op) fail(404, 'OPERATION_NOT_FOUND', '请求不存在。');
      controllers.get(op.id)?.controller.abort();
      res.json({ ok: true, status: op.status });
    });
    app.post('/api/tts', auth.requireUser, generation(async (req, res) => {
      const input = validate(z.object({ messageId: z.string().uuid() }), req.body);
      await auth.rateLimit('tts', req.user.id, config.mode === 'test' ? 300 : 40, 600000);
      const prepared = await db.transaction(async () => {
        await db.lockAccount(req.user.id);
        const message = await ownedMessage(input.messageId, req.user.id);
        const pricing = JSON.parse(message.pricing_json);
        if (message.role !== 'assistant' || !message.text_complete || message.status !== 'complete' || message.text_cost_tenths !== pricing?.textTenths) fail(409, 'MESSAGE_NOT_READY', '消息尚未完成，暂时无法生成语音。');
        if (message.audio_kind) return { message, cached: true };
        const cost = Math.max(0, voiceTotal(message, pricing) - message.text_cost_tenths);
        const attempt = (await db.prepare("SELECT COUNT(*) AS n FROM operations WHERE user_id=? AND kind='tts' AND resource_id=?").get(req.user.id, message.id)).n;
        const active = await db.prepare("SELECT id FROM operations WHERE user_id=? AND kind='tts' AND resource_id=? AND status='running'").get(req.user.id, message.id);
        if (active) fail(409, 'VOICE_ACTIVE', '这段语音正在生成，请稍候。');
        const reserved = await billing.reserve({ userId: req.user.id, kind: 'tts', key: `${message.id}:${attempt}`, hash: fingerprint({ messageId: message.id }), resourceId: message.id, amount: cost, pricing });
        return { message, cost, reserved };
      }).immediate();
      let { message } = prepared;
      if (prepared.cached) return res.json({ message: messageView(message), account: await billing.account(req.user.id), cached: true });
      const { cost, reserved } = prepared;
      if (reserved.reused) return res.json(await replay(reserved.operation, req.user.id));
      const controller = new AbortController();
      if (stopping) controller.abort();
      controllers.set(reserved.operation.id, { controller, userId: req.user.id });
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', onClose);
      const task = (async () => {
        let audio = null;
        try {
          controller.signal.throwIfAborted();
          audio = await storeAudio(message, await providers.tts(message.content, controller.signal));
          controller.signal.throwIfAborted();
          await db.transaction(async () => {
            await db.lockAccount(req.user.id);
            const operation = await db.prepare('SELECT status FROM operations WHERE id=?').get(reserved.operation.id);
            if (operation?.status !== 'running') fail(409, 'OPERATION_CLOSED', '该请求已结束。');
            await persistAudio(message.id, audio, cost);
            await billing.settle(reserved.operation.id, cost, 'complete', { messageId: message.id });
          }).immediate();
          message = await ownedMessage(message.id, req.user.id);
          if (!res.destroyed) res.json({ message: messageView(message), account: await billing.account(req.user.id), cached: false });
        } catch (error) {
          if ((await db.prepare('SELECT status FROM operations WHERE id=?').get(reserved.operation.id))?.status === 'running') await discardAudio(audio);
          await billing.settle(reserved.operation.id, 0, 'failed', null, '语音未生成，已释放预留');
          if (!res.destroyed) res.status(error instanceof AppError ? error.status : 502).json({ error: error instanceof AppError ? error.message : '语音生成失败，未扣除语音费用。', code: 'TTS_FAILED', account: await billing.account(req.user.id) });
        } finally { controllers.delete(reserved.operation.id); res.off('close', onClose); }
      })();
      inflight.add(task);
      try { await task; } finally { inflight.delete(task); }
    }));
    app.get('/api/messages/:id/audio', auth.requireUser, async (req, res) => {
      const message = await ownedMessage(req.params.id, req.user.id);
      if (message.audio_kind === 'browser') return res.json({ kind: 'browser', text: message.content });
      if (message.audio_kind !== 'file' || !message.audio_path) fail(404, 'AUDIO_NOT_FOUND', '语音尚未生成。');
      res.set('Cache-Control', 'private, no-store').type(message.audio_content_type || 'audio/mpeg').sendFile(path.resolve(config.audioPath, message.audio_path));
    });
  };
  const shutdown = async () => { stopping = true; for (const { controller } of controllers.values()) controller.abort(); await Promise.allSettled([...inflight]); };
  return { mount, shutdown, messageView };
}
