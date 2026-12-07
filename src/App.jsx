import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Menu, LogIn, Volume2, VolumeX, Info, LoaderCircle, X, Check, CircleAlert, RefreshCw, Download } from 'lucide-react';
import { api, points, streamChat } from './api.js';
import { Avatar } from './components/Avatar.jsx';
import { AuthDialog } from './components/AuthDialog.jsx';
import { Modal } from './components/Modal.jsx';
import { Wallet, RecordsDialog } from './components/Wallet.jsx';
import { Sidebar } from './components/Sidebar.jsx';
import { Checkout } from './components/Checkout.jsx';
import { Composer } from './components/Composer.jsx';
import { usePlayback } from './usePlayback.js';

const SUGGESTIONS = ['给我讲讲光模块吧', '我刚毕业，感觉很迷茫，不知道未来该准备什么。', '遇到感情困扰怎么办？', '我最近投资亏损，能给我一些建议吗？'];
const ChatMessages = lazy(() => import('./components/ChatMessages.jsx').then(module => ({ default: module.ChatMessages })));
const routeNow = () => window.location.pathname + window.location.search;
const conversationFrom = route => /^\/chat\/([0-9a-f-]{36})$/i.exec(route.split('?')[0])?.[1] || null;
const preference = () => { try { return localStorage.getItem('fengge-replica:auto-voice') === 'true'; } catch { return false; } };

export default function App() {
  const [route, setRoute] = useState(routeNow), routeRef = useRef(route);
  const [config, setConfig] = useState(null), [user, setUser] = useState(null), userRef = useRef(null);
  const [initializing, setInitializing] = useState(true), [bootError, setBootError] = useState('');
  const [account, setAccount] = useState(null), [input, setInput] = useState('');
  const [messages, setMessages] = useState([]), [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [chatError, setChatError] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false), [authOpen, setAuthOpen] = useState(false), [walletOpen, setWalletOpen] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false), [recordsTab, setRecordsTab] = useState('ledger');
  const [aboutOpen, setAboutOpen] = useState(false), [installOpen, setInstallOpen] = useState(false), [installEvent, setInstallEvent] = useState(null);
  const [rename, setRename] = useState(null), [renameTitle, setRenameTitle] = useState(''), [renameBusy, setRenameBusy] = useState(false);
  const [history, setHistory] = useState([]), [cursor, setCursor] = useState(null), [historyLoading, setHistoryLoading] = useState(false), [historyError, setHistoryError] = useState('');
  const [autoVoice, setAutoVoice] = useState(preference), [online, setOnline] = useState(navigator.onLine);
  const [voiceBusy, setVoiceBusy] = useState({}), [voiceErrors, setVoiceErrors] = useState({});
  const [toast, setToast] = useState(''), toastTimer = useRef(null);
  const pendingText = useRef(''), live = useRef(null), loadVersion = useRef(0), voiceRequests = useRef(new Map());
  const notify = useCallback(text => { setToast(text); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 4500); }, []);
  const playback = usePlayback(notify);
  const conversationId = conversationFrom(route);
  const checkoutId = /^\/checkout\/([0-9a-f-]{36})$/i.exec(route.split('?')[0])?.[1];
  const isReturn = route.startsWith('/payment/return');
  const returnId = isReturn ? new URLSearchParams(route.split('?')[1]).get('order') : null;
  const isCheckout = !!(checkoutId || returnId);
  const updateUser = next => { userRef.current = next; setUser(next); };
  const navigate = useCallback(path => { window.history.pushState({}, '', path); routeRef.current = path; setRoute(path); }, []);

  const refreshHistory = useCallback(async (append = false, nextCursor = null) => {
    if (!userRef.current) return;
    const identity = userRef.current.id;
    setHistoryLoading(true); setHistoryError('');
    try {
      const result = await api(`/api/chat/conversations${append && nextCursor ? `?cursor=${encodeURIComponent(nextCursor)}` : ''}`);
      if (userRef.current?.id !== identity) return;
      setHistory(current => append ? [...current, ...result.conversations.filter(item => !current.some(old => old.id === item.id))] : result.conversations); setCursor(result.nextCursor);
    } catch (error) { if (userRef.current?.id === identity) setHistoryError(error.message); }
    finally { setHistoryLoading(false); }
  }, []);
  const refreshAccount = useCallback(async () => {
    if (!userRef.current) return;
    const identity = userRef.current.id;
    try { const result = await api('/api/credits'); if (userRef.current?.id === identity) setAccount(result.account); }
    catch (error) { if (error.status === 401 && userRef.current?.id === identity) { updateUser(null); setAccount(null); } }
  }, []);
  const boot = useCallback(async () => {
    setInitializing(true); setBootError('');
    try {
      const [configuration, session] = await Promise.all([api('/api/config'), api('/api/auth/session')]);
      setConfig(configuration); updateUser(session.user);
      if (session.user) { await Promise.all([refreshAccount(), refreshHistory()]); }
    } catch (error) { setBootError(error.message); }
    finally { setInitializing(false); }
  }, [refreshAccount, refreshHistory]);
  useEffect(() => { boot(); }, [boot]);
  useEffect(() => {
    const pop = () => { routeRef.current = routeNow(); setRoute(routeNow()); if (live.current && live.current.conversationId !== conversationFrom(routeNow())) live.current.controller.abort(); for (const controller of voiceRequests.current.values()) controller.abort(); voiceRequests.current.clear(); playback.stop(); };
    const connected = () => { setOnline(true); refreshAccount(); };
    const disconnected = () => setOnline(false);
    const install = event => { event.preventDefault(); setInstallEvent(event); };
    window.addEventListener('popstate', pop); window.addEventListener('online', connected); window.addEventListener('offline', disconnected); window.addEventListener('beforeinstallprompt', install);
    return () => { window.removeEventListener('popstate', pop); window.removeEventListener('online', connected); window.removeEventListener('offline', disconnected); window.removeEventListener('beforeinstallprompt', install); clearTimeout(toastTimer.current); };
  }, [playback.stop, refreshAccount]);
  useEffect(() => { try { localStorage.setItem('fengge-replica:auto-voice', String(autoVoice)); } catch {} }, [autoVoice]);
  useEffect(() => {
    if (!user || initializing) return;
    const focus = () => refreshAccount();
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [user, initializing, refreshAccount]);

  const loadConversation = useCallback(async (id, silent = false) => {
    if (!userRef.current || conversationFrom(routeRef.current) !== id) return;
    const version = ++loadVersion.current, identity = userRef.current.id;
    if (!silent) setLoading(true);
    try {
      const result = await api(`/api/chat/conversations/${id}`);
      if (version !== loadVersion.current || userRef.current?.id !== identity || conversationFrom(routeRef.current) !== id) return;
      setMessages(result.messages); setAccount(result.account); if (!silent) setChatError('');
      if (result.activeOperationId && !live.current) setChatError('上一条回复仍在服务器处理中，请稍后刷新查看。');
    } catch (error) {
      if (version !== loadVersion.current || userRef.current?.id !== identity || conversationFrom(routeRef.current) !== id) return;
      setChatError(error.message);
      if (error.status === 401) { updateUser(null); setAuthOpen(true); }
    } finally { if (version === loadVersion.current) setLoading(false); }
  }, []);
  useEffect(() => {
    loadVersion.current += 1;
    if (!conversationId) { setMessages([]); setChatError(''); setLoading(false); return; }
    if (initializing) return;
    if (!user) { setMessages([]); setAuthOpen(true); return; }
    if (live.current?.conversationId !== conversationId) { setMessages([]); loadConversation(conversationId); }
  }, [conversationId, user?.id, initializing, loadConversation]);
  const stop = useCallback(async () => {
    const current = live.current;
    if (!current) return;
    if (current.operationId) await api(`/api/operations/${current.operationId}/cancel`, { method: 'POST', body: {} }).catch(() => {});
    current.controller.abort();
    if (current.promise) await current.promise;
  }, []);
  const cancelVoiceRequests = useCallback(() => { for (const controller of voiceRequests.current.values()) controller.abort(); voiceRequests.current.clear(); }, []);
  const newChat = useCallback(async () => { await stop(); cancelVoiceRequests(); playback.stop(); pendingText.current = ''; setSidebarOpen(false); setInput(''); setChatError(''); setVoiceErrors({}); navigate('/'); }, [stop, navigate, playback.stop, cancelVoiceRequests]);
  useEffect(() => {
    const keyboard = event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); newChat(); } };
    window.addEventListener('keydown', keyboard); return () => window.removeEventListener('keydown', keyboard);
  }, [newChat]);

  const send = async (text, authenticatedUser = userRef.current) => {
    text = text.trim();
    if (!text || live.current || loading || !online) return;
    if (!authenticatedUser) { pendingText.current = text; setInput(text); setAuthOpen(true); return; }
    const id = conversationFrom(routeRef.current) || crypto.randomUUID();
    const controller = new AbortController(), temporaryUser = crypto.randomUUID(), temporaryAssistant = crypto.randomUUID();
    const request = { conversationId: id, requestId: crypto.randomUUID(), text, ttsEnabled: autoVoice };
    const record = { conversationId: id, controller, operationId: null, promise: null };
    live.current = record;
    let assistantId = temporaryAssistant;
    setBusy(true); setChatError(''); setInput(''); setSidebarOpen(false); playback.stop();
    setMessages(previous => [...(conversationFrom(routeRef.current) === id ? previous : []), { id: temporaryUser, role: 'user', content: text, status: 'complete' }, { id: temporaryAssistant, role: 'assistant', content: '', status: 'generating', textCostTenths: 0, voiceCostTenths: 0 }]);
    if (conversationFrom(routeRef.current) !== id) navigate(`/chat/${id}`);
    const task = (async () => {
      try {
        await streamChat(request, (event, data) => {
          if (data.account && userRef.current?.id === authenticatedUser.id) setAccount(data.account);
          if (userRef.current?.id !== authenticatedUser.id || conversationFrom(routeRef.current) !== id) return;
          if (event === 'meta') {
            record.operationId = data.operationId; assistantId = data.messageId;
            setMessages(previous => previous.map(message => message.id === temporaryUser ? { ...message, id: data.userMessageId } : message.id === temporaryAssistant ? { ...message, id: data.messageId } : message));
          } else if (event === 'delta') setMessages(previous => previous.map(message => message.id === assistantId ? { ...message, content: message.content + data.text } : message));
          else if (event === 'voice') setMessages(previous => previous.map(message => message.id === assistantId ? { ...message, status: 'voice_pending' } : message));
          else if (event === 'done') {
            setMessages(previous => previous.map(message => message.id === assistantId ? data.message : message));
            if (data.voiceError) setVoiceErrors(previous => ({ ...previous, [data.message.id]: data.voiceError }));
            if (autoVoice && data.message?.audioKind) playback.play(data.message);
          } else if (event === 'error') setChatError(data.error);
        }, controller.signal);
      } catch (error) {
        if (error.name !== 'AbortError') {
          if (conversationFrom(routeRef.current) === id) setChatError(error.message);
          if (error.status === 402) { setWalletOpen(true); setInput(text); }
          if (error.status === 401) { updateUser(null); pendingText.current = text; setInput(text); setAuthOpen(true); }
        }
      } finally {
        if (live.current === record) { live.current = null; setBusy(false); }
        if (userRef.current?.id === authenticatedUser.id) {
          await Promise.all([loadConversation(id, true), refreshAccount(), refreshHistory()]);
        }
      }
    })();
    record.promise = task;
    await task;
  };
  const authSuccess = result => {
    updateUser(result.user); setAccount(result.account); setAuthOpen(false); refreshHistory();
    const text = pendingText.current; pendingText.current = '';
    if (text) send(text, result.user);
    else notify(`欢迎，${result.user.email}。有问题，尽管问。`);
  };
  const logout = async () => {
    await stop(); cancelVoiceRequests(); playback.stop();
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); updateUser(null); setAccount(null); setMessages([]); setHistory([]); setCursor(null); setSidebarOpen(false); setWalletOpen(false); setRecordsOpen(false); setInput(''); pendingText.current = ''; navigate('/'); }
    catch (error) { notify(error.message); }
  };
  const selectConversation = async id => { await stop(); cancelVoiceRequests(); playback.stop(); setSidebarOpen(false); setInput(''); setVoiceErrors({}); navigate(`/chat/${id}`); };
  const requestVoice = async message => {
    if (voiceBusy[message.id]) return;
    const id = conversationId, identity = userRef.current?.id;
    const controller = new AbortController(); voiceRequests.current.set(message.id, controller);
    setVoiceBusy(previous => ({ ...previous, [message.id]: true })); setVoiceErrors(previous => ({ ...previous, [message.id]: '' }));
    try {
      const result = await api('/api/tts', { method: 'POST', body: { messageId: message.id }, signal: controller.signal });
      if (userRef.current?.id !== identity) return;
      setAccount(result.account);
      if (conversationFrom(routeRef.current) === id) { setMessages(previous => previous.map(item => item.id === message.id ? result.message : item)); playback.play(result.message); }
    } catch (error) { if (userRef.current?.id === identity && error.name !== 'AbortError') { setVoiceErrors(previous => ({ ...previous, [message.id]: error.message })); if (error.status === 402) setWalletOpen(true); await refreshAccount(); } }
    finally { voiceRequests.current.delete(message.id); setVoiceBusy(previous => ({ ...previous, [message.id]: false })); }
  };
  const checkout = async result => {
    await stop(); cancelVoiceRequests(); playback.stop();
    if (result.checkoutUrl?.startsWith('/checkout/')) navigate(result.checkoutUrl);
    else if (result.checkoutUrl?.startsWith('https://checkout.stripe.com/')) window.location.assign(result.checkoutUrl);
    else notify('支付链接不可用，请在充值记录中重试。');
  };
  const install = async () => {
    if (installEvent) { await installEvent.prompt(); await installEvent.userChoice; setInstallEvent(null); }
    else setInstallOpen(true);
  };
  const renameSubmit = async event => {
    event.preventDefault(); setRenameBusy(true);
    try { await api(`/api/chat/conversations/${rename.id}`, { method: 'PATCH', body: { title: renameTitle } }); setRename(null); refreshHistory(); }
    catch (error) { notify(error.message); }
    finally { setRenameBusy(false); }
  };

  if (initializing) return <div className="boot-screen"><Avatar size={56} /><LoaderCircle className="spin" size={18} /><p>把世界聊明白一点</p></div>;
  if (bootError || !config) return <div className="boot-screen"><CircleAlert size={30} /><h1>暂时连接不上服务</h1><p>{bootError}</p><button className="secondary-button" onClick={boot}><RefreshCw size={16} />重新连接</button></div>;
  return <>
    <div className="app-shell"><header className="app-header"><button className="icon-button menu-button" aria-label="打开历史对话" onClick={() => setSidebarOpen(true)}><Menu size={18} /></button><button className="identity-badge" onClick={() => setAboutOpen(true)}>{config.mode === 'demo' ? '本地演示' : 'AI 模拟'}<span>· 非本人</span></button><div className="header-actions">{user ? <><Wallet account={account} config={config} open={walletOpen} setOpen={setWalletOpen} onCheckout={checkout} onRecords={tab => { setRecordsTab(tab); setRecordsOpen(true); }} /><button className={`voice-toggle ${autoVoice ? 'enabled' : ''}`} aria-label={autoVoice ? '关闭自动语音' : '打开自动语音'} aria-pressed={autoVoice} disabled={busy} onClick={() => setAutoVoice(!autoVoice)}>{autoVoice ? <Volume2 size={16} /> : <VolumeX size={16} />}<span>{autoVoice ? '自动' : '手动'}</span></button></> : <button className="login-trigger" aria-label="登录" onClick={() => setAuthOpen(true)}>登录<LogIn size={17} /></button>}</div></header>
      {isCheckout ? user ? <Checkout key={checkoutId || returnId} orderId={checkoutId || returnId} config={config} isReturn={isReturn} onBack={() => { navigate('/'); refreshAccount(); }} onAccount={next => { if (userRef.current?.id === user.id) setAccount(next); }} /> : <div className="sign-in-required"><Avatar size={64} /><h2>登录后查看充值订单</h2><button className="primary-button" onClick={() => setAuthOpen(true)}>登录</button></div> : <>
        {!conversationId && !messages.length ? <main className="welcome"><div className="welcome-stack"><Avatar size={86} /><h1>解答世间万物</h1><div className="suggestions">{SUGGESTIONS.map(suggestion => <button key={suggestion} onClick={() => send(suggestion)} disabled={!online || busy}>{suggestion}</button>)}</div></div></main> : <Suspense fallback={<div className="conversation-loading"><LoaderCircle className="spin" size={18} />正在打开对话…</div>}><ChatMessages messages={messages} loading={loading} error={chatError} voiceBusy={voiceBusy} voiceErrors={voiceErrors} playback={playback.state} onVoice={requestVoice} onPlay={playback.play} onToast={notify} /></Suspense>}
        <Composer input={input} setInput={setInput} onSend={send} busy={busy} onStop={stop} online={online} autoVoice={autoVoice} authenticated={!!user} pricing={config.pricing} />
      </>}
    </div>
    <Sidebar open={sidebarOpen} setOpen={setSidebarOpen} user={user} conversations={history} activeId={conversationId} historyLoading={historyLoading} historyError={historyError} hasMore={!!cursor} onLoadMore={() => refreshHistory(true, cursor)} onSelect={selectConversation} onNew={newChat} onLogin={() => { setSidebarOpen(false); setAuthOpen(true); }} onLogout={logout} onInstall={install} onRename={conversation => { setRename(conversation); setRenameTitle(conversation.title); }} />
    <AuthDialog open={authOpen} onOpenChange={open => { setAuthOpen(open); if (!open) pendingText.current = ''; }} onSuccess={authSuccess} config={config} />
    <RecordsDialog key={user?.id || 'anonymous'} open={recordsOpen} onOpenChange={setRecordsOpen} tab={recordsTab} setTab={setRecordsTab} onCheckout={checkout} />
    <Modal open={aboutOpen} onOpenChange={setAboutOpen} title="关于这段对话" description="这是一个独立构建的 AI 人物聊天演示。"><div className="about-content"><Avatar size={64} /><p>角色呈现直率、幽默、热爱旅行的聊天风格。回复由 AI 生成，<strong>这是虚构的 AI 角色，不代表任何真实人物或机构。</strong></p>{config.mode === 'demo' && <div className="demo-details"><strong>当前为本地演示</strong><ul><li>文字：{config.providers.chat === 'demo' ? '预设演示回复，用于验证聊天与计费流程' : '已配置的模型服务'}</li><li>语音：{config.providers.tts === 'demo' ? '浏览器系统朗读' : '已配置的语音合成服务'}</li><li>充值：{config.providers.payment === 'demo' ? '模拟支付，仅测试积分' : '已配置的支付平台'}</li><li>一键体验账号仅通过当前浏览器会话保留；需要密码登录可注册邮箱账号。</li></ul></div>}<p className="muted">别把一段聊天当作投资、医疗或法律决定的唯一依据。</p></div></Modal>
    <Modal open={installOpen} onOpenChange={setInstallOpen} title="随时，接着聊" description="将应用添加到桌面，下次打开更方便。"><div className="install-content"><div className="install-icon"><Download size={28} /></div><p><strong>iPhone / iPad：</strong>在 Safari 点击分享，再选择“添加到主屏幕”。</p><p><strong>Chrome / Edge：</strong>打开浏览器菜单，选择“安装应用”或“将网页另存为应用”。</p><p className="muted">安装入口由浏览器决定；当前没有出现安装提示时，仍可收藏本页面。</p></div></Modal>
    <Modal open={!!rename} onOpenChange={open => { if (!open) setRename(null); }} title="重命名对话"><form onSubmit={renameSubmit} className="rename-form"><input aria-label="对话名称" value={renameTitle} onChange={event => setRenameTitle(event.target.value)} maxLength={80} required autoFocus /><button className="primary-button" disabled={renameBusy}>{renameBusy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}保存</button></form></Modal>
    {toast && <div className="toast" role="status"><Info size={16} /><span>{toast}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setToast('')}><X size={14} /></button></div>}
  </>;
}
