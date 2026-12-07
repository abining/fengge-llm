import { useEffect, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Coins, X, LoaderCircle, ArrowUpRight, History, ReceiptText, LockKeyhole, RefreshCw } from 'lucide-react';
import { api, points, yuan, fullDate } from '../api.js';
import { Modal } from './Modal.jsx';

export function Wallet({ account, config, open, setOpen, onCheckout, onRecords }) {
  const [busy, setBusy] = useState(null), [error, setError] = useState('');
  const [retry, setRetry] = useState(null);
  const buy = async packageKey => {
    if (busy || config.paymentsEnabled === false) return;
    setBusy(packageKey); setError('');
    const requestId = retry?.packageKey === packageKey ? retry.requestId : crypto.randomUUID();
    try {
      const result = await api('/api/credits/recharge', { method: 'POST', body: { packageKey, requestId } });
      setRetry(null); setOpen(false); onCheckout(result);
    } catch (error) { setRetry(error.code === 'ORDER_EXPIRED' ? null : { packageKey, requestId }); setError(error.message); }
    finally { setBusy(null); }
  };
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><button className="wallet-trigger" aria-label="查看积分"><Coins size={17} /><span>{account ? points(account.availableTenths) : '…'}</span></button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="wallet-popover" align="end" sideOffset={10} collisionPadding={10}>
      <div className="wallet-top"><div><div className="small-label">积分余额</div><div className="balance-number">{account ? points(account.availableTenths) : '…'}<span>积分</span></div>{account?.heldTenths > 0 && <p className="muted tiny"><LockKeyhole size={11} />预留 {points(account.heldTenths)} 积分，完成后结算</p>}</div><Popover.Close className="icon-button" aria-label="关闭积分面板"><X size={17} /></Popover.Close></div>
      <div className="support-note"><strong>想多聊两句，就支持一下</strong><p>语音生成需要更多成本。也可以用手动语音，需要听的时候再点播放，更省积分。</p></div>
      {config.paymentsEnabled === false && <p className="demo-note">充值暂未开放；已有积分仍可正常使用。</p>}
      <div className="package-list">{config.packages.map(pkg => <button className={`package-button ${pkg.key === 'pro' ? 'recommended' : ''}`} key={pkg.key} onClick={() => buy(pkg.key)} disabled={!!busy || config.paymentsEnabled === false}>
        <span className="package-copy"><span className="package-name">{pkg.name}{pkg.promoLabel && <span className="package-badge">{pkg.promoLabel}</span>}</span><span className="package-description">¥{yuan(pkg.amountCents)} · {pkg.description}</span></span><span className="package-points">{busy === pkg.key ? <LoaderCircle className="spin" size={16} /> : `${points(pkg.pointsTenths)} 积分`}</span>
      </button>)}</div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="pricing-note"><strong>积分说明</strong><p>纯文字 {points(config.pricing.textTenths)} 积分，标准语音对话 {points(config.pricing.standardTenths)} 积分。</p><p>长语音 {points(config.pricing.longBaseTenths)} 积分起，预留 {points(config.pricing.longEstimateTenths)} 积分；超出 {config.pricing.includedChars} 字，每 {config.pricing.extraChars} 字加 {points(config.pricing.extraTenths)} 积分。</p><p>充值成功自动到账，重复播放不重复扣费。</p>{config.paymentsTest && <p className="demo-note">测试环境：充值和消费均为测试积分。</p>}</div>
      <div className="wallet-footer"><button className="text-button" onClick={() => { setOpen(false); onRecords('ledger'); }}><History size={13} />积分明细</button><button className="text-button" onClick={() => { setOpen(false); onRecords('orders'); }}><ReceiptText size={13} />充值记录</button></div>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

const orderLabels = { creating: '创建中', pending: '待支付', paid: '已支付', cancelled: '已取消', expired: '已过期' };
export function RecordsDialog({ open, onOpenChange, tab, setTab, onCheckout }) {
  const [entries, setEntries] = useState([]), [orders, setOrders] = useState([]), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const refresh = async () => {
    setBusy(true); setError('');
    try { const [ledger, orderData] = await Promise.all([api('/api/credits/ledger'), api('/api/orders')]); setEntries(ledger.entries); setOrders(orderData.orders); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  };
  useEffect(() => { if (open) refresh(); }, [open]);
  return <Modal open={open} onOpenChange={onOpenChange} title="我的账单" description="每一笔积分，都有迹可循。" className="records-modal">
    <div className="records-toolbar"><div className="tab-list"><button className={tab === 'ledger' ? 'active' : ''} onClick={() => setTab('ledger')}>积分明细</button><button className={tab === 'orders' ? 'active' : ''} onClick={() => setTab('orders')}>充值记录</button></div><button className="icon-button" aria-label="刷新账单" onClick={refresh} disabled={busy}><RefreshCw size={16} className={busy ? 'spin' : ''} /></button></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="records-list">{busy && !entries.length && !orders.length ? <div className="empty-records"><LoaderCircle className="spin" />正在加载…</div> : tab === 'ledger' ? entries.length ? entries.map(entry => <div className="record-row" key={entry.id}><div><strong>{entry.note}</strong><span>{fullDate(entry.createdAt)}</span></div><div className="record-amount"><strong className={entry.deltaTenths > 0 ? 'positive' : ''}>{entry.deltaTenths > 0 ? '+' : ''}{points(entry.deltaTenths)}</strong><span>余额 {points(entry.balanceAfter)}</span></div></div>) : <div className="empty-records"><History size={28} /><p>还没有积分记录</p></div> : orders.length ? orders.map(order => <div className="record-row" key={order.id}><div><strong>充值 {points(order.pointsTenths)} 积分</strong><span>{fullDate(order.createdAt)} · {orderLabels[order.status]}</span></div><div className="record-amount"><strong>¥{yuan(order.amountCents)}</strong>{order.status === 'pending' && <button className="text-button" onClick={() => { onOpenChange(false); onCheckout({ order, checkoutUrl: order.checkoutUrl }); }}>继续支付<ArrowUpRight size={12} /></button>}</div></div>) : <div className="empty-records"><ReceiptText size={28} /><p>还没有充值记录</p></div>}</div>
  </Modal>;
}
