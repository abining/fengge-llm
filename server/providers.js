import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from './errors.js';
import { PERSONA_PROMPT, demoResponse } from './persona.js';

export function createProviders(config) {
  async function* chat(messages, signal) {
    if (config.chatProvider === 'demo') {
      const response = demoResponse(messages.at(-1)?.content || '', messages.slice(0, -1));
      const chars = [...response];
      for (let index = 0; index < chars.length; index += 5) {
        await delay(config.mode === 'test' ? 1 : 18, undefined, { signal });
        yield chars.slice(index, index + 5).join('');
      }
      return;
    }
    const upstreamSignal = AbortSignal.any([signal, AbortSignal.timeout(config.modelTimeout)]);
    const response = await fetch(`${config.modelBaseUrl}/chat/completions`, {
      method: 'POST', signal: upstreamSignal,
      headers: { Authorization: `Bearer ${config.modelKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model, stream: true, max_tokens: config.modelMaxTokens, temperature: 0.85, messages: [{ role: 'system', content: PERSONA_PROMPT }, ...messages] }),
    });
    if (!response.ok || !response.body) throw new AppError(502, 'MODEL_UNAVAILABLE', `模型服务暂时不可用（${response.status}），本次不会扣费。`);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) throw new AppError(502, 'MODEL_PROTOCOL', '模型服务未返回流式回复，本次不会扣费。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '', finished = false, yielded = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        if (buffer.length > 200000) throw new AppError(502, 'MODEL_PROTOCOL', '模型返回了无法解析的数据。');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const payload = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!payload) continue;
          if (payload.trim() === '[DONE]') { finished = true; continue; }
          let event;
          try { event = JSON.parse(payload); } catch { throw new AppError(502, 'MODEL_PROTOCOL', '模型返回的数据格式异常。'); }
          if (event.error) throw new AppError(502, 'MODEL_FAILED', '模型生成失败，本次不会扣费。');
          const choice = event.choices?.[0];
          if (choice?.finish_reason) finished = true;
          const text = choice?.delta?.content;
          if (typeof text === 'string' && text) { yielded = true; yield text; }
        }
      }
      if (!finished || !yielded) throw new AppError(502, 'MODEL_INTERRUPTED', '模型回复中断或为空，本次不会扣费。');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function tts(text, signal) {
    if (config.ttsProvider === 'demo') {
      await delay(config.mode === 'test' ? 1 : 250, undefined, { signal });
      return { kind: 'browser', contentType: null, bytes: null };
    }
    const fishAudio = config.ttsProvider === 'fish-audio';
    const response = await fetch(`${config.ttsBaseUrl}${fishAudio ? '/tts' : '/audio/speech'}`, {
      method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { Authorization: `Bearer ${config.ttsKey}`, 'Content-Type': 'application/json', ...(fishAudio ? { model: config.ttsModel } : {}) },
      body: JSON.stringify(fishAudio
        ? { text, reference_id: config.ttsVoice, format: 'mp3', latency: 'normal' }
        : { model: config.ttsModel, voice: config.ttsVoice, input: text, response_format: 'mp3' }),
    });
    if (!response.ok || !response.body) throw new AppError(502, 'TTS_FAILED', '语音生成失败，语音费用已退回。');
    const contentType = response.headers.get('content-type')?.split(';')[0] || '';
    if (!['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg', 'application/octet-stream'].includes(contentType)) throw new AppError(502, 'TTS_PROTOCOL', '语音服务未返回有效音频，语音费用已退回。');
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 10 * 1024 * 1024) throw new AppError(502, 'TTS_TOO_LARGE', '语音文件过大，语音费用已退回。');
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (!size) throw new AppError(502, 'TTS_EMPTY', '语音内容为空，语音费用已退回。');
    const bytes = Buffer.concat(chunks);
    const wav = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE';
    const ogg = bytes.subarray(0, 4).toString() === 'OggS';
    const mp3 = bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    if (!wav && !ogg && !mp3) throw new AppError(502, 'TTS_INVALID_AUDIO', '语音服务返回的文件无效，语音费用已退回。');
    return { kind: 'file', contentType: wav ? 'audio/wav' : ogg ? 'audio/ogg' : 'audio/mpeg', bytes };
  }

  async function sendSms({ phone, code, purpose }) {
    if (config.smsProvider === 'demo') return;
    const response = await fetch(config.smsGatewayUrl, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${config.smsGatewayToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: `+86${phone}`, code, purpose, expiresIn: 300 }),
    });
    if (!response.ok) throw new Error('SMS gateway failed');
    const result = await response.json();
    if (result.ok !== true) throw new Error('SMS gateway did not acknowledge delivery');
  }
  return { chat, tts, sendSms };
}
