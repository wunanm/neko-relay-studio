import {Worker} from 'node:worker_threads';
import {isDeepStrictEqual} from 'node:util';
import {buildModules} from './moduleBuild.mjs';
import {sha256} from './workspace/manifest.mjs';

async function evaluate(modules,inputs,signal){
  signal?.throwIfAborted();
  const worker=new Worker(new URL('./isolatedJsWorker.mjs',import.meta.url),{
    workerData:{modules,inputs},env:{},execArgv:[],
    resourceLimits:{maxOldGenerationSizeMb:96,maxYoungGenerationSizeMb:12,stackSizeMb:4}
  });
  let abort,timer;
  try{
    return await new Promise((resolve,reject)=>{
      abort=()=>reject(signal.reason);
      signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>reject(Error('GUEST_TIMEOUT')),Math.min(20000,5000+inputs.length*1200));
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',()=>reject(Error('GUEST_EXIT')));
      if(signal?.aborted)abort();
    });
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    await worker.terminate();
  }
}
function compare(row,files,response){
  if(row.kind==='call')return Object.hasOwn(response,'value')&&isDeepStrictEqual(response.value,row.expected);
  if(row.kind==='throws')return typeof response.thrown==='string'&&response.thrown===row.expected;
  if(typeof files[row.file]!=='string')return false;
  if(row.kind==='contains'||row.kind==='excludes')return files[row.file].includes(row.expected)===(row.kind==='contains');
  return false;
}
/**
 * @returns {Promise<{engine:string, testHash:string, status:string, tests:number, exitCode:number,
 *   cases?:{id:string, status:string}[], detail?:string, failure?:{summary:string, paths:string[]}}>}
 */
export async function isolatedTests(files,suite,signal,access){
  const calls=suite.cases.filter(c=>c.kind==='call'||c.kind==='throws');
  const testHash=sha256(suite.source),engine='QuickJS WASM';
  const incomplete=detail=>({engine,status:'failed',exitCode:1,tests:0,testHash,detail});
  try{
    const modules=Object.create(null);
    for(const file of new Set(calls.map(c=>c.file))){
      const compiled=await buildModules(files,[file],signal,{isolated:true,access});
      if(!compiled.program)return incomplete('仅支持隔离快照中的自包含函数。请检查相对导入和外部依赖。');
      modules[file]=compiled.program;
    }
    const input=calls.map(({file,input})=>({file,input}));
    const results=calls.length?await evaluate(modules,input,signal):[];
    let i=0;
    const failed=[];
    const cases=suite.cases.map(row=>{
      const result=(row.kind==='call'||row.kind==='throws')?results[i++]:null;
      const passed=compare(row,files,result);
      if(!passed)failed.push(row);
      return {id:row.id,status:passed?'passed':'failed'};
    });
    if(!cases.length)return incomplete('没有可在隔离运行时中执行的用例。');
    const passed=!failed.length;
    const summary=failed.map(c=>c.file+' · '+c.title+' 未通过').join('\n').slice(0,1200);
    return {engine,testHash,cases,tests:cases.length,status:passed?'passed':'failed',exitCode:passed?0:1,
      ...(!passed&&{detail:summary,failure:{summary,paths:[...new Set(failed.map(c=>c.file))]}})};
  }catch{
    signal?.throwIfAborted();
    return incomplete('隔离运行时不可用或超时，未转到系统解释器执行。');
  }
}

// An objection is data, never source code. No filesystem fallback or new module access.
export async function reproduceReview(files, objection, requirement, signal) {
  if (!objection || objection.length > 4096) return {status:'incomplete'};
  try {
    const row=JSON.parse(objection);
    const {file,input,expected,issue,criterion}=row;
    if (typeof file!=='string' || !Object.hasOwn(files,file) || !/\.[cm]?[jt]s$/.test(file) ||
        !Array.isArray(input) || input.length>12 || typeof input[0]!=='string' ||
        !/^[a-zA-Z_$][\w$]{0,100}$/.test(input[0]) || Object.hasOwn(Object.prototype,input[0]) ||
        typeof issue!=='string' || !issue.trim() || issue.length>600 || !Object.hasOwn(row,'expected') ||
        typeof criterion!=='string' || !criterion.trim() || !requirement.includes(criterion)) {
      return {status:'incomplete'};
    }
    const built=await buildModules(files,[file],signal,{isolated:true});
    if(!built.program) return {status:'unsupported'};
    const [actual]=await evaluate({[file]:built.program},[{file,input}],signal);
    if(!actual || !Object.hasOwn(actual,'value'))return {status:'unsupported'};
    const different=!isDeepStrictEqual(actual.value,expected);
    return {status:different?'different':'matched',file,issue,criterion,
      actual:JSON.stringify(actual.value).slice(0,500)};
  } catch {return {status:'incomplete'};}
}
