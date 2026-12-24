import { createHash, randomUUID } from 'node:crypto';
import {readFile} from 'node:fs/promises';
import { atomicWriteJson, httpError } from './store.mjs';
import { endpoint, session } from './mcpHttp.mjs';

const check=(ok,message,status=400)=>{if(!ok)throw httpError(status,message);};
function manifest(url,result){
  const tools=result.tools.slice().sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const value=JSON.stringify([url,result.identity,result.version,tools],(_,v)=>
    v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  return {hash:createHash('sha256').update(value).digest('hex'),identity:result.identity,names:tools.map(t=>t.name)};
}
const snapshot=({name,url,pin})=>({name,url,pin});
/**
 * @param {string} dataFile
 * @param {{readTools?:Set<string> | string[]}} [options]
 */
export function createMcpManager(dataFile,{readTools=[]}={}) {
  // Only a host-configured manifest hash + exact tool name can grant multiple reads.
  const readers=readTools instanceof Set?readTools:new Set(readTools);
  const canRead=(hash,tool)=>readers.has(hash+':'+tool);
  const file=dataFile+'.mcp.json', live=new Map(), closing=new Set();
  let state,stopped=false,tail=Promise.resolve();
  async function load(){
    if(state)return;
    try {
      const doc=JSON.parse(await readFile(file,'utf8'));
      if(doc.schema!==1 || !Array.isArray(doc.servers) || !Array.isArray(doc.history) ||
        !doc.servers.every(s=>typeof s.id==='string'&&typeof s.name==='string'&&endpoint(s.url)===s.url))
        throw Error();
      state=doc;
    }catch(e){
      if(e.code!=='ENOENT')throw httpError(409,'MCP 配置损坏，已停止连接。请检查本机设置文件。');
      state={schema:1,servers:[],history:[]};
    }
  }
  async function save(next){
    await atomicWriteJson(file,next);
    state=next;
  }
  function serial(fn){
    const next=tail.then(async()=>{await load();return fn();});
    tail=next.catch(()=>{});
    return next;
  }
  function disconnect(id){
    const entry=live.get(id);
    live.delete(id);
    if(!entry)return;
    entry.cancel?.abort();
    const p=entry.client.close().finally(()=>closing.delete(p));
    closing.add(p);
  }
  function view(){
    return {servers:state.servers.map(s=>{
      const entry=live.get(s.id);
      return {...s,status:entry?.status||'offline',version:entry?.version,connection:entry?.connection,
        manifest:entry?.manifest,changed:!!(s.pin&&entry?.manifest&&s.pin.hash!==entry.manifest.hash),
        tools:entry?.tools?.map(t=>({...t,...(canRead(entry.manifest?.hash,t.name)&&{repeatedRead:true})}))||[],grants:[...(entry?.grants||[])],busy:entry?.busy};
    }),history:state.history};
  }
  function active(id,connection) {
    const entry=live.get(id);
    check(entry && entry.connection===connection && entry.status==='online','连接已变化，请刷新后重新授权。',409);
    return entry;
  }
  // Per-task scope is supplied only by the host, never from HTTP input.
  function bind(input){
    const {id,connection,tool,hash,args}=input;
    const entry=active(id,connection);
    const server=state.servers.find(s=>s.id===id);
    check(hash&&hash===server?.pin?.hash&&hash===entry.manifest.hash&&entry.grants.has(tool),
      'MCP 工具未授权或清单已变更，请重新选择。',403);
    const spec=entry.tools.find(t=>t.name===tool);
    check(args&&typeof args==='object'&&!Array.isArray(args)&&Buffer.byteLength(JSON.stringify(args))<=2048&&
      (!Array.isArray(spec.schema.required)||spec.schema.required.every(k=>typeof k==='string'&&Object.hasOwn(args,k))),
      '请提供 MCP 工具的必填参数，限 2 KiB 以内的 JSON 对象。');
    if(input.queries!==undefined){
      check(canRead(hash,tool),'宿主未将此工具登记为只读。',403);
      check(Array.isArray(input.queries)&&input.queries.length>=1&&input.queries.length<=8,'只读查询最多八项。');
      const queries=input.queries.map(args=>bind({id,connection,tool,hash,args}).args);
      check(new Set(queries.map(q=>JSON.stringify(q))).size===queries.length,'请合并重复查询。');
      const until=input.grant?input.until:Date.now()+15*60000;
      check(Number.isSafeInteger(until)&&until>Date.now(),'本次只读工具授权已过期。',403);
      return {id,connection,tool,hash,args:queries[0],queries,until,name:server.name,grant:entry.epochs.get(tool)};
    }
    return {id,connection,tool,hash,args:structuredClone(args),name:server.name,grant:entry.epochs.get(tool)};
  }
  function verify(binding){
    const current=bind(binding);
    check(binding.grant&&binding.grant===current.grant,'工具授权已变化，请重新选择。',403);
  }
  async function manage(input,scope){
    const {op,id,tool,connection}=input;
    if(op==='refresh'){
      const candidates=await serial(()=>[...live.entries()].filter(([,v])=>v.status==='online'&&!v.busy));
      await Promise.all(candidates.map(async ([key,s])=>{
        try{await s.client.ping();}
        catch{
          await serial(()=>{if(live.get(key)===s && !s.busy)disconnect(key);});
        }
      }));
      return serial(view);
    }
    const action=await serial(async()=>{
      check(!stopped,'服务已关闭。',409);
      if(op==='list')return view();
      const current=op==="add"?undefined:state.servers.find(s=>s.id===id);
      if(op!=='add')check(current,'未找到 MCP 服务。',404);
      if(op==='rollback'){
        check(current.previous&&current.previous.url===endpoint(current.previous.url),'没有可回退的服务配置。');
        check(!state.servers.some(s=>s!==current&&(s.url===current.previous.url||s.name===current.previous.name)),'旧地址或名称已被使用。');
        disconnect(id);
        await save({...state,servers:state.servers.map(s=>s===current?{id,...snapshot(s.previous)}:s)});
        return view();
      }
      if(op==='add'||op==='edit'||op==='remove'){
        const servers=state.servers.filter(s=>s!==current);
        if(op!=='remove'){
          const name=typeof input.name==='string'?input.name.trim():'',url=endpoint(input.url);
          check(name && name.length<=48 && !/[\x00-\x1f]/.test(name),'名称应为 1–48 个字符。');
          check(servers.length<16 && !servers.some(s=>s.name===name||s.url===url),'服务重复或已达 16 个上限。');
          servers.push({id:op==='edit'?id:randomUUID(),name,url,...(current&&{
            previous:snapshot(current),pin:current.pin})});
        }
        if(current)disconnect(id);
        await save({...state,servers});
        return view();
      }
      if(op==='disable'){disconnect(id);return view();}
      if(op==='connect'){
        check(!live.has(id),'请先停用已有连接。',409);
        const entry={client:session(current.url),status:'connecting',connection:randomUUID(),grants:new Set(),epochs:new Map(),used:new Set(),results:new Map()};
        live.set(id,entry);
        return {entry,current};
      }
      check(['grant','revoke','call','trust'].includes(op),'未知操作。');
      const entry=active(id,connection);
      if(op==='trust'||op==='grant'&&!current.pin){
        check(!entry.busy,'请等待本次调用结束。');
        if(op==='trust')check(input.hash===entry.manifest.hash,'清单已变化，请刷新。',409);
        else check(entry.tools.some(t=>t.name===tool),'工具未登记。',404);
        const edited=current.previous&&current.previous.url!==current.url&&current.previous.pin?.hash===current.pin?.hash;
        const previous=edited||!current.pin?current.previous:snapshot(current);
        const next={...current,pin:entry.manifest,previous};
        await save({...state,servers:state.servers.map(s=>s===current?next:s)});
        entry.grants.clear();
        if(op==='trust')return view();
      }else if(op!=='revoke'&&current.pin)check(current.pin.hash===entry.manifest.hash,'工具清单或来源已变化，请先核对指纹。',409);
      if(op==='call')check(entry.grants.has(tool),'该工具尚未授权。',403);
      const spec=entry.tools.find(t=>t.name===tool);
      check(spec,'工具未登记。',404);
      if(op==='grant'){if(!entry.grants.has(tool))entry.epochs.set(tool,randomUUID());entry.grants.add(tool);return view();}
      if(op==='revoke'){
        entry.grants.delete(tool);
        if(entry.busy===tool)entry.cancel.abort();
        return view();
      }
      if(scope?.binding.queries){
        verify(scope.binding);
        check(!scope.signal.aborted,'任务已取消。',409);
        const saved=entry.results.get(scope.key);
        if(saved)return {result:saved};
      }
      check(!entry.busy,'此连接正在执行调用。',409);
      const args=input.args;
      check(input.confirm===true && args && typeof args==='object' && !Array.isArray(args) &&
        Buffer.byteLength(JSON.stringify(args))<=16384,'请确认调用，参数必须是 16 KiB 以内的 JSON 对象。');
      if(Array.isArray(spec.schema.required))
        check(spec.schema.required.every(k=>typeof k==='string'&&Object.hasOwn(args,k)),'缺少工具必填参数。');
      if(scope){
        verify(scope.binding);
        check(!scope.signal.aborted&&!entry.used.has(scope.key??scope.taskId),'任务的 MCP 调用已取消或已使用。',409);
        entry.used.add(scope.key??scope.taskId);
      }
      entry.busy=tool;
      entry.cancel=new AbortController();
      return {entry,current};
    });
    if(!action.entry)return action;
    const {entry,current}=action;
    if(op==='connect'){
      try {
        const result=await entry.client.connect();
        return await serial(()=>{
          check(live.get(id)===entry,'连接已取消。',409);
          Object.assign(entry,result,{status:'online',manifest:manifest(current.url,result)});
          return view();
        });
      }catch(e){if(live.get(id)===entry)disconnect(id);throw e;}
    }
    const started=Date.now();
    let result,err;
    try{
      const signal=scope?AbortSignal.any([entry.cancel.signal,scope.signal]):entry.cancel.signal;
      if(scope?.binding.queries){
        const currentList=await entry.client.catalog(signal,entry.manifest.identity);
        check(manifest(current.url,currentList).hash===scope.binding.hash,'清单变更，需重新授权。',409);
        verify(scope.binding);
        signal.throwIfAborted();
      }
      result=await entry.client.call(tool,input.args,signal);
    }
    catch(e){err=e;}
    return serial(async()=>{
      const canceled=scope?.signal.aborted||entry.cancel.signal.aborted||live.get(id)!==entry;
      delete entry.busy;
      delete entry.cancel;
      if(err && !canceled)disconnect(id);
      const record={name:current.name,tool,...(scope&&{taskId:scope.taskId,invocationId:scope.invocationId,...(scope.key&&{query:scope.index,manifest:scope.binding.hash})}),at:new Date(started).toISOString(),ms:Date.now()-started,
        status:canceled?'取消':err||result.error?'失败':'成功'};
      await save({...state,history:[record,...state.history].slice(0,100)});
      check(!canceled,'调用已取消，已发出的请求可能仍在服务端生效。',409);
      if(err)throw err;
      if(scope?.key){
        if(entry.results.size>=128)entry.results.delete(entry.results.keys().next().value);
        entry.results.set(scope.key,result);
      }
      return {...view(),result};
    });
  }
  async function close(){
    stopped=true;
    for(const id of live.keys())disconnect(id);
    await Promise.allSettled([tail,...closing]);
  }
  return {file,manage:input=>manage(input),close,
    bindTask:input=>serial(()=>bind({...input,grant:undefined,until:undefined})),
    verifyTask:binding=>serial(()=>verify(binding)),
    async callTask(binding,taskId,invocationId,signal,index){
      check(taskId&&invocationId&&signal,'缺少任务授权。',403);
      const {id,connection,tool,queries}=binding;
      const scope={binding,taskId,invocationId,signal};
      if(queries){
        check(Number.isInteger(index)&&index>=1&&index<=queries.length,'查询编号超出授权。',403);
        scope.key=JSON.stringify([taskId,binding.grant,binding.hash,index,JSON.stringify(queries[index-1])]);
        scope.index=index;
        scope.signal=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(30000,binding.until-Date.now())))]);
      }else check(index===undefined,'固定授权不接受额外参数。');
      const args=queries?queries[index-1]:binding.args;
      const {result}=await manage({op:'call',id,connection,tool,args,confirm:true},scope);
      return {passed:!result.error,text:result.text.slice(0,2000),truncated:result.truncated||result.text.length>2000};
    }
  };
}
