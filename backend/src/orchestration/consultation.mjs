import {randomUUID} from 'node:crypto';
import {budgetIssue} from './dailyBudget.mjs';

const conflict=message=>Object.assign(Error(message),{status:409});

// Both desktop IPC and the HTTP route use this projection. Never include raw
// terminal rows, file bodies, tool responses, credentials or agent reasoning.
export function collaborationRecords(state) {
  const rows=[];
  for(const c of state.invocations??[]){
    const note=[c.nodeId,c.status,c.publicSummary].filter(Boolean).join(' · ');
    rows.push({at:c.endedAt??c.startedAt??'',row:[c.agentId,c.kind,note.slice(0,1000)]});
  }
  for(const [node,h] of Object.entries(state.handoffs??{}))
    rows.push({at:h.at,row:[h.to,'交接',node+' · '+h.from+' → '+h.to]});
  for(const r of state.revisionHistory??[])
    rows.push({at:r.at,row:['用户','返工',String(r.feedback??r.reason).slice(0,1000)]});
  return rows.sort((a,b)=>a.at.localeCompare(b.at)).slice(-8).map(r=>r.row);
}

export function consultationContext(task,body) {
  if(body.context!==true)return [];
  if(body.contextAt && body.contextAt!==task.updatedAt)throw conflict('任务记录已更新，请重新查看后发送。');
  const records=task.collaborationRecords??(task.team?.events??[]).slice(-8).map(e=>[e.model,e.role,e.note.slice(0,1000)]);
  return [task.command.slice(0,6000),...records];
}

export function recentHistory(list) {
  return Array.isArray(list)?list.slice(-8).map(m=>[String(m?.name??'').slice(0,80),String(m?.text??'').slice(0,2000)]):[];
}

// Reserve a distinct row immediately before dispatch. A crash leaves unknown
// usage, never a free call or permission to repeat a possibly billed request.
export function beginConsultation(db,taskId,model,request,stats,reserve=undefined,binding=undefined) {
  const id='chat-'+(request||randomUUID()),now=new Date().toISOString();
  const agent=/^(gpt-|o[1-9])/.test(model)?'codex':model;
  const snapshot={kind:'consultation',reservedAt:now,context:stats,
    ...(binding?.channelId&&{channelId:binding.channelId,profile:binding.profile})};
  db.exec('BEGIN IMMEDIATE');
  try{
    if(db.prepare('SELECT 1 FROM core_ledger WHERE invocation_id=?').get(id))throw conflict('这条消息已发送，请核对原回复。');
    const issue=budgetIssue(db,undefined,now,agent,undefined);
    if(issue)throw conflict(issue==='DAILY_CALL_LIMIT'?'已达到今日调用上限。':'无法在今日费用限额内预留咨询费用。');
    db.prepare(`INSERT INTO core_ledger(invocation_id,task_id,agent_id,provider,model,phase,snapshot,updated_at)
      VALUES (?,?,?,?,?,'pending_usage',?,?)`).run(id,taskId,agent,binding?.providerId??'discussion',binding?.modelId??model,JSON.stringify(snapshot),now);
    reserve?.();
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
  return (usage,released=false,billed=undefined)=>{
    const valid=[usage?.input,usage?.output].every(n=>Number.isSafeInteger(n)&&n>=0);
    const count=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;
    const receipt=valid?{input:usage.input,output:usage.output,cached:count(usage.cached??usage.cacheRead),
      thinking:count(usage.thinking),reportedTotal:count(usage.reportedTotal)}:undefined;
    const phase=released?'released':valid?'usage_recorded':'pending_usage';
    const billedMicros=Number.isSafeInteger(billed)&&billed>=0?billed:undefined;
    db.prepare(`UPDATE core_ledger SET input_tokens=?,output_tokens=?,phase=?,snapshot=?,updated_at=?
      WHERE invocation_id=? AND phase='pending_usage'`).run(receipt?.input??null,receipt?.output??null,phase,
      JSON.stringify({...snapshot,usage:receipt,billedMicros}),new Date().toISOString(),id);
  };
}
