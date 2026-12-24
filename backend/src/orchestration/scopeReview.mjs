import {reviewKind} from './reviewedChanges.mjs';
import {byteLimit} from './reviewBatches.mjs';
import {randomUUID} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {validateWorkspaceFile} from '../handoffBuilder.mjs';
import {terminalTarget} from './workspace/checkpoint.mjs';
import {snapshot,checkCandidate,names} from './project.mjs';
import {guarded} from './exploration.mjs';
import {baselineManifest,baselineBytes} from './workspace/baseline.mjs';
import {readSource} from './projectContext.mjs';
import path from 'node:path';
import {hasConflictMarkers} from './merge.mjs';
import {revise} from './replan.mjs';
import {sha256} from './workspace/manifest.mjs';

function check(ok,msg='越界变更或计划版本已变化，请重新查看。'){
  if(!ok)throw Object.assign(Error(msg),{status:409,code:'SCOPE_REVIEW'});
}
function eligible(s,change){
  const file=change.path,p=s.project;
  try{
    if(change.bytes>256*1024||p.live||p.python||p.projectTests||p.pytest||p.fileOps||
      p.test?.toLowerCase()===file.toLowerCase()||names([file])[0]!==file||
      Object.keys(p.baseline).some(f=>f.toLowerCase()===file.toLowerCase()))return;
    const native=s.planning?.native&&!s.planning.discovery&&s.plan.strategy==='team';
    const kind=reviewKind(file);
    if(kind)return native&&change.type!=='deleted'&&!change.renamePeer?kind:undefined;
    if(guarded(file,s.planning?.discovery?.excluded??[])||!/\.(?:[cm]?js|jsx|tsx?|css)$/i.test(file))return;
    if(change.type==='deleted'||change.renamePeer)return native?'operation':undefined;
    if(change.review==='integration')return 'source';
  }catch{return}
}
async function text(folder,file){
  const {absolute}=await validateWorkspaceFile(folder,file);
  check((await stat(absolute)).size<=256*1024,'文件超出审阅上限，请退回成员处理。');
  const bytes=await readFile(absolute);
  check(!bytes.includes(0)&&Buffer.from(bytes.toString()).equals(bytes),'不能采纳非文本文件。');
  return bytes.toString();
}
async function reviewTarget(home,task,call,hash){
  const s=task.orchestration;
  if(s.planning?.discovery){
    const draft=s.scopeDrafts?.[call.id];
    check(draft&&call.tool?.name==='propose'&&draft.callId===call.id&&draft.nodeId===call.nodeId&&
      draft.planHash===s.planHash&&draft.attemptId===call.attemptId&&hash(draft)===call.tool.proposalHash&&
      draft.baselineHash===s.planning.discovery.receipt.baselineHash);
    return {
      checkpointId:call.tool.proposalHash,revision:s.planVersion,outsideCount:draft.changes.length,
      scopeReview:draft.changes,async read(file){
        check(Object.hasOwn(draft.files,file)&&typeof draft.files[file]==='string');
        return draft.files[file];
      }
    };
  }
  const target=await terminalTarget(home,task,call.id);
  return {...call.native,read:file=>text(target.cwd,file),dispose:()=>'dispose' in target ? target.dispose() : undefined};
}

export async function scopePreview(home,task,hash){
  const s=task.orchestration;
  check(s.status==='blocked'&&s.blockedReason==='SCOPE_REVIEW'&&(s.planning?.native||s.planning?.discovery)&&
    !s.invocations.some(c=>['running','pending','cancel_requested','unknown'].includes(c.status)));
  const rows=[];
  const pool=path.join(home,'base');
  const b0=await baselineManifest(pool,s.planning.discovery?.receipt??s.project.nativeBase);
  let bytes=0;
  for(const node of s.plan.nodes.filter(n=>s.nodeStates[n.id]?.status==='failed')){
    const call=s.invocations.find(c=>c.attemptId===s.nodeStates[node.id].currentAttemptId);
    if(!(call?.native?.scopeReview||s.scopeDrafts?.[call?.id])||call.reason!=='WRITE_OUT_OF_SCOPE')continue;
    const target=await reviewTarget(home,task,call,hash);
    const {checkpointId,revision,outsideCount,scopeReview}=target;
    const row={nodeId:node.id,agentId:call.agentId,callId:call.id,attemptId:call.attemptId,checkpointId,revision,outsideCount,
      changes:scopeReview.map(change=>({...change,allowed:false}))};
    try{
      for(const change of row.changes){
        const kind=eligible(s,change);
        const initial=Object.hasOwn(b0.files,change.path)?b0.files[change.path]:null;
        const limit=Math.max(change.bytes,initial?.size??0);
        if(!kind||limit>256*1024||bytes+limit>byteLimit(s.planning?.batchReview))continue;
        const removed=change.type==='deleted';
        if(removed&&!initial||change.type==='added'&&initial)continue;
        const value=removed?null:await target.read(change.path);
        if(!removed)check(sha256(value)===change.hash);
        const policy={manualReview:true,manualLock:kind==='dependency'};
        try{
          if(!removed){
            const after=await readSource('',change.path,{}, {...policy,bytes:async()=>Buffer.from(value)});
            check(after.hash===change.hash);
          }
          if(initial){
            const original=await readSource('',change.path,{}, {...policy,bytes:file=>baselineBytes(pool,b0,file)});
            if(original.hash===change.hash)continue;
            change.before=original.body;
          }
        }catch(error){
          if(error.code==='INVALID_PROJECT_CONTEXT')continue;
          throw error;
        }
        bytes+=limit;
        change.beforeHash=initial?.sha256??null;
        change.kind=kind;
        change.allowed=true;
        change.value=value;
      }
      for(const c of row.changes)if(c.renamePeer&&!row.changes.some(peer=>peer.allowed&&peer.path===c.renamePeer))
        c.allowed=false;
    }finally{await target.dispose?.()}
    rows.push(row);
  }
  check(rows.length);
  return {rows,digest:hash([task.id,task.updatedAt,s.planHash,s.planVersion,rows])};
}
export async function resolveScope(home,task,input,hash,options,now){
  const view=await scopePreview(home,task,hash);
  const s=structuredClone(task.orchestration),p=s.project;
  const plan=structuredClone(s.plan);
  const choices=input.choices;
  check(input.digest===view.digest&&input.planVersion===s.planVersion&&input.expectedUpdatedAt===task.updatedAt&&
    Array.isArray(choices)&&choices.length===view.rows.length);
  const additions=[],records=[],operations=[],extras=[],pinned=new Map();
  for(const row of view.rows){
    const choice=choices.find(c=>c?.callId===row.callId);
    check(choice&&['accept','discard','return'].includes(choice.action)&&Array.isArray(choice.files));
    const {action,files}=choice;
    check(action==='accept'?files.length>0:files.length===0);
    const node=plan.nodes.find(n=>n.id===row.nodeId);
    const record={kind:'scope',nodeId:row.nodeId,callId:row.callId,checkpointId:row.checkpointId,revision:row.revision,
      previousScope:[...node.writeScope],action,files,at:now};
    records.push(record);
    if(action==='return')continue;
    if(p.fileOps)check(action==='discard','已有文件操作时，请退回后按原范围重新提交。');
    const result=Object.create(null);
    const target=await reviewTarget(home,task,task.orchestration.invocations.find(c=>c.id===row.callId),hash);
    try{
      for(const file of node.writeScope){
        const op=p.fileOps?.find(o=>o.from===file&&o.owner===node.id);
        if(op){
          await target.read(file).then(()=>check(false,'成员尚未按计划移除文件，请退回。'),err=>{if(err.code!=='ENOENT')throw err});
          result[file]=null;
        }else result[file]=await target.read(file);
      }
      for(const file of files){
        const change=row.changes.find(c=>c.allowed&&c.path===file);
        check(change&&!additions.some(f=>f.toLowerCase()===file.toLowerCase()),'禁止采纳受保护或其他成员负责的路径。');
        check(!change.renamePeer||files.includes(change.renamePeer),'重命名需要同时核对新旧两个路径。');
        if(change.kind!=='source')check(choice.confirmRisk===true,'请在桌面明确确认高风险变更。');
        pinned.set(file,change.beforeHash);
        additions.push(file);
        if(change.type==='deleted'){
          operations.push({kind:change.renamePeer?'rename':'delete',from:file,
            ...(change.renamePeer&&{to:change.renamePeer}),owner:node.id});
          result[file]=null;
        }else{
          const value=await target.read(file);
          check(sha256(value)===change.hash);
          if(!['operation','source'].includes(change.kind)){
            check(!hasConflictMarkers(value),'补充文件包含未解决冲突。');
            extras.push({path:file,kind:change.kind,nodeId:node.id,callId:row.callId,
              beforeHash:change.beforeHash,hash:change.hash,value});
            continue;
          }
          result[file]=value;
        }
        node.writeScope.push(file);
      }
    }finally{await target.dispose?.()}
    const values=Object.values(result).filter(v=>v!==null);
    check(values.every(v=>!hasConflictMarkers(v))&&values.reduce((a,b)=>a+Buffer.byteLength(b),0)<=byteLimit(s.planning?.batchReview),
      '仍有冲突标记或文件过大，请退回处理。');
    const checked=await checkCandidate(node,{status:'succeeded',summary:'桌面检查点裁决'},result);
    check(checked.status==='succeeded','分工文件未通过静态检查，请退回成员。');
    const id=randomUUID(),output={files:checked.files};
    (s.outputs??={})[node.id]=output;
    s.attempts.push({id,nodeId:node.id,agentId:row.agentId,kind:'scope_review',sourceAttemptId:row.attemptId,
      status:'succeeded',startedAt:now,endedAt:now,checks:checked.checks,files:checked.files,resultHash:hash(output)});
    s.nodeStates[node.id]={status:'succeeded',currentAttemptId:id,updatedAt:now};
    record.adoptedAttemptId=id;
  }
  if(operations.length){
    check(operations.length<=32,'单次最多确认 32 项文件操作，请拆分任务。');
    p.fileOps=operations;
  }
  if(extras.length){
    const files=Object.fromEntries(extras.map(c=>[c.path,c.value]));
    const checked=await checkCandidate({writeScope:Object.keys(files)},{status:'succeeded'},files);
    check(checked.status==='succeeded','补充文件未通过静态检查，请退回处理。');
    p.reviewedExtras=[...(p.reviewedExtras??[]),...extras];
  }
  p.files=names([...p.files,...additions],s.planning?.batchReview);
  const sources=await snapshot({...task,orchestration:s},options);
  for(const [file,digest] of Object.entries(p.baseline))check(sources.baseline[file]===digest,'源文件已改变，请重新核对基线。');
  for(const [file,digest] of pinned)check(sources.baseline[file]===digest,'补充或移除的文件已改变，请重新审阅。');
  delete s.scopeDrafts;
  const recheck=new Set();
  for(const [index,n] of plan.nodes.entries()){
    const authors=records.filter(r=>r.files.length&&plan.nodes.slice(0,index).some(a=>a.id===r.nodeId));
    if(n.duty==='integrator'&&authors.length){
      n.dependsOn=[...new Set([...n.dependsOn,...authors.map(r=>r.nodeId)])];
      n.goal+='。核对经用户采纳的跨模块改动及调用方影响，保持原验收条件。';
      recheck.add(n.id);
    }
    if(n.role==='reviewer'||n.dependsOn.some(id=>recheck.has(id)))recheck.add(n.id);
  }
  const kept=plan.nodes.filter(n=>s.nodeStates[n.id].status==='succeeded'&&!recheck.has(n.id)).map(n=>n.id);
  const rerun=plan.nodes.filter(n=>!kept.includes(n.id)).map(n=>n.id);
  s.decisions.push(...records);
  const hint={reason:'SCOPE_REVIEW',kept,rerun,changed:additions,scopeDecisions:records,previousMaxCalls:s.policy.budgets.maxCalls,maxCalls:s.policy.budgets.maxCalls};
  return revise(s,{hint,sources,plan},hash,now);
}
