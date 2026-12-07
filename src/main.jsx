import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import Admin from './Admin.jsx';
import './styles.css';

class ErrorBoundary extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div className="boot-screen"><h1>页面遇到了一点问题</h1><p>已保存的对话和余额仍在服务器中。</p><button className="primary-button" onClick={() => window.location.reload()}>刷新页面</button></div> : this.props.children; }
}
createRoot(document.getElementById('root')).render(<ErrorBoundary>{window.location.pathname.startsWith('/admin') ? <Admin /> : <App />}</ErrorBoundary>);
if ('serviceWorker' in navigator && import.meta.env.PROD) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
