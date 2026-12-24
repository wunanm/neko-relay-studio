import {gitArgs,childEnv} from './runtimeSafety.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir,lstat,realpath,rm} from 'node:fs/promises';
import { runtimePaths } from './localPaths.mjs';
import {atomicWriteJson,httpError} from './store.mjs';
import {validateWorkspaceFile,normalizeRelativePath} from './handoffBuilder.mjs';
import {commitBatch,fingerprint} from './orcaEngine.mjs';
import {gitText} from './gitText.mjs';

const run=promisify(execFile),hash=b=>createHash('sha256').update(b).digest('hex');
const home=process.env.NEKO_CHECKPOINTS||path.join(process.env.LOCALAPPDATA||os.homedir(),'NekoRelayStudio','checkpoints');
const gh = runtimePaths.gh;
const locks=new Map();
function check(ok,msg){if(!ok)throw httpError(409,msg);}
export async function gitLock(root,fn){
  const key=(await realpath(root)).toLowerCase();
  check(!locks.has(key),'工作区正在执行 Git 操作');
  locks.set(key,true);
  try{return await fn();}finally{locks.delete(key);}
}
async function cli(cwd,args,bin='git',extra={}){
  const env=bin==='git'?childEnv('SSH_AUTH_SOCK','GIT_AUTHOR_NAME','GIT_AUTHOR_EMAIL','GIT_COMMITTER_NAME','GIT_COMMITTER_EMAIL'):childEnv('GH_TOKEN','GITHUB_TOKEN','GH_CONFIG_DIR');
  for(const key of Object.keys(env))if(/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|CONFIG_COUNT)$/i.test(key))delete env[key];
  Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1',GH_PROMPT_DISABLED:'1',GIT_OPTIONAL_LOCKS:'0'},extra);
  try{return (await run(bin,bin==='git'?gitArgs(args):args,{cwd,env,windowsHide:true,timeout:60000,maxBuffer:8*1024**2})).stdout;}
  catch(e){throw httpError(409,(bin==='git'?'Git':'GitHub CLI')+' '+args[0]+' 失败 · '+(e.code==='ENOENT'?'未安装':String(e.stderr||e.code).slice(0,240).replace(/https?:\/\/\S+|gh\w+_\S+/gi,'[已隐藏]')));}
}
const safe=p=>normalizeRelativePath(p)===p&&!/(^|\/)(\.git|\.relay|\.env(?:\..*)?|\.ssh|id_rsa|credentials|secrets?)(\/|$)|\.(pem|key|pfx|p12)$/i.test(p);
async function repo(root){
  const top=(await cli(root,['rev-parse','--show-toplevel'])).trim();
  check(await realpath(top)===await realpath(root),'请将项目目录设为 Git 仓库根目录');
  const branch=(await cli(root,['branch','--show-current'])).trim();
  const head=(await cli(root,['rev-parse','--verify','HEAD']).catch(()=>'' )).trim();
  const index=hash(await cli(root,['ls-files','--stage','-z']));
  return {branch,head,index};
}
async function status(root){
  const info=await repo(root);
  const raw=await cli(root,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all']);
  const files=[];
  for(const line of raw.split('\0').filter(Boolean)){
    const name=line.slice(3),code=line.slice(0,2);
    if(/^\.relay\//i.test(name))continue;
    let enabled=false,digest='';
    try{
      if(safe(name)&&/^(?:\?\?| [MD]|[AMD] )$/.test(code)){
        const {absolute}=await validateWorkspaceFile(root,name);
        digest=await fingerprint(absolute);
        enabled=true;
      }
    }catch{}
    files.push({name,code,enabled,digest});
  }
  const version=hash(JSON.stringify([info,files]));
  const remote=(await cli(root,['remote','get-url','--push','origin']).catch(()=>'')).trim();
  const destinations=(await cli(root,['remote','get-url','--push','--all','origin']).catch(()=>'')).trim();
  const slug=destinations!==remote?'':remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i)?.[1]||'';
  return {...info,files,clean:!files.length,version:hash(version+destinations),slug};
}
const folder=async task=>path.join(home,hash(JSON.stringify([await realpath(task.workspacePath),task.id])));
async function history(task){
  const dir=await folder(task);
  const names=await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  return names.filter(n=>/^\d{13}-[0-9a-f-]{36}\.json$/.test(n)).sort().reverse();
}
async function point(task,paths,label,options,expected,transaction){
  const root=task.workspacePath;
  const repoInfo=await repo(root).catch(async e=>{
    if(await lstat(path.join(root,'.git')).catch(()=>null))throw e;
    return null;
  });
  const entries=[];
  let bytes=0;
  for(const name of paths){
    check(safe(name),'还原点不支持敏感路径或特殊文件');
    const {absolute}=await validateWorkspaceFile(root,name,options);
    const st=await lstat(absolute).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
    bytes+=st?.size||0;
    check(bytes<=32*1024**2,'还原点超过 32 MiB，请缩小范围');
    const data=st?await readFile(absolute):null;
    const before=data?hash(data):null;
    if(expected){
      const change=expected.find(c=>c.path===name);
      check(before===change.old||before===change.hash,'主目录存在冲突，未合并：'+name);
      if(before===change.hash)continue;
    }
    entries.push({name,before,data:data?.toString('base64'),after:expected?.find(c=>c.path===name)?.hash});
  }
  if(!entries.length)return;
  const id=Date.now()+'-'+randomUUID()+'.json';
  const dir=await folder(task),dest=path.join(dir,id);
  await atomicWriteJson(dest,{id,label:String(label||'手动还原点').slice(0,90),repoInfo,entries});
  const prune=async()=>{for(const f of (await history(task)).slice(10))await rm(path.join(dir,f),{force:true});};
  if(transaction)transaction.push({rollback:()=>rm(dest,{force:true}),cleanup:()=>prune().catch(()=>{})});
  else await prune();
  return id;
}
export async function guardedAdopt(task,lane,options,transaction,adopt){
  return gitLock(task.workspacePath,async()=>{
    await point(task,lane.changes.map(c=>c.path),'采纳前 · '+lane.label,options,lane.changes,transaction);
    return adopt();
  });
}
async function load(task,id){
  check((await history(task)).includes(id),'还原点不存在');
  return JSON.parse(await readFile(path.join(await folder(task),id),'utf8'));
}
async function rollback(task,body,options,transaction){
  const cp=await load(task,body.checkpointId),root=task.workspacePath;
  if(cp.repoInfo)check(JSON.stringify(cp.repoInfo)===JSON.stringify(await repo(root)),'分支、提交或暂存区已改变，停止回滚');
  const edits=[];
  for(const e of cp.entries){
    check(safe(e.name),'非法路径');
    const {absolute}=await validateWorkspaceFile(root,e.name,options);
    const current=await fingerprint(absolute);
    if(current===e.before)continue;
    if(e.after!==undefined)check(e.after===current,'采纳之后有手动修改，拒绝覆盖 '+e.name);
    edits.push({path:e.name,old:current,hash:e.before,content:e.data==null?undefined:Buffer.from(e.data,'base64')});
  }
  const token=hash(JSON.stringify([cp.id,edits.map(e=>[e.path,e.old,e.hash])]));
  if(!body.confirm)return {token,paths:edits.map(e=>e.path)};
  check(token===body.confirm&&edits.length,'内容已改变或没有可还原的文件，请重新预览');
  await point(task,edits.map(e=>e.path),'回滚前 · '+cp.label,options,edits.map(e=>({...e})),transaction);
  await commitBatch(root,edits,transaction);
  return {restored:edits.length};
}
async function commit(root,files,message,state){
  check(state.branch&&message?.trim()&&message.length<=2000&&!message.includes('\0'),'需要当前分支和提交说明');
  const gitDir=(await cli(root,['rev-parse','--absolute-git-dir'])).trim();
  for(const marker of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','index.lock'])
    check(!await lstat(path.join(gitDir,marker)).catch(()=>null),'请先完成其他 Git 操作');
  const temp=path.join(gitDir,'neko-'+randomUUID());
  const env={GIT_INDEX_FILE:temp};
  try{
    await cli(root,state.head?['read-tree','HEAD']:['read-tree','--empty'],'git',env);
    await cli(root,['add','-A','--',...files],'git',env);
    const touched=(await cli(root,['diff','--cached','--name-only','--no-renames','-z'],'git',env)).split('\0').filter(Boolean);
    check(touched.length===files.length&&touched.every(f=>files.includes(f)),'实际变更与勾选范围不一致');
    check((await status(root)).version===state.version,'文件在提交前已改变');
    await cli(root,['commit','-m',message],'git',env);
    const head=(await cli(root,['rev-parse','HEAD'])).trim();
    try{
      check(hash(await cli(root,['ls-files','--stage','-z']))===state.index,'暂存区被其他进程修改');
      await cli(root,['restore','--source='+head,'--staged','--',...files]);
    }catch{throw httpError(409,'提交已成功 '+head.slice(0,10)+'，暂存区同步失败，请检查后再操作');}
    return {head};
  }finally{await rm(temp,{force:true});}
}
export async function gitFlow(task,op,body,options,transaction,suggest){
  const root=task.workspacePath;
  return gitLock(root,async()=>{
    if(op==='rollback')return rollback(task,body,options,transaction);
    if(op==='checkpoint'){
      const tracked=(await cli(root,['ls-files','--cached','--others','--exclude-standard','-z'])).split('\0').filter(Boolean);
      const files=[...new Set(tracked.filter(safe))];
      check(files.length&&files.length<=2000,'手动还原点支持 1–2000 个非敏感文件');
      return {id:await point(task,files,body.label,options)};
    }
    const state=await status(root).catch(async e=>{
      if(op!=='status'||await lstat(path.join(root,'.git')).catch(()=>null))throw e;
      return {files:[],branch:'',version:'',noRepo:true};
    });
    const logged=!('noRepo' in state)&&!!gh&&await cli(root,['auth','status','--hostname','github.com'],gh).then(()=>true,()=>false);
    const prBody=gitText(task,task.delivery?.files?.map(f=>f.path)||[]);
    if(op==='status'){
      const checkpoints=[];
      for(const id of (await history(task)).slice(0,10)){
        const cp=await load(task,id);checkpoints.push({id,label:cp.label,count:cp.entries.length});
      }
      return {...state,checkpoints,logged,prBody};
    }
    if('noRepo' in state||body.version!==state.version)throw httpError(409,'项目状态已改变，请刷新');
    if(op==='pr'){
      const {branch,slug}=state,base=body.base||'main',title=body.title?.trim();
      check(task.stage==='APPROVED'&&state.clean&&logged&&slug&&state.head,'请先通过终审、提交改动并登录 GitHub');
      check(/^[a-zA-Z0-9][\w./-]*$/.test(branch)&&!/^main$|^master$/i.test(branch)&&branch!==base,'请使用独立功能分支');
      check(/^[a-zA-Z0-9][\w./-]*$/.test(base)&&title&&title.length<=160&&!/[\r\n]/.test(title),'请检查目标分支及标题');
      await cli(root,['check-ref-format','--branch',base]);
      check(body.confirm===slug+'@'+state.head,'请确认远端仓库和当前提交');
      await cli(root,['push','origin',state.head+':refs/heads/'+branch]);
      try{
        const url=(await cli(root,['pr','create','--repo',slug,'--base',base,'--head',branch,'--title',title,'--body',prBody,...(body.draft?['--draft']:[])],gh)).trim();
        return {url};
      }catch(e){throw httpError(409,'已推送分支，创建 PR 失败 · '+e.message);}
    }
    const files=body.files;
    check(Array.isArray(files)&&files.length>0&&files.length<=100&&new Set(files).size===files.length,'请勾选 1–100 个变更文件');
    for(const name of files){
      check(state.files.some(f=>f.enabled&&f.name===name),'不可提交此文件，部分暂存请先在 Git 中处理');
      await validateWorkspaceFile(root,name,options);
    }
    if(op==='message'||body.autoGenerateMessage===true){
      const stat=await cli(root,['diff','--no-ext-diff','--stat',...(state.head?['HEAD']:[]),'--',...files]);
      return {message:await suggest(JSON.stringify(files)+'\n'+stat.slice(0,3500))};
    }
    check(op==='commit'&&task.stage==='APPROVED','提交前需要人工终审通过');
    return commit(root,files,body.message,state);
  });
}
