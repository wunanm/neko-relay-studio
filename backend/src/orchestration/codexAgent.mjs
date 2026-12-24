import { setTimeout as wait } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CODEX_MODEL } from '../bridges.mjs';
import { codexStream } from '../codexStream.mjs';
import {patchSchema} from './integration.mjs';
import { reviewSchema } from './review.mjs';
import { codexLimits, windowsFor, remainingPercent } from '../limits.mjs';

// codexStream returns null only before turn/start. The account callback
// can persist a dispatch marker, so never repeat a handshake once entered.
/** @typedef {(ms:number, value:undefined, options:{signal?:AbortSignal})=>Promise<void>|void} RetryDelay */
/** @param {RetryDelay} [sleep] */
export async function openTurn(options,stream=codexStream,sleep=wait){
  let checked=false;
  const request={...options,beforeTurn(...args){
    checked=true;
    return options.beforeTurn(...args);
  }};
  const {signal}=options;
  signal?.throwIfAborted();
  const first=await stream(request);
  if(first!==null||checked)return first;
  signal?.throwIfAborted();
  await sleep(800,undefined,{signal});
  signal?.throwIfAborted();
  return stream(request);
}

// Retry only thread/resume conflicts raised before turn/start. Never fork or steal a writer.
/** @param {RetryDelay} [sleep] */
export async function resumeWhenFree(run,native,signal,sleep=wait) {
  const delays=[500,1500,4000,8000];
  for(let i=0;;i++){
    signal?.throwIfAborted();
    try{return await run();}
    catch(error){
      if(error.code!=='NATIVE_SESSION_BUSY'||!native.threadId||i===delays.length)throw error;
      native.onEvent({kind:'resume',status:'running'});
      await sleep(delays[i],undefined,{signal});
    }
  }
}

export function subscription(account, limits) {
  if (account?.type !== 'chatgpt' || !account.email) return { reason: 'CHATGPT_LOGIN_REQUIRED' };
  const windows = windowsFor(limits);
  const remaining = remainingPercent(windows);
  if (remaining == null) return { reason: 'UNKNOWN_RESOURCE_BLOCKED' };
  if (remaining <= 0) return { reason: 'QUOTA_EXHAUSTED' };
  const accountKey = createHash('sha256').update('codex:' + account.email.toLowerCase()).digest('hex').slice(0, 24);
  return { accountKey, quota: { windows, remaining, checkedAt: new Date().toISOString() } };
}

// Reuse the CLI login without passing credentials or project files to the model.
function interrupted(error){
  return {status:'unknown',...(error?.code==='CLI_INTERRUPTED'&&error.cliExited===true&&{reason:'CLI_INTERRUPTED',cliExited:true})};
}
/** @param {{model?:string, effort?:string}} [options] */
export function codexAgent({model=CODEX_MODEL,effort}={}) {
  return {
    agentId: 'codex', displayName: 'Codex', providerId: 'openai', modelId: model, reasoningEffort:effort,
    connectionId: 'codex-cli', accessMode: 'cli_session',
    connection: { connectionId: 'codex-cli', configVersion: effort ? model+'/'+effort : model, accountKey: null },
    health: { status: 'available' },
    capabilities: { tags: ['text'], inputTypes: ['text','image'], tools: [], skills: [], cancelMode: 'best_effort' },
    structuredReview: true,
    structuredPlan: true,
    async runNative({prompt,images,signal,orchestrationMcp,bindAccount,onRequestId,native,previousAccount}) {
      let catalogDir;
      let authorized=false,reason='CODEX_NOT_READY';
      try {
        if(native.assembly)catalogDir=await mkdtemp(path.join(tmpdir(),'neko-schema-'));
        const result=await resumeWhenFree(()=>openTurn({workspacePath:native.workspacePath,handoffPrompt:prompt,
          model,images,signal,orchestrationMcp,onRequestId,native,textOnly:!!native.assembly,catalogDir,
          outputSchema:native.incremental?patchSchema:native.assembly?{type:'object',properties:{code:{type:'string'}},required:['code'],additionalProperties:false}:undefined,
          reasoningEffort:effort??'low',onDelta(){},
          beforeTurn(account,limits) {
            const info=subscription(account,limits);
            reason=info.reason??'CONNECTION_CHANGED';
            authorized=!info.reason && (!previousAccount||previousAccount===info.accountKey) && bindAccount(info);
            return authorized;
          }}),native,signal);
        if (!result) return {status:'not_started',reason};
        return {status:'succeeded',summary:result.rawResponse,usage:result.usage,totals:result.totals,receipt:result.turnId};
      } catch (error) {
        if (!authorized && error.code==='NATIVE_SESSION_BUSY') reason=error.code;
        return authorized?interrupted(error):{status:'not_started',reason};
      } finally {
        if(catalogDir)await rm(catalogDir,{recursive:true,force:true}).catch(()=>{});
      }
    },
    async preparePlanning(recheck=false) {
      const { windows } = await codexLimits(0,recheck?24000:8000);
      const remaining = remainingPercent(windows);
      const reason = remaining == null ? 'CODEX_NOT_READY' : remaining <= 0 ? 'QUOTA_EXHAUSTED' : undefined;
      return { status: reason ? 'unavailable' : 'available', reason, remaining, checkedAt: new Date().toISOString() };
    },
    async run({ prompt, images, signal, reasoningEffort=undefined, orchestrationMcp=undefined, bindAccount, kind, outputSchema, onRequestId=undefined, onDelta }) {
      let workspacePath, authorized = false, reason = 'CODEX_NOT_READY';
      try {
        workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-codex-'));
        const result = await openTurn({
          workspacePath, handoffPrompt: prompt, model, images,
          reasoningEffort: reasoningEffort ?? effort ?? (kind === 'execution' ? 'low' : 'medium'),
          outputSchema: kind === 'review' ? reviewSchema : outputSchema,
          textOnly: true, signal, orchestrationMcp, onRequestId, onDelta,
          beforeTurn(account, limits) {
            const info = subscription(account, limits);
            reason = info.reason ?? 'EXECUTION_INTERRUPTED';
            authorized = !info.reason && bindAccount(info);
            return authorized;
          }
        });
        if (!result) return { status: 'not_started', reason };
        return { status: 'succeeded', summary: result.rawResponse, usage: result.usage, receipt: result.turnId };
      } catch (error) {
        return authorized ? interrupted(error) : { status: 'not_started', reason };
      } finally {
        if (workspacePath) await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
