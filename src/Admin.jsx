import { useEffect, useState, useRef } from 'react';
import { api, points, yuan, fullDate } from './api.js';
import { AuthDialog } from './components/AuthDialog.jsx';
import './admin.css';

const tabs = [['overview','概览'],['users','用户与积分'],['catalog','价格与套餐'],['orders','充值订单'],['ledger','积分流水'],['audit','操作审计']];
const pricingLabels = { textTenths:'文字单价',standardTenths:'标准文字＋语音总价',longBaseTenths:'长语音起价',longEstimateTenths:'长语音预留',includedChars:'长语音包含字数',extraChars:'每档额外字数',extraTenths:'每档额外积分' };
const statusLabel = value => ({paid:'已支付',pending:'待支付',creating:'创建中',cancelled:'已取消',expired:'已过期',active:'正常',disabled:'停用',user:'用户',admin:'管理员'}[value] || value);
const display = (value, key) => value === null || value === undefined ? '—' : key.endsWith('_at') ? fullDate(value) : key.includes('tenths') || ['balance_after','held_after'].includes(key) ? points(Number(value)) : key.includes('cents') ? '¥'+yuan(Number(value)) : ['status','role'].includes(key) ? statusLabel(value) : typeof value === 'object' ? JSON.stringify(value) : String(value);

export default function Admin() {
  const loadSequence = useRef(0);
  const [config,setConfig] = useState(null), [user,setUser] = useState(null), [authOpen,setAuthOpen] = useState(false);
  const [tab,setTab] = useState('overview'), [page,setPage] = useState(1), [data,setData] = useState(null), [loading,setLoading] = useState(true);
  const [error,setError] = useState(''), [notice,setNotice] = useState(''), [busy,setBusy] = useState(false);
  const [pricing,setPricing] = useState(null), [packages,setPackages] = useState([]), [reason,setReason] = useState('');
  const [adjust,setAdjust] = useState(null), [adjustPoints,setAdjustPoints] = useState(''), [adjustReason,setAdjustReason] = useState('');
  const [statusChange,setStatusChange] = useState(null), [statusReason,setStatusReason] = useState('');
  const load = async (target=tab,p=page) => {
    const sequence = ++loadSequence.current;
    setLoading(true); setError('');
    try {
      const result = await api(target==='overview'?'/api/admin/summary':target==='catalog'?'/api/admin/catalog':`/api/admin/${target}?page=${p}&limit=25`);
      if(sequence !== loadSequence.current)return;
      setData(result);
      if(target==='catalog') {setPricing(result.pricing);setPackages(result.packages);}
    } catch(e) {if(sequence===loadSequence.current){setError(e.message);setData(null);if(e.status===401)setUser(null);}}
    finally {if(sequence===loadSequence.current)setLoading(false);}
  };
  useEffect(()=>{(async()=>{try{const [c,s]=await Promise.all([api('/api/config'),api('/api/auth/session')]);setConfig(c);setUser(s.user);}catch(e){setError(e.message);}finally{setLoading(false);}})();},[]);
  useEffect(()=>{if(user?.role==='admin')load(tab,page);},[user?.id,tab,page]);
  const act = async (fn, message) => {setBusy(true);setError('');setNotice('');try{await fn();setNotice(message);await load();}catch(e){setError(e.message);}finally{setBusy(false);}};
  const saveCatalog = kind => act(async()=>{if(!reason.trim())throw new Error('请填写修改原因。');await api(`/api/admin/${kind}`,{method:'PUT',body:kind==='pricing'?{...pricing,reason}:{packages,reason}});setReason('');},'修改已保存并记录审计。');
  const columns = {
    users:[['email','邮箱'],['role','身份'],['status','状态'],['balance_tenths','余额'],['held_tenths','预留'],['created_at','注册时间']],
    orders:[['id','订单编号'],['user_id','用户编号'],['package_key','套餐'],['amount_cents','金额'],['points_tenths','积分'],['provider','支付渠道'],['status','状态'],['created_at','创建时间']],
    ledger:[['user_id','用户编号'],['kind','类型'],['delta_tenths','积分变化'],['hold_delta_tenths','预留变化'],['balance_after','余额'],['note','说明'],['created_at','时间']],
    audit:[['actor_id','操作人'],['target_id','对象'],['action','动作'],['reason','原因'],['created_at','时间']]
  };
  if(!config && loading)return <div className="admin-gate">后台加载中…</div>;
  if(!user || user.role!=='admin')return <main className="admin-gate"><span className="admin-eyebrow">运营后台</span><h1>管理你的 AI 对话业务</h1><p>{user?'当前账号没有管理员权限。请使用已授权的管理员账号。':'使用管理员邮箱和密码登录。'}</p>{error&&<p role="alert" className="form-error">{error}</p>}<button className="primary-button" onClick={()=>setAuthOpen(true)}>管理员登录</button><a href="/">返回聊天</a><AuthDialog open={authOpen} onOpenChange={setAuthOpen} config={config} onSuccess={r=>{setUser(r.user);setAuthOpen(false);}} /></main>;
  return <div className="admin-shell">
    <aside className="admin-nav"><a className="admin-brand" href="/">AI 对话<span>运营后台</span></a><nav>{tabs.map(([id,label])=><button key={id} className={id===tab?'selected':''} onClick={()=>{setTab(id);setPage(1);setError('');setNotice('');}}>{label}</button>)}</nav><div className="admin-identity"><span>{user.email}</span><button onClick={()=>act(async()=>{await api('/api/auth/logout',{method:'POST',body:{}});setUser(null);},'已退出')}>退出登录</button></div></aside>
    <main className="admin-content"><header><div><span className="admin-eyebrow">运营与账务</span><h1>{tabs.find(t=>t[0]===tab)?.[1]}</h1></div><button className="secondary-button" disabled={loading||busy} onClick={()=>load()}>刷新数据</button></header>
      {error&&<div className="admin-alert error" role="alert">{error}</div>}{notice&&<div className="admin-alert" role="status">{notice}</div>}
      {loading?<p>正在读取数据…</p>:tab==='overview'&&data?<><div className="admin-metrics"><Metric title="注册用户" value={data.users?.total||0}/><Metric title="已支付充值金额" value={'¥'+yuan(data.orders?.paidAmountCents||0)}/><Metric title="未消费积分余额" value={points(data.accounts?.balanceTenths||0)}/><Metric title="生成中预留积分" value={points(data.accounts?.heldTenths||0)}/></div><section className="admin-panel"><h2>账务口径</h2><p>充值金额、积分消费和利润是不同指标。这里展示已确认支付的充值金额；未消费积分仍是待提供服务的额度。</p><p>供应商费用请以服务商账单核对，再扣除支付手续费、服务器及创作者分成。当前页面不把充值金额称为利润。</p><p>支付状态：{config.paymentsEnabled===false?'未开通充值':config.paymentsTest?'测试支付':'已配置支付'}。语音提供方：{config.providers?.tts}。</p></section></>:null}
      {!loading&&tab==='catalog'&&pricing&&<><section className="admin-panel"><h2>对话计价 <small>版本 {pricing.version}</small></h2><p>积分字段以 0.1 积分为单位填写。新价格只影响新对话请求；已生成文字的后续语音保留原价。</p><div className="admin-fields">{Object.entries(pricingLabels).map(([key,label])=><label key={key}>{label}{key.endsWith('Tenths')?'（0.1 积分）':''}<input type="number" step="1" min="1" value={pricing[key]} onChange={e=>setPricing({...pricing,[key]:Number(e.target.value)})}/></label>)}</div><label className="admin-reason">修改原因<input value={reason} onChange={e=>setReason(e.target.value)} maxLength={500} placeholder="例如：调整语音成本后的定价"/></label><button className="primary-button" disabled={busy} onClick={()=>saveCatalog('pricing')}>保存对话价格</button></section>
      <section className="admin-panel"><h2>充值套餐</h2><p>金额单位为分，积分单位为 0.1 积分。停用套餐不会改变既有订单。</p>{packages.map((pkg,i)=><div className="admin-package" key={i}>{[['key','套餐标识'],['name','显示名称'],['amountCents','售价（分）'],['pointsTenths','积分（0.1积分）'],['description','说明']].map(([key,label])=><label key={key}>{label}<input type={['amountCents','pointsTenths'].includes(key)?'number':'text'} value={pkg[key]??''} onChange={e=>setPackages(packages.map((v,j)=>j===i?{...v,[key]:['amountCents','pointsTenths'].includes(key)?Number(e.target.value):e.target.value}:v))}/></label>)}<label className="admin-check"><input type="checkbox" checked={pkg.active!==false&&pkg.active!==0} onChange={e=>setPackages(packages.map((v,j)=>j===i?{...v,active:e.target.checked}:v))}/>启用</label></div>)}<div className="admin-actions"><button className="secondary-button" onClick={()=>setPackages([...packages,{key:'',name:'',amountCents:990,pointsTenths:600,description:'',active:true}])}>添加套餐</button><button className="primary-button" disabled={busy} onClick={()=>saveCatalog('packages')}>保存套餐（使用上方修改原因）</button></div></section></>}
      {!loading&&columns[tab]&&data&&<section className="admin-panel"><div className="admin-table-scroll"><table><thead><tr>{columns[tab].map(([key,label])=><th key={key}>{label}</th>)}{tab==='users'&&<th>操作</th>}{tab==='audit'&&<th>详情</th>}</tr></thead><tbody>{(data.items||[]).map((row,i)=><tr key={row.id||i}>{columns[tab].map(([key])=><td key={key} title={String(row[key]??'')}>{display(row[key],key)}</td>)}{tab==='users'&&<td><div className="admin-actions"><button onClick={()=>{setAdjust({...row,requestId:crypto.randomUUID()});setAdjustPoints('');setAdjustReason('');}}>调整积分</button><button disabled={row.id===user.id} onClick={()=>{setStatusChange(row);setStatusReason('');}}>{row.status==='disabled'?'启用':'停用'}</button></div></td>}{tab==='audit'&&<td><details><summary>查看变更</summary><pre>{JSON.stringify({before:row.before||row.before_json,after:row.after||row.after_json},null,2)}</pre></details></td>}</tr>)}</tbody></table>{!data.items?.length&&<p>暂无记录</p>}</div><div className="admin-pagination"><span>共 {data.total||0} 条 · 第 {page} 页</span><button disabled={page<=1} onClick={()=>setPage(page-1)}>上一页</button><button disabled={page*25>=data.total} onClick={()=>setPage(page+1)}>下一页</button></div></section>}
      {adjust&&<section className="admin-panel admin-edit"><h2>调整积分：{adjust.email||adjust.id}</h2><p>正数增加，负数扣减；不能扣减已预留积分。此次操作会留下不可修改的流水和审计。</p><label>调整积分<input type="number" step="0.1" value={adjustPoints} onChange={e=>setAdjustPoints(e.target.value)}/></label><label>原因<input value={adjustReason} onChange={e=>setAdjustReason(e.target.value)} maxLength={500}/></label><div className="admin-actions"><button className="primary-button" disabled={busy} onClick={()=>act(async()=>{const deltaTenths=Math.round(Number(adjustPoints)*10);if(!adjustPoints||!deltaTenths||!adjustReason.trim())throw new Error('请填写非零积分与调整原因。');await api(`/api/admin/users/${adjust.id}/adjustments`,{method:'POST',body:{deltaTenths,reason:adjustReason,requestId:adjust.requestId}});setAdjust(null);},'积分调整成功，已记录流水。')}>确认调整</button><button onClick={()=>setAdjust(null)}>取消</button></div></section>}
      {statusChange&&<section className="admin-panel admin-edit"><h2>{statusChange.status==='disabled'?'启用':'停用'}账号：{statusChange.email||statusChange.id}</h2><label>原因<input value={statusReason} onChange={e=>setStatusReason(e.target.value)} maxLength={500}/></label><div className="admin-actions"><button className="primary-button" disabled={busy} onClick={()=>act(async()=>{if(!statusReason.trim())throw new Error('请填写原因。');await api(`/api/admin/users/${statusChange.id}/status`,{method:'PATCH',body:{status:statusChange.status==='disabled'?'active':'disabled',reason:statusReason}});setStatusChange(null);},'账号状态已更新。')}>确认</button><button onClick={()=>setStatusChange(null)}>取消</button></div></section>}
    </main>
  </div>;
}
function Metric({title,value}) {return <section className="admin-metric"><p>{title}</p><strong>{value}</strong></section>;}
