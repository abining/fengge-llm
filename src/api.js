export class ApiError extends Error {
  constructor(message, status, code, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

export async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || '请求失败，请稍后重试。', response.status, data.code, data.details);
  return data;
}

export async function streamChat(body, onEvent, signal) {
  const response = await fetch('/api/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new ApiError(error.error || '发送失败，请重试。', response.status, error.code, error.details);
  }
  if (response.headers.get('content-type')?.includes('application/json')) {
    onEvent('done', await response.json());
    return;
  }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '', terminal = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const part = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const lines = part.split('\n');
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (event && data) {
          if (['done', 'error'].includes(event)) terminal = true;
          onEvent(event, JSON.parse(data));
        }
      }
    }
    if (!terminal) throw new ApiError('连接中断，正在恢复对话状态。', 0, 'STREAM_INTERRUPTED');
  } finally { reader.releaseLock(); }
}

export const points = tenths => ((tenths || 0) / 10).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
export const yuan = cents => ((cents || 0) / 100).toFixed(2).replace(/0$/, '');
export const shortDate = value => new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
export const fullDate = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
