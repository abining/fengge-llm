import { useEffect, useState } from 'react';
import { Eye, EyeOff, LoaderCircle, Sparkles } from 'lucide-react';
import { Modal } from './Modal.jsx';
import { api } from '../api.js';

export function AuthDialog({ open, onOpenChange, onSuccess, config }) {
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState(null);
  const [visible, setVisible] = useState(false);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const isVerify = mode !== 'login';
  const title = { login: '登录', register: '注册', reset: '重置密码' }[mode];
  useEffect(() => {
    if (!countdown) return;
    const timer = setTimeout(() => setCountdown(countdown - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);
  useEffect(() => { if (!open) { setMode('login'); setError(''); setNotice(''); setPassword(''); setConfirm(''); setCode(''); setChallenge(null); setVisible(false); setConfirmVisible(false); } }, [open]);
  const switchMode = next => { setMode(next); setError(''); setNotice(''); setChallenge(null); setCode(''); setPassword(''); setConfirm(''); };
  const sendCode = async () => {
    setError(''); setNotice(''); setSending(true);
    const normalizedEmail = email.trim().toLowerCase();
    try {
      const result = await api('/api/auth/otp', { method: 'POST', body: { email: normalizedEmail, purpose: mode === 'reset' ? 'reset' : 'register' } });
      setChallenge({ ...result, email: normalizedEmail, purpose: mode }); setCountdown(result.retryAfter);
      setNotice(result.demoCode ? `本地测试验证码：${result.demoCode}（5 分钟内有效）` : '验证码已发送，请查收邮件。');
    } catch (error) { setError(error.message); if (error.details?.retryAfter) setCountdown(error.details.retryAfter); }
    finally { setSending(false); }
  };
  const submit = async event => {
    event.preventDefault(); setError(''); setBusy(true);
    try {
      if (isVerify && password !== confirm) throw new Error('两次输入的密码不一致。');
      if (isVerify && (!challenge || challenge.email !== email.trim().toLowerCase() || challenge.purpose !== mode)) throw new Error('请先获取当前邮箱的验证码。');
      const result = await api(`/api/auth/${mode === 'reset' ? 'reset-password' : mode}`, { method: 'POST', body: { email: email.trim().toLowerCase(), password, ...(isVerify ? { code, challengeId: challenge.challengeId } : {}) } });
      if (mode === 'reset') { switchMode('login'); setNotice('密码已重置，请使用新密码登录。'); }
      else onSuccess(result);
    } catch (error) { setError(error.message); }
    finally { setBusy(false); }
  };
  const demo = async () => {
    setBusy(true); setError('');
    try { onSuccess(await api('/api/auth/demo', { method: 'POST', body: {} })); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  };
  return <Modal open={open} onOpenChange={onOpenChange} title={title} description={mode === 'login' ? '输入邮箱和密码，登录开始你的对话。' : mode === 'register' ? '验证邮箱并设置密码，创建账号后开始你的对话。' : '输入邮箱并完成验证码校验，设置新的登录密码。'} className="auth-modal">
    <form onSubmit={submit} className="auth-form">
      <div className="auth-fields">
        <input aria-label="邮箱" autoComplete="email" inputMode="email" type="email" maxLength={254} value={email} onChange={event => { setEmail(event.target.value); setChallenge(null); }} placeholder="请输入邮箱" disabled={busy} required />
        {isVerify && <div className="field-with-action"><input aria-label="验证码" autoComplete="one-time-code" inputMode="numeric" value={code} onChange={event => setCode(event.target.value)} placeholder="请输入验证码" maxLength={6} disabled={busy} required /><button type="button" className="text-button code-button" onClick={sendCode} disabled={busy || sending || countdown > 0}>{sending ? <LoaderCircle size={16} className="spin" /> : countdown ? `${countdown}s 后重发` : '发送验证码'}</button></div>}
        <div className="field-with-action"><input aria-label={mode === 'reset' ? '新密码' : '密码'} type={visible ? 'text' : 'password'} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={event => setPassword(event.target.value)} placeholder={mode === 'reset' ? '请输入新密码' : '请输入密码'} minLength={8} maxLength={128} disabled={busy} required /><button type="button" className="icon-button" aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(!visible)}>{visible ? <EyeOff size={20} /> : <Eye size={20} />}</button></div>
        {isVerify && <div className="field-with-action"><input aria-label="确认密码" type={confirmVisible ? 'text' : 'password'} autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} placeholder="请再次输入密码" minLength={8} disabled={busy} required /><button type="button" className="icon-button" aria-label={confirmVisible ? '隐藏确认密码' : '显示确认密码'} onClick={() => setConfirmVisible(!confirmVisible)}>{confirmVisible ? <EyeOff size={20} /> : <Eye size={20} />}</button></div>}
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {mode === 'login' && <div className="auth-links"><button type="button" className="text-button" onClick={() => switchMode('reset')}>忘记密码</button><button type="button" className="text-button" onClick={() => switchMode('register')}>立即注册</button></div>}
      <button className="primary-button full-width" disabled={busy} type="submit">{busy && <LoaderCircle className="spin" size={16} />}{busy ? '处理中…' : title}</button>
      {isVerify && <button className="text-button center-button" type="button" onClick={() => switchMode('login')} disabled={busy}>返回登录</button>}
      {config?.mode === 'demo' && <div className="auth-demo">{config?.providers?.email === 'demo' && <p>本地演示不会发送真实邮件。测试验证码会显示在这里。</p>}{mode === 'login' && <button type="button" className="secondary-button full-width" onClick={demo} disabled={busy}><Sparkles size={15} />一键体验</button>}</div>}
    </form>
  </Modal>;
}
