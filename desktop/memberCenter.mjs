import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agents as detectCli } from '../backend/src/agents.mjs';
import { isValidGptModelId } from '../backend/src/bridges.mjs';
import { completion } from '../backend/src/kimi.mjs';

const exec=promisify(execFile);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now=()=>new Date().toISOString();

function endpoint(value) {
  const url=new URL(value);
  if(url.username||url.password||url.search||url.hash ||
    (url.protocol!=='https:' && !(url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))))
    throw Error('请使用 HTTPS 或本机 HTTP 地址，不要在地址中填写密钥。');
  return url.href.replace(/\/+$/,'').replace(/\/chat\/completions$/,'');
}

import {chatInstructions} from '../backend/src/extensions.mjs';
export function secureVault(encryption){
  return encryption.isEncryptionAvailable()&&encryption.getSelectedStorageBackend?.()!=='basic_text';
}
export function memberCenter(profile, encryption) {
  const file=path.join(profile,'members.json');
  let config={done:false,disabled:[],profiles:[],options:{}};
  let unreadable=false;
  try {
    if(existsSync(file)) {
      const saved=JSON.parse(readFileSync(file,'utf8'));
      if(!Array.isArray(saved.profiles)||!Array.isArray(saved.disabled)||!saved.options) throw Error();
      config=saved;
    }
  } catch { unreadable=true; }
  const pending=new Map();
  const checks=new Map();
  const chats=new Map();
  let core;
  function save(next) {
    if(unreadable)throw Error('成员配置读取失败，已保留原文件。');
    writeFileSync(file+'.tmp',JSON.stringify(next),{encoding:'utf8',mode:0o600});
    renameSync(file+'.tmp',file);
    config=next;
    sync();
  }
  function key(row){
    if(row.secret&&!secureVault(encryption))throw Error('系统凭据加密不可用。');
    return row.secret ? encryption.decryptString(Buffer.from(row.secret,'base64')) : '';
  }
  function adapter(row) {
    const {id,model,label,base,effort}=row;
    return {agentId:id, providerId:'compatible',displayName:label,modelId:model,reasoningEffort:effort,
      explicit:true, connectionId:id,accessMode:'api_key',connection:{connectionId:id,accountKey:id,configVersion:id},
      health:checks.get(id)?.status==='unavailable'?checks.get(id):{status:'available'},
      capabilities:{tags:['text'],inputTypes:['text','image'],tools:[],skills:[],cancelMode:'best_effort'},
      async run({prompt,images=[],signal,onRequestId=undefined}){
        if(!config.profiles.includes(row)||config.disabled.includes(id)) return {status:'not_started',reason:'CONNECTION_CHANGED'};
        try {
          const result=await completion(base+'/chat/completions',key(row),model,
            {handoffPrompt:prompt,images,signal,onRequestId,reasoningEffort:effort,maxOutputTokens:8192},'兼容 API');
          const ok=typeof result.rawResponse==='string'&&result.rawResponse.trim()&&!result.truncated&&result.rawResponse.length<=2000000;
          return {status:ok?'succeeded':'failed',summary:ok?result.rawResponse:undefined,
            usage:result.usage,receipt:result.receipt,reason:ok?undefined:'INVALID_MODEL_OUTPUT'};
        }catch{return {status:'unknown',reason:'EXTERNAL_OUTCOME_UNKNOWN'}}
      }
    };
  }
  function sync(){
    if(!core)return;
    core.apply({disabled:config.disabled,custom:config.profiles.map(adapter),options:config.options});
  }
  function snapshot(){
    const members=core.list().map(a=>{
      const row=config.profiles.find(r=>r.id===a.agentId);
      const health=checks.get(a.agentId)??a.health;
      return {cli:a.capabilities?.cli,id:a.agentId,name:a.displayName,model:a.modelId,provider:a.providerId,custom:!!row,
        enabled:!config.disabled.includes(a.agentId),checkedAt:health?.checkedAt,remaining:health?.remaining,
        status:health?.checkedAt?health.status:'unknown',reason:health?.reason,
        effort:a.reasoningEffort,base:row?.base,hasKey:!!row?.secret};
    });
    return {members,done:config.done,encryption:secureVault(encryption),unreadable};
  }
  async function test(a) {
    const row=config.profiles.find(r=>r.id===a.agentId);
    if(a.providerId==='antigravity'){
      await core.refreshCats(true);
      return a.health;
    }
    if(a.preparePlanning)return a.preparePlanning(a.explicit===true);
    if(a.providerId==='bailian' || row || a.agentId==='local-text'){
      if(!row && a.providerId==='bailian') {
        // Use the existing adapter's account binding. Do not send a paid inference.
        if(!a.current?.())throw Error('连接已变化');
        return {status:'configured',reason:'已绑定百炼账号。实际用量以任务回执为准。',checkedAt:now()};
      }
      const base=row?row.base:a.endpoint;
      if(!base)throw Error('没有可用地址');
      const token=row?key(row):'';
      const res=await fetch(base+'/models',{signal:AbortSignal.timeout(9000),redirect:'error',
        headers:token?{authorization:'Bearer '+token}:{}});
      if(!res.ok)return {status:res.status===401||res.status===403?'unavailable':'unknown',
        reason:'模型目录返回 HTTP '+res.status+'，请检查地址、密钥及模型权限。',checkedAt:now()};
      const json=await res.json();
      const found=Array.isArray(json.data)&&json.data.some(m=>m.id===a.modelId);
      return {status:found?'available':'unknown',reason:found?'模型目录已确认':'目录未列出此模型，请核对模型 ID。',checkedAt:now()};
    }
    return {status:'unknown',checkedAt:now()};
  }
  async function invoke({action,id=undefined, ...body},authorized=false){
    if(action==='environment'){
      const [cli,git]=await Promise.all([detectCli().catch(()=>({codex:false,neko:false})),
        exec(process.platform==='win32'?'git.exe':'git',['--version'],{windowsHide:true,timeout:4000}).then(x=>x.stdout.trim()).catch(()=>null)]);
      return {codex:!!cli.codex,agy:!!cli.neko,git,node:process.versions.node,
        shell:process.platform!=='win32'?(existsSync('/bin/bash')?'bash':'sh'):existsSync(path.join(process.env.ProgramFiles,'PowerShell/7/pwsh.exe'))?'PowerShell 7':'Windows PowerShell'};
    }
    if(action==='cancelChat'){
      chats.get(body.request)?.abort();
      return;
    }
    if(action==='chat'){
      const row=config.profiles.find(r=>r.id===id);
      if(!row||config.disabled.includes(id))throw Error('当前成员已停用或连接已更换，请重新选择成员。');
      if(!body.request||typeof body.prompt!=='string'||body.prompt.length>100000)throw Error('对话过长，请减少引用内容。');
      const abort=new AbortController();
      chats.set(body.request,abort);
      try {
        const spec=authorized&&body.cards===true?chatInstructions(body.cardMode,JSON.parse(body.prompt).message):'';
        const prompt=spec?spec+'\n'+body.prompt:body.prompt;
        if(prompt.length>100000)throw Error('卡片规范超出上下文，请减少引用。');
        const result=await adapter(row).run({prompt,signal:abort.signal});
        if(result.status!=='succeeded')throw Error('未收到完整回复，请在接入中心检查连接。');
        return {model:id,...(spec&&{cards:true}),text:result.summary,usage:result.usage,route:row.model};
      } finally {chats.delete(body.request)}
    }
    if(action==='permit'){
      for(const [k,deadline] of pending)if(deadline<Date.now())pending.delete(k);
      pending.set(hash(body.task),Date.now()+60000);
      return;
    }
    if(action==='finish')save({...config,done:true});
    if(action==='save'){
      const old=config.profiles.find(r=>r.id===id);
      const base=endpoint(body.base.trim());
      const model=body.model.trim(),label=body.name.trim();
      if(!label||label.length>40||!model||model.length>160||/[\r\n]/.test(label+model))throw Error('请填写名称与模型 ID');
      let secret=old?.base===base?old.secret:undefined;
      const token=body.key?.trim();
      if(token){
        if(!secureVault(encryption))throw Error('系统凭据加密不可用，未写入密钥。');
        secret=encryption.encryptString(token).toString('base64');
      }else if(old?.secret&&old.base!==base)throw Error('地址已变更，请为新地址重新输入密钥');
      const effort=['low','medium','high'].includes(body.effort)?body.effort:undefined;
      // A new binding cannot receive calls from a plan approved for the old address.
      const entry={id:'api-'+randomUUID(),label,base,model,secret,effort};
      save({...config,disabled:config.disabled.filter(v=>v!==id),profiles:[...config.profiles.filter(r=>r.id!==id),entry]});
      checks.delete(id);
    }
    if(['test','toggle','remove','configure'].includes(action)){
      const a=core.list().find(a=>a.agentId===id);
      if(!a)throw Error('此成员已变更，请重新打开接入中心。');
      if(action==='test'){
        let result,failed=false;
        try{result=await test(a)}catch{failed=true;result={status:'unavailable',checkedAt:now(),reason:'连接未成功，请检查网络、客户端登录和接口地址。'}}
        if(a.providerId==='antigravity'){
          // One CLI refresh updates every tier. Do not mask later health changes with per-ID cache entries.
          for(const cat of core.list().filter(m=>m.providerId==='antigravity')){
            if(failed)checks.set(cat.agentId,result);
            else checks.delete(cat.agentId);
          }
        }else checks.set(id,result);
        if(a.providerId==='openai')a.health=result;
        sync();
      }
      if(action==='toggle'){
        const ids=body.allTiers===true&&a.providerId==='antigravity'
          ?core.list().filter(m=>m.providerId==='antigravity').map(m=>m.agentId):[id];
        const disabled=config.disabled.filter(v=>!ids.includes(v));
        if(!body.enabled)disabled.push(...ids);
        save({...config,disabled});
      }
      if(action==='remove' && a.explicit)save({...config,profiles:config.profiles.filter(r=>r.id!==id),
        disabled:config.disabled.filter(v=>v!==id)});
      if(action==='configure'){
        if(id!=='codex'||!isValidGptModelId(body.model)||!['','low','medium','high','xhigh'].includes(body.effort))
          throw Error('请检查 Codex 模型和思考档位。');
        checks.delete(id);
        save({...config,options:{...config.options,codex:{model:body.model.trim(),effort:body.effort||undefined}}});
      }
    }
    return snapshot();
  }
  return {file,invoke,bind(api){core=api;sync()},consume(input){
    const key=hash(input),deadline=pending.get(key);pending.delete(key);
    return deadline>Date.now();
  }};
}
