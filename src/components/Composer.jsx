import { useEffect, useRef } from 'react';
import { points } from '../api.js';
import { ArrowUp, Square, WifiOff } from 'lucide-react';

export function Composer({ input, setInput, onSend, busy, onStop, online, autoVoice, authenticated, pricing }) {
  const field = useRef(null);
  useEffect(() => {
    if (!field.current) return;
    field.current.style.height = '24px';
    field.current.style.height = `${Math.min(120, field.current.scrollHeight)}px`;
  }, [input]);
  const submit = event => { event.preventDefault(); if (!busy && input.trim() && online) onSend(input); };
  const long = input.trim().length >= 180 || /详细|展开|长文|完整|深入|系统地|逐步|全流程|多说一点|讲清楚/.test(input);
  return <form className="composer" onSubmit={submit}>
    {!online ? <div className="composer-hint offline"><WifiOff size={12} />网络已断开，恢复连接后可继续。</div> : authenticated && input.trim() && <div className="composer-hint">{autoVoice ? long ? `长语音预留 ${points(pricing.longEstimateTenths)} 积分，按实际长度结算` : `文字＋语音预计 ${points(pricing.standardTenths)} 积分` : `纯文字 ${points(pricing.textTenths)} 积分 / 轮`}</div>}
    <div className="composer-box"><textarea ref={field} value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!busy && input.trim() && online) onSend(input); } }} placeholder="有问题，尽管问" aria-label="输入消息" maxLength={4000} rows={1} />{busy ? <button className="send-button stop-button" aria-label="停止生成" type="button" onClick={onStop}><Square size={13} fill="currentColor" /></button> : <button className="send-button" aria-label="发送消息" disabled={!input.trim() || !online} type="submit"><ArrowUp size={18} /></button>}</div>
    {input.length > 3500 && <span className="character-count">{input.length} / 4000</span>}
  </form>;
}
