import {createContext,useCallback,useContext,useEffect,lazy,Suspense,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Smartphone,X,Wifi,ShieldCheck} from 'lucide-react';
import {nameOf} from '../services/core';
import './PhoneLink.css';

type Rights={approve:boolean;write:boolean;amend:boolean;member:string|null};
type Device={id:string;check?:string;until:number;ip:string;rights?:Rights};
type Share={cooldown:number;addresses?:{name:string;address:string}[];task?:string;title?:string;
  url?:string;code?:string;pinUntil?:number;until?:number;fingerprint?:string;
  devices?:Device[];members?:{id:string;name:string}[]};
type Panel={data:Share;busy:boolean;send:(action:string,fields?:Record<string,unknown>)=>void};
const context=createContext<Panel|null>(null);
const time=(ms:number)=>new Date(ms).toLocaleTimeString('zh-CN',{hour12:false});
const remaining=(until:number)=>Math.max(0,Math.ceil((until-Date.now())/1000));
const Qr=lazy(()=>import('./PairingQr'));

function Access({device:d}:{device:Device}){
  const {data,busy,send}=useContext(context)!;
  const [approve,setApprove]=useState(false),[write,setWrite]=useState(false);
  const [amend,setAmend]=useState(false),[member,setMember]=useState('');
  const rights=d.rights;
  const revoke=()=>send('revoke',{id:d.id});
  if(rights)return <div className="ph-row ph-device"><Smartphone size={20}/>
    <div><strong>{d.ip}</strong>
    <small>{['进度与 Diff',rights.approve&&'审批',rights.write&&'写入',rights.amend&&'补充要求',
      rights.member&&('新需求给 '+nameOf(rights.member))].filter(Boolean).join(' · ')}</small></div>
    <button disabled={busy} onClick={revoke}>撤销</button></div>;
  return <section className="ph-device">
    <div className="ph-row"><strong>核对手机上的数字</strong><b>{d.check}</b></div>
    <small>{d.ip}　·　请在 {time(d.until)} 前确认。数字不一致请拒绝。</small>
    <p>默认只读，可查看需求、进度、用量和文件差异。审批执行会消耗成员额度。</p>
    <label><input type="checkbox" checked={approve} onChange={e=>{setApprove(e.target.checked);setWrite(false)}}/>审批计划与交付，可拒绝</label>
    {approve&&<label><input type="checkbox" checked={write} onChange={e=>setWrite(e.target.checked)}/>允许确认写入项目文件</label>}
    <label><input type="checkbox" checked={amend} onChange={e=>setAmend(e.target.checked)}/>允许补充要求，重新提交计划</label>
    <label>新需求<select aria-label="新需求成员" value={member} onChange={e=>setMember(e.target.value)}>
      <option value="">不允许新建任务</option>
      {data.members?.map(m=><option value={m.id} key={m.id}>{m.name}</option>)}</select></label>
    {member&&<small>同项目单人文字任务，每次配对最多 8 条，每条确认后调用 1 次，会使用成员额度。</small>}
    <div className="ph-row"><button disabled={busy} onClick={revoke}>拒绝配对</button>
      <button className="ph-action" disabled={busy} onClick={()=>send('allow',{id:d.id,check:d.check,approve,write,amend,member})}>
        {approve||amend||member?'按所选权限连接':'仅查看进度与 Diff'}</button></div>
  </section>;
}

function Devices(){
  const {data,busy,send}=useContext(context)!;
  const pending=data.devices?.filter(d=>d.check)??[],online=data.devices?.filter(d=>d.rights)??[];
  return <>
    {pending.map(d=><Access device={d} key={d.id}/>)}
    {online.map(d=><Access device={d} key={d.id}/>)}
    {data.code&&data.pinUntil?<div className="ph-code">
      <Suspense fallback={<span role="status">正在生成二维码…</span>}>
        <Qr value={data.url+'/#'+data.code}/>
      </Suspense>
      <div><strong>用手机相机扫码</strong>
        <small>也可以打开下方网址，输入一次性配对码</small>
        <b>{data.code}</b><small>剩余 {remaining(data.pinUntil)} 秒</small>
      </div></div>:!pending.length&&<button disabled={busy||online.length>=4||!!remaining(data.cooldown)}
        onClick={()=>send('renew')}>{remaining(data.cooldown)?'冷却 '+remaining(data.cooldown)+' 秒':'生成新配对码'}</button>}
  </>;
}

export function PhoneLink({task}:{task?:{id:string;title:string}}){
  const api=window.desktopAPI?.phone;
  const dialog=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [data,setData]=useState<Share>({cooldown:0}),[address,setAddress]=useState(''),[hours,setHours]=useState(4);
  const version=useRef(0);
  const send=useCallback(async(action:string,fields:Record<string,unknown>={})=>{
    if(!api)return;
    const call=++version.current;
    if(action!=='status'){setBusy(true);setError('')}
    try{
      const next=await api({action,...fields}) as Share;
      if(call===version.current)setData(next);
    }catch(err){if(call===version.current)setError((err as Error).message)}
    finally{if(action!=='status')setBusy(false)}
  },[api]);
  useEffect(()=>{
    if(!api||busy)return;
    let disposed=false,timer=0;
    async function poll(){
      await send('status');
      if(!disposed&&(open||data.url))timer=window.setTimeout(poll,open?1000:3000);
    }
    void poll();
    return ()=>{disposed=true;window.clearTimeout(timer)};
  },[open,busy,send,api,data.url]);
  if(!api)return null;
  const pending=data.devices?.some(d=>d.check);
  const chosen=data.addresses?.find(a=>a.address===address)?.address??data.addresses?.[0]?.address;
  return <>
    <button className={'ph-trigger'+(data.url?' on':'')} onClick={()=>{setOpen(true);setError('');dialog.current?.showModal()}}>
      <Smartphone size={14}/>{pending?'确认配对':data.url?'共享中 · '+data.devices?.length:'手机协作'}</button>
    {createPortal(<dialog className="ph-link" ref={dialog} aria-label="手机协作" onClose={()=>setOpen(false)}>
      <div className="ph-row"><h2><Smartphone size={19}/>手机协作</h2>
        <button aria-label="关闭面板" onClick={()=>dialog.current?.close()}><X size={16}/></button></div>
      {error&&<p role="alert">{error}</p>}
      {open&&(data.url?<><div className="ph-row"><strong>{data.title}</strong>
        <button className="ph-stop" disabled={busy} onClick={()=>send('stop')}>全部断开并关闭</button></div>
        <small><Wifi size={13}/> {data.url}　·　共享至 {time(data.until!)}</small>
        <context.Provider value={{data,busy,send}}><Devices/></context.Provider>
        <details><summary>手机若提示证书不受信任，请先核对指纹</summary>
          <p>本次连接使用自签名证书。请在手机浏览器中比对 SHA-256 指纹，无法核对时请勿继续。</p>
          <code>{data.fingerprint}</code></details>
        <small>关闭面板后继续共享。撤销会停止后续访问，已经批准的任务继续执行。</small></>:
        !task?<p>请先从侧栏打开一个协作任务。</p>:<>
          <strong>{task.title}</strong><p>在同一局域网打开手机浏览器。只共享这个任务和该设备后来创建的任务。</p>
          <label>网卡<select aria-label="共享网卡" value={chosen??''} onChange={e=>setAddress(e.target.value)}>
            {data.addresses?.map(a=><option key={a.address} value={a.address}>{a.name} · {a.address}</option>)}</select></label>
          {!chosen&&<small>未找到可用的局域网 IPv4 地址，请检查 Wi-Fi 或专用网络。</small>}
          <label>共享时长<select aria-label="共享时长" value={hours} onChange={e=>setHours(+e.target.value)}>
            {[1,4,8].map(n=><option key={n} value={n}>{n} 小时</option>)}</select></label>
          <p><ShieldCheck size={15}/> 仅在可信网络开启。配对后需在这台电脑核对数字，逐台设置权限。退出 Neko 自动关闭。</p>
          <button className="ph-action" disabled={!chosen||busy||!!remaining(data.cooldown)} onClick={()=>send('start',{task:task.id,address:chosen,hours})}>
            {remaining(data.cooldown)?'冷却 '+remaining(data.cooldown)+' 秒':busy?'正在开启…':'开启局域网共享'}</button></>)}
    </dialog>,document.body)}
  </>;
}
