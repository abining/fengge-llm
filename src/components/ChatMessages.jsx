import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Volume2, Play, Pause, Copy, Check, LoaderCircle, ArrowDown, AlertCircle } from 'lucide-react';
import { Avatar } from './Avatar.jsx';
import { points } from '../api.js';

const duration = seconds => `${Math.floor((seconds || 0) / 60)}:${String(Math.floor((seconds || 0) % 60)).padStart(2, '0')}`;
function Message({ message, voiceBusy, voiceError, playback, onVoice, onPlay, onCopy }) {
  const assistant = message.role === 'assistant';
  const [copied, setCopied] = useState(false);
  const playing = playback.id === message.id && playback.playing;
  const copy = async () => {
    try { await navigator.clipboard.writeText(message.content); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { onCopy('浏览器无法访问剪贴板，请手动选择文字复制。'); }
  };
  const ready = assistant && message.status === 'complete';
  return <article className={`message-row ${assistant ? 'assistant-row' : 'user-row'}`} data-message-id={message.id}>
    {assistant && <Avatar size={32} animated={false} />}
    <div className="message-main"><div className={`message-bubble ${assistant ? 'assistant-bubble' : 'user-bubble'}`}>
      {!message.content && assistant ? <div className="thinking"><LoaderCircle size={15} className="spin" /><span>别急，正在想怎么跟你聊…</span></div> : <div className="message-markdown"><Markdown remarkPlugins={[remarkGfm]} components={{ a: props => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{message.content}</Markdown>{message.status === 'generating' && <span className="stream-cursor" />}</div>}
      {assistant && (voiceBusy || message.status === 'voice_pending') && <div className="voice-loading"><LoaderCircle size={13} className="spin" />别急，正在开麦…</div>}
      {ready && message.audioKind && <button className={`voice-player ${playing ? 'playing' : ''}`} onClick={() => onPlay(message)} aria-label={playing ? '暂停语音' : '播放语音'}>
        {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
        <span className="waveform" aria-hidden="true">{Array.from({ length: 32 }, (_, index) => <i key={index} style={{ height: `${5 + Math.abs(Math.sin(index * 1.7 + message.content.length)) * 19}px`, animationDelay: `${index * 40}ms` }} />)}</span>
        <span>{message.audioKind === 'browser' ? '系统朗读' : duration(playback.id === message.id ? (playing ? playback.elapsed : playback.duration) : 0)}</span>
      </button>}
      {ready && !message.audioKind && !voiceBusy && <button className="manual-voice text-button" onClick={() => onVoice(message)}><Volume2 size={14} />开麦</button>}
      {voiceError && <p className="voice-error" role="status">{voiceError}</p>}
      {assistant && ['failed', 'interrupted'].includes(message.status) && <p className="message-status"><AlertCircle size={12} />{message.status === 'interrupted' ? '生成已停止，本次未扣费' : '本次生成失败，未扣费'}</p>}
    </div>{ready && <div className="message-tools"><button className="icon-button copy-button" onClick={copy} aria-label={copied ? '已复制' : '复制回复'}>{copied ? <Check size={13} /> : <Copy size={13} />}</button><span>{points(message.textCostTenths + message.voiceCostTenths)} 积分</span></div>}</div>
  </article>;
}

export function ChatMessages({ messages, loading, error, voiceBusy, voiceErrors, playback, onVoice, onPlay, onToast }) {
  const scroll = useRef(null), bottom = useRef(null), follow = useRef(true);
  const [showDown, setShowDown] = useState(false);
  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: 'end', behavior: 'instant' });
  }, [messages, voiceBusy, loading]);
  const onScroll = () => {
    const node = scroll.current;
    follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
    setShowDown(!follow.current);
  };
  return <div className="conversation-wrap"><div className="conversation-scroll" ref={scroll} onScroll={onScroll} aria-label="对话消息">
    {error && <div className="chat-error" role="alert"><AlertCircle size={16} />{error}</div>}
    {loading && !messages.length ? <div className="conversation-loading"><LoaderCircle size={18} className="spin" /><span>把刚才的话接着聊…</span></div> : messages.map(message => <Message key={message.id} message={message} voiceBusy={voiceBusy[message.id]} voiceError={voiceErrors[message.id]} playback={playback} onVoice={onVoice} onPlay={onPlay} onCopy={onToast} />)}
    <div ref={bottom} />
  </div>{showDown && <button className="scroll-down icon-button" aria-label="滚动到最新消息" onClick={() => { follow.current = true; bottom.current?.scrollIntoView({ behavior: 'smooth' }); }}><ArrowDown size={17} /></button>}</div>;
}
