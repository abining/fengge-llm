import { useEffect, useState } from 'react';
import { Check, ArrowLeft, ShieldCheck, LoaderCircle, Clock3, CircleX, RefreshCw, Coins } from 'lucide-react';
import { api, points, yuan } from '../api.js';

export function Checkout({ orderId, config, onBack, onAccount, isReturn = false }) {
  const [order, setOrder] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(true), [pollCount, setPollCount] = useState(0);
  const refresh = async () => {
    setRefreshing(true);
    try { const result = await api(`/api/orders/${orderId}`); setOrder(result.order); onAccount(result.account); setError(''); return result.order; }
    catch (error) { setError(error.message); }
    finally { setRefreshing(false); }
  };
  useEffect(() => { setOrder(null); setPollCount(0); refresh(); }, [orderId]);
  useEffect(() => {
    if (!isReturn || !order || !['pending', 'creating'].includes(order.status) || pollCount >= 30) return;
    const timer = setTimeout(async () => { await refresh(); setPollCount(count => count + 1); }, 2000);
    return () => clearTimeout(timer);
  }, [isReturn, order?.status, pollCount]);
  const pay = async () => {
    setBusy(true); setError('');
    try { const result = await api(`/api/orders/${order.id}/demo-pay`, { method: 'POST', body: {} }); setOrder(result.order); onAccount(result.account); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  };
  const cancel = async () => {
    setBusy(true);
    try { const result = await api(`/api/orders/${order.id}/cancel`, { method: 'POST', body: {} }); setOrder(result.order); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  };
  const paid = order?.status === 'paid', closed = ['cancelled', 'expired'].includes(order?.status);
  return <div className="checkout-page"><button className="checkout-back text-button" onClick={onBack}><ArrowLeft size={16} />返回对话</button>
    <div className="checkout-card">
      <div className={`checkout-symbol ${paid ? 'success' : closed ? 'closed' : ''}`}>{paid ? <Check size={30} /> : closed ? <CircleX size={30} /> : <Coins size={30} />}</div>
      <h1>{paid ? '充值成功' : closed ? order.status === 'expired' ? '订单已过期' : '订单已取消' : '给下一段对话，加点续航'}</h1>
      <p className="checkout-description">{paid ? `${points(order.pointsTenths)} 积分已经到账，继续聊聊吧。` : closed ? order.provider === 'demo' ? '没有扣款，也没有增加积分。你可以重新选择套餐。' : '订单已关闭；如已完成付款，请刷新结果或联系运营方核对。' : config.providers.payment === 'demo' ? '本地测试收银台 · 不会产生真实扣款' : config.paymentsTest ? '支付平台测试模式 · 不会产生真实扣款' : '积分到账以支付平台确认结果为准。'}</p>
      {!order && refreshing && <div className="checkout-loading"><LoaderCircle size={22} className="spin" />正在读取订单…</div>}
      {order && <><div className="checkout-amount">¥{yuan(order.amountCents)}</div><div className="checkout-details"><div><span>充值积分</span><strong>{points(order.pointsTenths)} 积分</strong></div><div><span>支付状态</span><strong className={paid ? 'positive' : ''}>{({ paid: '已到账', pending: '等待支付', creating: '正在创建', expired: '已过期', cancelled: '已取消' })[order.status]}</strong></div><div><span>订单编号</span><code title={order.id}>{order.id.slice(0, 8)}…{order.id.slice(-6)}</code></div></div>
        {paid || closed ? <button className="primary-button full-width" onClick={onBack}>{paid ? '继续对话' : '返回选择套餐'}</button> : order.provider === 'demo' ? <><div className="checkout-demo-notice"><ShieldCheck size={17} /><span>此按钮仅用于演示支付回调和积分到账。不会请求银行卡、微信或支付宝付款。</span></div><button className="primary-button full-width" onClick={pay} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}模拟支付成功</button><button className="text-button center-button" onClick={cancel} disabled={busy}>取消订单</button></> : <><div className="payment-pending"><Clock3 size={16} />{refreshing ? '正在确认支付结果…' : '等待支付平台确认'}</div>{order.checkoutUrl && <button className="primary-button full-width" onClick={() => window.location.assign(order.checkoutUrl)}>前往支付</button>}<button className="secondary-button full-width" onClick={refresh} disabled={refreshing}><RefreshCw size={15} className={refreshing ? 'spin' : ''} />刷新支付结果</button></>}
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <p className="checkout-footnote">订单重复确认只会入账一次。</p>
    </div>
  </div>;
}
