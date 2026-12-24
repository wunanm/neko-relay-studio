import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agents, catModels, nekoQuotaDetailed, runNeko } from '../agents.mjs';
import { catVariants } from '../store.mjs';

function geminiQuota(text) {
  const windows = text.split('\n').flatMap(line => {
    const [group, period, value, resetsAt] = line.split('\t');
    if (group !== 'Gemini Models' || !/^\d+(\.\d+)?%$/.test(value)) return [];
    return [{ period, remaining: parseFloat(value), resetsAt }];
  });
  const weekly = windows.find(w => w.period.startsWith('Weekly'));
  const hourly = windows.find(w => w.period.startsWith('Five Hour'));
  const reason = weekly?.remaining === 0 ? 'NEKO_WEEKLY_LIMIT' : hourly?.remaining === 0 ? 'NEKO_HOURLY_LIMIT'
    : !weekly || !hourly ? 'NEKO_QUOTA_UNKNOWN' : undefined;
  return { windows, reason };
}

// Agy may report conversation totals even on an error. Keep only
// independently measurable increments and never infer a missing zero.
function deltaUsage(native,totals){
  if(!native.threadId)return totals;
  const prev=native.totals;
  if(prev&&totals?.input>=prev.input&&totals.output>=prev.output)
    return {input:totals.input-prev.input,output:totals.output-prev.output,
      ...(totals.cacheRead>=prev.cacheRead&&{cacheRead:totals.cacheRead-prev.cacheRead})};
}

// The reviewer receives a complete, immutable evidence packet from the engine.
export const reviewPreset='neko-review-v1';
export function leanReview({kind,effectivePermissions:permissions,images=undefined,orchestrationMcp=undefined}){
  return kind==='review' && !images?.length && !orchestrationMcp &&
    permissions?.exec==='none' && permissions.toolClasses?.length===0;
}

function interruption(error,native={}){
  if(error.code==='AGY_NOT_STARTED')return {status:'not_started',reason:'EXECUTION_INTERRUPTED'};
  if(error.code!=='AGY_INTERRUPTED'||error.cliExited!==true)return;
  const usage=deltaUsage(native,error.usage);
  return {status:'unknown',reason:'AGY_INTERRUPTED',cliExited:true,...(usage&&{usage})};
}

/**
 * @param {{detect?:()=>Promise<{neko:boolean}>, models?:typeof catModels,
 *   quota?:(port?:number)=>Promise<{text:string,source?:string,reason?:string}>,
 *   invoke?:(input: Parameters<typeof runNeko>[0])=>Promise<{rawResponse:string,usage?:object}>}} [options]
 */
export function createCatTeam({ detect = agents, models = catModels, quota = nekoQuotaDetailed, invoke = runNeko } = {}) {
  let pending, checked = 0, windows;
  const claude=[];
  let claudeWindows=[];
  function make({modelId,displayName},isClaude=false){
    const agentId = 'neko:' + modelId;
    return {
      reviewPreset,contextPresetFor:req=>leanReview(req)?reviewPreset:undefined,agentId, displayName, providerId: 'antigravity', modelId,
      connectionId: 'agy', accessMode: 'cli_session',
      connection: { connectionId: 'agy', configVersion: modelId, accountKey: null },
      capabilities: { tags: ['text'], inputTypes: ['text','image'], tools: [], skills: [], cancelMode: 'best_effort' },
      health: { status: 'checking' },
      prepare: refresh,
      async preparePlanning(recheck=false) {
        await refresh(recheck);
        return this.health;
      },
      async runNative({prompt,signal=undefined,bindAccount,native}) {
        if(signal?.aborted)return {status:'not_started',reason:'EXECUTION_INTERRUPTED'};
        await refresh();
        if (this.health.status!=='available') return {status:'not_started',reason:this.health.reason};
        if (!bindAccount({accountKey:null,quota:{windows,checkedAt:this.health.checkedAt}}))
          return {status:'not_started',reason:'EXECUTION_INTERRUPTED'};
        try {
          const instructions=native.hostProjectChecks
            ? '仅用内置文件工具编辑分配的业务文件。不要调用命令，不得修改测试、依赖和配置。工程构建与验收由宿主统一执行。'
            :native.hostPythonChecks
            ? '本步仅允许内置文件读取、搜索和编辑工具，禁止调用终端、命令和脚本。只修改 assigned 文件。宿主将替你在独立环境编译并执行 pytest，核对写入后立即文字简报，不要自行运行测试。'
            :native.markupPatch||native.assembly?'仅输出所要求的 JSON，不调用任何工具。':native.parallelAuthor
            ? '并行作者副本中暂无同伴的模块，联合构建和测试交由宿主执行。必须只用内置文件工具读取和编辑 assigned 文件，禁止调用终端、命令或脚本。核对写入结果后立即返回文字摘要，未集成前无需运行联调。'
            :native.markupOnly
            ? '此步骤只改静态标记和样式，必须只用内置文件工具，禁止运行终端或命令。宿主将自动运行所有测试。'+
              (native.interrupted?'上轮已中断，保留已写入成果。只核对分配的文件，若已完成则直接简报。':'')
            : '优先用内置文件工具查看和修改，不要用终端读取文件。若前一轮中断，请检查当前成果后完成剩余任务。';
          const {rawResponse,usage:totals}=await invoke({model:agentId,workspacePath:native.workspacePath,
            signal,handoffPrompt:prompt+'\n'+instructions,native});
          // Agy returns conversation totals on --conversation. Never add the previous turn twice.
          const usage=deltaUsage(native,totals);
          return {status:'succeeded',summary:rawResponse,usage,totals};
        } catch (error) {
          checked=0;
          const stopped=interruption(error,native);
          if(stopped)return stopped;
          const reason=['AGY_NO_RESULT','AGY_PROCESS_EXIT','AGY_INVALID_RESULT','AGY_INTERRUPTED'].includes(error.code)?error.code:'AGY_UNCONFIRMED';
          const usage=reason==='AGY_INVALID_RESULT'&&deltaUsage(native,error.usage);
          return {status:'unknown',reason,...(usage&&{usage})};
        }
      },
      async run({ prompt, orchestrationMcp=undefined, images=[], signal=undefined, bindAccount, effectivePermissions=undefined,kind=undefined,onDelta=undefined }) {
        if(signal?.aborted)return {status:'not_started',reason:'EXECUTION_INTERRUPTED'};
        await refresh();
        if ((isClaude&&!claude.includes(this))||this.health.status !== 'available') return { status: 'not_started', reason: this.health.reason };
        const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-gemini-'));
        try {
          if (!bindAccount({ accountKey: null, quota: { windows:isClaude?claudeWindows:windows, checkedAt: this.health.checkedAt } })) {
            return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' };
          }
          const { rawResponse, usage } = await invoke({
            model: agentId, workspacePath, signal, textOnly: true, consultation:kind==='consultation'||leanReview({kind,effectivePermissions,images,orchestrationMcp}),...(kind==='consultation'&&{onDelta}), ...(images?.length&&{images}),
            handoffPrompt: kind==='consultation'?prompt:(effectivePermissions?.toolClasses?.length
              ? '仅返回要求的文件块或 Neko 工具 JSON，由 Neko 操作快照。不要自行访问本机或使用外部工具。\n'
              : '仅根据以下内容及附图直接作答，不使用工具、不读写文件。\n') + prompt
          });
          return { status: 'succeeded', summary: rawResponse, usage };
        } catch (e) {
          checked = 0;
          const stopped=interruption(e);
          if(stopped)return stopped;
          if(e.code==='AGY_INVALID_RESULT'&&e.usage)return {status:'unknown',usage:e.usage};
          if (e.message === '猫猫额度受限') return { status: 'failed', reason: 'NEKO_QUOTA_EXHAUSTED' };
          if (e.message === '猫猫 CLI 需要登录') return { status: 'failed', reason: 'NEKO_LOGIN_REQUIRED' };
          return { status: 'unknown' };
        } finally {
          await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
        }
      }
    };
  }
  const members=catVariants.map(row=>make(row));

  // All Gemini tiers share one Gemini quota. Never use the Claude/GPT pool as a fallback.
  async function check(force) {
    let reason = 'NEKO_MISSING', rows = [];
    let claudeLogin=false;
    claudeWindows=[];
    if ((await detect()).neko) {
      const [catalog, result] = await Promise.all([models(0,undefined,force), quota()]);
      rows = catalog;
      claudeLogin=result.text.includes('需要登录');
      claudeWindows=result.text.split('\n').flatMap(line=>{
        const [pool,period,value,resetsAt]=line.split('\t');
        return /claude/i.test(pool)&&/^\d+(\.\d+)?%$/.test(value)?[{period,remaining:parseFloat(value),resetsAt}]:[];
      });
      ({ windows, reason } = geminiQuota(result.text));
      if (result.text.includes('需要登录')) reason = 'NEKO_LOGIN_REQUIRED';
    }
    // Only the live catalog can enable Claude. Never borrow Gemini's quota.
    const options=rows.filter(r=>/^neko:claude-[a-zA-Z0-9._-]+$/.test(r.id)).map(r=>{
      const modelId=r.id.slice(5);
      const a=claude.find(c=>c.agentId===r.id)??make({modelId,displayName:'小克'},true);
      const remaining=claudeWindows.length?Math.min(...claudeWindows.map(w=>w.remaining)):undefined;
      const reason=claudeLogin?'NEKO_LOGIN_REQUIRED':remaining===0?'NEKO_QUOTA_EXHAUSTED':undefined;
      a.health={status:reason?'unavailable':'available',remaining,reason,checkedAt:new Date().toISOString()};
      return a;
    });
    claude.splice(0,claude.length,...options);
    checked = Date.now();
    for (const member of members) {
      const issue = reason || (!rows.some(row => row.id === member.agentId) ? 'NEKO_MODEL_UNAVAILABLE' : undefined);
      member.health = { status: issue ? 'unavailable' : 'available', reason: issue,
        remaining: windows?.length ? Math.min(...windows.map(w => w.remaining)) : undefined, checkedAt: new Date(checked).toISOString() };
    }
  }
  function refresh(recheck=false) {
    if (!recheck && Date.now() - checked < 60_000) return;
    return pending ??= check(recheck).finally(() => { pending = undefined; });
  }
  return { members, refresh, claude };
}
