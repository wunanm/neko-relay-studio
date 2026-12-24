import { billing } from './billing.mjs';
export function fishMode(input) {
  return ['auto','direct','harness','switch'].includes(input?.fishMode)?input.fishMode:
    input?.directBailian===true?'direct':'auto';
}
export function fishRoute(mode, direct, harness, report, balance=billing) {
  return async req=>{
    const signal=req.signal;
    signal.throwIfAborted();
    if(req.proxyPort&&mode==='direct')throw Error('指定代理时无法百炼直连');
    const reading=['auto','switch'].includes(mode)&&!req.proxyPort?await balance(true).catch(()=>null):null;
    const coupons=reading&&'eligible' in reading?reading.eligible:reading?.coupons;
    signal.throwIfAborted();
    if((mode==='switch'&&coupons==null&&!req.proxyPort)||(mode==='auto'&&(req.proxyPort||!(coupons>0))))throw Error(req.proxyPort?'代理模式请明确选择 DSH':'已暂停 · '+(coupons===0?'有效券余额为零':'无法确认代金券余额')+'，两条通道均可能扣费');
    const useHarness=req.proxyPort||mode==='harness'||(mode==='switch'&&coupons===0);
    if(useHarness&&req.images?.length)throw Error('DSH 客户端无法接收图片，请选择直连或 OCR。两条通道共用百炼计费');
    const note=['auto','switch'].includes(mode)&&!req.proxyPort?(coupons===0?' · 有效券已用完，仍使用百炼，可能产生现金费用':coupons==null?' · 未查到券余额':' · 有效券余额 ¥'+coupons):'';
    await report((useHarness?'DSH 客户端':'百炼直连')+note);
    if(!useHarness)return direct(req);
    let partial=false;
    try{
      return await harness({...req,onDelta:req.onDelta?event=>{
        if(event.textDelta)partial=true;
        req.onDelta(event);
      }:undefined});
    }catch(e){
      signal.throwIfAborted();
      if(req.proxyPort||partial||!/ENOENT|未找到 Windows DeepSeek|DSH 事件解析失败|DSH 无有效输出|百炼未返回最终答复|客户端启动失败/i.test(e.message))throw e;
      await report('DSH 未返回正文，切换百炼直连一次');
      return direct(req);
    }
  };
}
