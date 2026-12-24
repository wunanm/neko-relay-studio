import {stripVTControlCharacters} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {command} from './projectProcess.mjs';
import {cliCapabilities} from './cliContract.mjs';

// Only the local host supplies executables and models. Neither an API caller,
// model output nor a repository may add arguments, environment or cwd.
const identifier=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const hash=s=>createHash('sha256').update(s).digest('hex');
const number=n=>Number.isSafeInteger(n)&&n>=0;
function tokens(input,output,cacheRead){
  if(number(input)&&number(output))return {input,output,...(number(cacheRead)&&{cacheRead})};
}
function result(id,stdout,model){
  if(id==='claude'){
    const data=JSON.parse(stdout);
    if(data.type!=='result'||data.is_error||data.subtype!=='success'||typeof data.result!=='string'||!data.result.trim()||
       (data.model&&data.model!==model)||data.num_turns>1)throw Error();
    const usage=data.usage;
    return {summary:data.result,usage:tokens(usage?.input_tokens,usage?.output_tokens,usage?.cache_read_input_tokens)};
  }
  let summary='',usage,finished=0;
  for(const line of stdout.split(/\r?\n/).filter(s=>s.trim())){
    const row=JSON.parse(line);
    if(['error','tool_use','tool_call'].includes(row.type)||row.error||row.part?.type==='tool')throw Error();
    if(row.type==='text'&&typeof row.part?.text==='string')summary+=row.part.text;
    if(row.type==='step_finish'){
      if(++finished!==1||row.part?.reason!=='stop')throw Error();
      const t=row.part.tokens;
      usage=tokens(t?.input,t?.output,t?.cache?.read);
    }
  }
  if(!finished||!summary.trim())throw Error();
  return {summary,usage};
}
function profile(id,env,cwd){
  const keep=['PATH','SystemRoot','WINDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_DATA_HOME',
    'HTTPS_PROXY','HTTP_PROXY','NO_PROXY','SSL_CERT_FILE',...(id==='claude'?['CLAUDE_CONFIG_DIR']:[])];
  const clean=Object.fromEntries(keep.filter(k=>env[k]).map(k=>[k,env[k]]));
  return {...clean,NO_COLOR:'1',CI:'true',TEMP:cwd,TMP:cwd,TMPDIR:cwd,
    ...(id==='opencode'?{XDG_CONFIG_HOME:cwd,XDG_CACHE_HOME:cwd,XDG_STATE_HOME:cwd,OPENCODE_DISABLE_PROJECT_CONFIG:'true',OPENCODE_DISABLE_AUTOUPDATE:'true',
      OPENCODE_DISABLE_MODELS_FETCH:'true',OPENCODE_DISABLE_DEFAULT_PLUGINS:'true',OPENCODE_DISABLE_CLAUDE_CODE:'true',OPENCODE_DISABLE_EXTERNAL_SKILLS:'true',
      OPENCODE_CONFIG_CONTENT:JSON.stringify({permission:{'*':'deny'},share:'disabled',plugin:[],mcp:{},autoupdate:false,
        compaction:{auto:false},agent:{build:{steps:1},title:{disable:true},summary:{disable:true}}})}:
      {DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'})};
}
function identity(id,model,data){
  if(id==='claude'){
    if(data?.loggedIn!==true)return;
    return data.email||data.accountId||data.orgId?hash(JSON.stringify([id,data.email,data.accountId,data.orgId])):null;
  }
  const provider=model.split('/')[0];
  const rows=Array.isArray(data)?data:data?.providers??data?.credentials;
  const entry=Array.isArray(rows)?rows.find(r=>[r?.id,r?.provider,r?.providerID,r?.providerId].includes(provider)):undefined;
  if(!entry||entry.authenticated===false||entry.connected===false)return;
  return entry.accountId?hash(JSON.stringify([id,provider,entry.accountId])):null;
}

// The 1.19.6 CLI has a private in-process run command and a text-only
// credential inventory. Bind its exact provider label and local file version,
// without reading credential contents or accepting environment-variable hints.
async function legacyIdentity(model,text,env){
  const provider=model.split('/')[0];
  const label=new Map([['openai','OpenAI'],['anthropic','Anthropic'],['google','Google'],
    ['opencode','OpenCode Zen'],['github-copilot','GitHub Copilot']]).get(provider)??provider;
  const matches=stripVTControlCharacters(text).split(/\r?\n/).map(line=>/^●\s+(.+?)\s+(api|oauth)\s*$/i.exec(line.trim()))
    .filter(row=>row&&row[1]===label);
  if(matches.length!==1)return;
  const home=env.HOME||env.USERPROFILE;
  const data=env.XDG_DATA_HOME||(home&&path.join(home,'.local','share'));
  if(!data||!path.isAbsolute(data))return;
  const file=path.join(data,'opencode','auth.json');
  const info=await lstat(file);
  if(!info.isFile()||info.nlink!==1)return;
  return hash(JSON.stringify([provider,matches[0][2],file,info.ino,info.size,info.mtimeMs]));
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(exe:string, args:string[], options:Parameters<typeof command>[2]) =>
 *   Promise<{exitCode:number,stdout?:string,stderr?:string}>} [execute]
 */
export function externalCliAgents(env=process.env,execute=command){
  const agents=[];
  for(const id of ['claude','opencode']){
    const prefix='NEKO_'+id.toUpperCase()+'_';
    if(env[prefix+'ENABLED']!=='1')continue;
    const exe=env[prefix+'EXECUTABLE']||'',model=env[prefix+'MODEL']||'';
    const claude=id==='claude';
    const conn=id+'-cli';
    const valid=path.isAbsolute(exe)&&(process.platform!=='win32'||/\.exe$/i.test(exe))&&
      model.split('/').length===(claude?1:2)&&model.split('/').every(part=>identifier.test(part));
    let pending,account,legacy=false;
    const agent={
      agentId:id,displayName:claude?'小克 · Claude Code':'OpenCode',providerId:claude?'anthropic':'opencode',
      modelId:model||'未配置',connectionId:conn,accessMode:'cli_session',explicit:true,
      connection:{connectionId:conn,configVersion:hash(JSON.stringify([exe,model])),accountKey:null},
      capabilities:{tags:['text'],inputTypes:['text'],tools:[],skills:[],cancelMode:'best_effort'},
      health:{status:'checking'},prepare:refresh,preparePlanning:refresh,
      /**
       * @param {{prompt:string,bindAccount:(account:{accountKey:string})=>boolean, signal?:AbortSignal,
       *   images?:string[], timeoutMs?:number, connection?:{accountKey?:string,configVersion?:string}}} request
       */
      async run({signal,bindAccount,prompt,images,timeoutMs,connection}){
        if(signal?.aborted||images?.length||!valid)return {status:'not_started',reason:'CLI_NOT_READY'};
        const expected=connection?.accountKey??account;
        const health=await refresh(true);
        if(health.status!=='available')return {status:'not_started',reason:health.reason};
        if((expected&&expected!==account)||(connection?.configVersion&&connection.configVersion!==agent.connection.configVersion))
          return {status:'not_started',reason:'CONNECTION_CHANGED'};
        if(signal?.aborted||!bindAccount({accountKey:account}))return {status:'not_started',reason:'EXECUTION_INTERRUPTED'};
        let started=false,closed=false,dir;
        try{
          dir=await mkdtemp(path.join(tmpdir(),'neko-cli-'));
          const args=claude?['--safe-mode','-p','--model',model,'--tools','','--strict-mcp-config','--no-session-persistence',
            '--disable-slash-commands','--output-format','json','--max-turns','1']:
            ['run',...(legacy?['--pure']:['--standalone']),'--model',model,'--format','json','--title','Neko'];
          const data=await execute(exe,args,{cwd:dir,env:profile(id,env,dir),signal,input:prompt,limit:2*1024*1024,
            timeout:Math.max(1,Math.min(timeoutMs||180000,1800000)),onSpawn(){started=true},onClose(){closed=true}});
          if(data.exitCode!==0)return {status:'unknown',reason:'CLI_UNCONFIRMED'};
          try{return {status:'succeeded',...result(id,data.stdout,model)}}
          catch{return {status:'unknown',reason:'CLI_INVALID_RESULT'}}
        }catch{
          if(!started)return {status:'not_started',reason:signal?.aborted?'EXECUTION_INTERRUPTED':'CLI_NOT_READY'};
          return {status:'unknown',reason:'CLI_INTERRUPTED',...(closed?{cliExited:true}:{})};
        }finally{
          if(dir)await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
        }
      }
    };
    async function probe(){
      let dir;
      const mark=(reason)=>agent.health={status:reason?'unavailable':'available',reason,checkedAt:new Date().toISOString()};
      try{
        if(!valid||!(await lstat(exe)).isFile())return mark('CLI_NOT_READY');
        dir=await mkdtemp(path.join(tmpdir(),'neko-cli-probe-'));
        const opts={cwd:dir,env:profile(id,env,dir),timeout:8500,limit:512*1024};
        const help=await execute(exe,claude?['--help']:['run','--help'],opts);
        // OpenCode prints its help to stderr. Some Claude versions accept
        // --max-turns without advertising it, so probe it on the read-only command.
        const flags=new Set((help.stdout+'\n'+(help.stderr??'')).match(/--[a-zA-Z-]+/g));
        const required=claude?['--safe-mode','--tools','--model','--strict-mcp-config','--no-session-persistence','--disable-slash-commands','--output-format']:
          ['--format','--model','--title'];
        if(help.exitCode!==0||required.some(flag=>!flags.has(flag)))return mark('CLI_FEATURE_MISSING');
        legacy=!claude&&!flags.has('--standalone');
        if(legacy){
          if(!flags.has('--pure'))return mark('CLI_FEATURE_MISSING');
          const version=await execute(exe,['--version'],opts);
          if(version.exitCode!==0||version.stdout.trim()!=='1.19.6')return mark('CLI_FEATURE_MISSING');
        }
        const auth=await execute(exe,claude?['--safe-mode','--max-turns','1','auth','status','--json']:
          ['auth','list',...(legacy?['--pure']:['--format','json'])],opts);
        if(auth.exitCode!==0)return mark(/unknown option|unknown argument/i.test(auth.stderr??'')?'CLI_FEATURE_MISSING':'CLI_LOGIN_REQUIRED');
        const next=legacy?await legacyIdentity(model,auth.stdout,env):identity(id,model,JSON.parse(auth.stdout));
        if(next===undefined)return mark('CLI_LOGIN_REQUIRED');
        if(legacy){
          const catalog=await execute(exe,['models',model.split('/')[0],'--pure'],opts);
          if(catalog.exitCode!==0||!stripVTControlCharacters(catalog.stdout).split(/\r?\n/).some(row=>row.trim()===model))
            return mark('CLI_MODEL_UNAVAILABLE');
        }
        account=agent.connection.accountKey=next;
        return mark();
      }catch{return mark('CLI_NOT_READY')}
      finally{if(dir)await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{})}
    }
    function refresh(force=false){
      if(force!==true&&agent.health.checkedAt&&Date.now()-Date.parse(agent.health.checkedAt)<30000)return Promise.resolve(agent.health);
      return pending??=probe().finally(()=>{pending=undefined});
    }
    agent.capabilities=cliCapabilities(agent);
    agents.push(agent);
  }
  return agents;
}
