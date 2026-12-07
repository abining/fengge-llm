import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, SquarePen, LogOut, Download, LoaderCircle, MessageCircle, Pencil } from 'lucide-react';
import { Avatar } from './Avatar.jsx';
import { shortDate } from '../api.js';

export function Sidebar({ open, setOpen, user, conversations, activeId, historyLoading, historyError, hasMore, onLoadMore, onSelect, onNew, onLogin, onLogout, onInstall, onRename }) {
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal>
    <Dialog.Overlay className="sidebar-overlay" />
    <Dialog.Content className="sidebar" aria-describedby="sidebar-description">
      <div className="sidebar-heading"><Avatar size={28} animated={false} /><Dialog.Title>解答世间万物</Dialog.Title><Dialog.Close className="icon-button" aria-label="关闭侧边栏"><X size={18} /></Dialog.Close></div>
      <p id="sidebar-description" className="sr-only">查看历史对话或开启新的对话</p>
      <button className="new-chat-button" onClick={onNew}><SquarePen size={16} />开启新对话<span>⌘ K</span></button>
      <div className="history-area">{!user ? <p className="history-placeholder">登录后可以查看历史对话。</p> : <><div className="history-heading">历史对话</div>{historyError && <p className="form-error">{historyError}</p>}{!conversations.length && !historyLoading && <div className="no-history"><MessageCircle size={26} /><p>暂无历史对话</p><span>从一个问题开始吧</span></div>}<div className="history-list">{conversations.map(conversation => <div className={`history-item ${activeId === conversation.id ? 'selected' : ''}`} key={conversation.id}><button className="history-select" onClick={() => onSelect(conversation.id)}><span>{conversation.title}</span><time>{shortDate(conversation.updatedAt)}</time></button><button className="history-rename icon-button" aria-label={`重命名对话：${conversation.title}`} onClick={() => onRename(conversation)}><Pencil size={12} /></button></div>)}</div>{historyLoading && <div className="history-loading"><LoaderCircle className="spin" size={14} />历史对话加载中…</div>}{hasMore && <button className="load-more text-button" disabled={historyLoading} onClick={onLoadMore}>加载更多</button>}</>}</div>
      <div className="sidebar-bottom">{user?.role === 'admin' && <a className="sidebar-action" href="/admin">运营后台</a>}<button className="sidebar-action" onClick={onInstall}><Download size={16} />安装到桌面</button>{user ? <div className="sidebar-user"><span className="user-initial">{(user.displayName || user.email || '用户').slice(0, 1).toUpperCase()}</span><span>{user.displayName || user.email || '用户'}</span><button className="icon-button" aria-label="退出登录" onClick={onLogout}><LogOut size={16} /></button></div> : <button className="sidebar-action" onClick={onLogin}><LogOut size={16} />登录</button>}<p className="sidebar-disclosure">AI 模拟人物 · 非本人提供的服务</p></div>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
