import { useCallback, useEffect, useRef, useState } from 'react';

const empty = { id: null, playing: false, elapsed: 0, duration: 0 };
const spokenText = text => text.replace(/```[\s\S]*?```/g, '代码内容请查看文字。').replace(/[#*_>`]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
export function usePlayback(onError) {
  const [state, setState] = useState(empty);
  const current = useRef(empty), audio = useRef(null), utterance = useRef(null);
  const set = value => { current.current = typeof value === 'function' ? value(current.current) : value; setState(current.current); };
  const stop = useCallback(() => {
    if (audio.current) { audio.current.pause(); audio.current.src = ''; audio.current = null; }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    utterance.current = null;
    set(empty);
  }, []);
  const play = useCallback(async message => {
    if (current.current.id === message.id) {
      const active = current.current.playing;
      if (message.audioKind === 'browser' && utterance.current) {
        if (active) window.speechSynthesis.pause(); else window.speechSynthesis.resume();
        set(previous => ({ ...previous, playing: !active })); return;
      }
      if (audio.current) {
        if (active) audio.current.pause(); else await audio.current.play().catch(() => onError('浏览器暂时无法播放，请再点一次播放按钮。'));
        return;
      }
    }
    stop();
    if (message.audioKind === 'browser') {
      if (!('speechSynthesis' in window)) { onError('当前浏览器不支持系统朗读；接入 TTS 后可播放生成的音频。'); return; }
      const speech = new SpeechSynthesisUtterance(spokenText(message.content));
      speech.lang = 'zh-CN'; speech.rate = 1.08;
      const voice = window.speechSynthesis.getVoices().find(item => /zh[-_]CN|zh-CN|cmn/i.test(item.lang));
      if (voice) speech.voice = voice;
      speech.onend = () => { if (current.current.id === message.id) { utterance.current = null; set(empty); } };
      speech.onerror = event => { if (!['canceled', 'interrupted'].includes(event.error) && current.current.id === message.id) { set(empty); utterance.current = null; onError('系统朗读暂时不可用，请检查浏览器语音支持。'); } };
      utterance.current = speech; set({ id: message.id, playing: true, elapsed: 0, duration: 0 });
      window.speechSynthesis.speak(speech);
    } else if (message.audioUrl) {
      const element = new Audio(message.audioUrl);
      audio.current = element;
      set({ id: message.id, playing: false, elapsed: 0, duration: 0 });
      element.onloadedmetadata = () => { if (audio.current === element) set(previous => ({ ...previous, duration: Number.isFinite(element.duration) ? element.duration : 0 })); };
      element.ontimeupdate = () => { if (audio.current === element) set(previous => ({ ...previous, elapsed: element.currentTime })); };
      element.onplay = () => { if (audio.current === element) set(previous => ({ ...previous, playing: true })); };
      element.onpause = () => { if (audio.current === element) set(previous => ({ ...previous, playing: false })); };
      element.onended = () => { if (audio.current === element) set(previous => ({ ...previous, playing: false, elapsed: 0 })); };
      element.onerror = () => { if (audio.current === element) { stop(); onError('音频加载失败，请刷新后重试。'); } };
      await element.play().catch(() => onError('浏览器限制了自动播放，请点播放按钮开始。'));
    }
  }, [stop, onError]);
  useEffect(() => stop, [stop]);
  return { state, play, stop };
}
