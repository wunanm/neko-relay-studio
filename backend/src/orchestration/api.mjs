import {memberRegistry} from './drivers/memberRegistry.mjs';
import {collaborationRecords,consultationContext,recentHistory} from './consultation.mjs';
import {reviewSettings,verifyReview} from './reviewBatches.mjs';
import {checkEnvironment,requireEnvironment} from './environment.mjs';
import {requestedAdapter,projectTargets,usesProjectTests} from './adapterCatalog.mjs';
import {inspectProject} from './projectInspection.mjs';
import {terminalTarget} from './workspace/checkpoint.mjs';
import {historyPage} from './terminalJournal.mjs';
import {appendTerminal} from './nativeConsole.mjs';
import {expandDirectories,verifyDirectories} from './directoryOps.mjs';
import {notifier} from './notifications.mjs';
import {checkExtras,includeExtras} from './reviewedChanges.mjs';
import {scopePreview,resolveScope} from './scopeReview.mjs';
import {prepareLockedPython} from './pythonLock.mjs';
import {gitDelivery} from './gitDelivery.mjs';
import {recoverWrite} from './writeback.mjs';
import { mobile } from './mobile.mjs';
import {discover,checkDiscovery,discoveryAccess} from './exploration.mjs';
import {authorizeNative,verifyNativeProject} from './native.mjs';
import { existsSync,statSync } from 'node:fs';
import {readFile,mkdir} from 'node:fs/promises';
import {imagePaths} from '../media.mjs';
import { ageHolds, reconcile } from './settlement.mjs';
import { acknowledge, connectionFailure, restore } from './recovery.mjs';
import { explore,prepareContext,contextImages } from './projectContext.mjs';
import { teamSettings } from './team.mjs';
import { inspectReplan, prepareReplan, revise, amendTask, proposeContinuation } from './replan.mjs';
import {loadBaseline} from './workspace/baseline.mjs';
import { planDigest } from './planner.mjs';
import { projectTree,resolveScripts,scriptCatalog } from './projectScripts.mjs';
import { names, projectPlan, snapshot, checkBaseline, applyProject } from './project.mjs';
import { interrupted, selectWinner } from './graph.mjs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {retainedPaths,requestedOps,checkOpsBase,checkOperations} from './fileOps.mjs';
import {resolveMerge,integratedFiles,verifyContributors} from './merge.mjs';
import { validateWorkspaceFile } from '../handoffBuilder.mjs';
import { subtaskGrant } from './taskOperations.mjs';
import { createEngine, documentContext, reviewPlan, singlePlan } from './engine.mjs';
import { transition } from './workflow.mjs';
import { codexAgent } from './codexAgent.mjs';
import {externalCliAgents} from './externalCli.mjs';
import {cliCapabilities} from './cliContract.mjs';
import {channelDirectory,bindMember} from './drivers/channelMembers.mjs';
import { createCatTeam } from './catAgents.mjs';
import { textAgents } from './textAgents.mjs';
import { createApiStore } from './apiStore.mjs';

const text = s => typeof s === 'string' && s.trim().length > 0;
const positive = n => Number.isSafeInteger(n) && n > 0;
const hash = value => createHash('sha256').update(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function stage(status) {
  if (['draft', 'planning', 'awaiting_approval', 'queued'].includes(status)) return 'CREATED';
  if (['running','reconnecting'].includes(status)) return 'GPT_WORKING';
  if (['verifying','testing','awaiting_test','awaiting_selection', 'awaiting_merge_approval', 'needs_revision'].includes(status)) return 'IN_REVIEW';
  return status==='rejected' ? 'REJECTED' : status === 'completed' ? 'APPROVED' : 'FAILED';
}

// Tool replies may contain source excerpts and test output. Keep them in the scheduler store.
function publicTask(task) {
  if (!task.orchestration?.functionHistory&&!task.orchestration?.localReceipts) return task;
  const {functionHistory,localReceipts,...orchestration}=task.orchestration;
  return {...task,orchestration};
}

import {catSeat} from '../store.mjs';
function createTask(input, ctx) {
  const { title, command, workspacePath, mode, customPlan, collaboration, singleAgent, selection = {},
    approvalPolicy = {}, preference = 'balanced', budgets = {} } = input;
  if (!text(title) || !text(command) || !['smart', 'single', 'custom'].includes(mode) ||
      (customPlan !== undefined && mode !== 'custom') ||
      !['balanced', 'quality', 'economy', 'speed'].includes(preference)) {
    fail(400, 'INVALID_TASK', '请检查标题、需求、任务模式和偏好');
  }
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
      (selection.autoHandoff !== undefined && (typeof selection.autoHandoff !== 'boolean' ||
        mode !== 'smart' || (selection.autoHandoff && !selection.candidates?.length))) ||
      [selection.candidates, selection.preferred].some(list => list != null && (!Array.isArray(list) || !list.every(text))) ||
      (mode === 'single' ? !text(singleAgent) || selection.candidates?.length === 0 ||
        [...(selection.candidates ?? []), ...(selection.preferred ?? [])].some(id => id !== singleAgent)
        : singleAgent !== undefined)) {
    fail(400, 'INVALID_SELECTION', '成员选择与任务模式冲突');
  }
  if(input.planning?.exploration!==undefined){
    const p=input.planning;
    if(mode!=='smart'||p.engineering!==true||p.proposeFiles!==true||p.generateTests!==true||p.files?.length||p.references?.length||p.test||
      p.native||p.fileOps||p.directoryOps||p.mcp||p.live||p.adapter||p.visual||p.pytest||p.python||p.targets||input.automation?.autoDeliver||input.context)
      fail(400,'INVALID_EXPLORATION','开放检索只在智能工程隔离快照中可用，写入需另行确认。');
  }
  if (input.planning?.textOnly!==undefined){
    const p=input.planning;
    if(mode!=='smart'||!input.team||p.textOnly!==true||p.proposeFiles!==false||p.generateTests!==false||
      p.files?.length||p.references?.length||p.test||input.context||input.automation||
      Object.keys(p).some(k=>!['textOnly','proposeFiles','generateTests','files','references','test','subtasks'].includes(k)))
      fail(400,'TEXT_ONLY','文本任务不能包含文件、测试或工程授权。');
    if(input.team.mode!=='auto'&&input.team.size<2)fail(400,'TEAM_SIZE','指定智能文本团队至少需要两位成员。');
  }
  if (collaboration !== undefined) {
    const { author, reviewer, maxReworks = 0 } = collaboration ?? {};
    if (mode !== 'custom' || customPlan !== undefined || !text(author) || !text(reviewer) ||
        catSeat(author) === catSeat(reviewer) || ![0, 1].includes(maxReworks) ||
        (selection.candidates && ![author, reviewer].every(id => selection.candidates.includes(id)))) {
      fail(400, 'INVALID_COLLABORATION', '协作需要两位不同的授权成员，最多返工一次');
    }
  }
  const approval = { plan: approvalPolicy?.plan ?? 'required', merge: approvalPolicy?.merge ?? 'required' };
  if (!Object.values(approval).every(v => ['required', 'auto'].includes(v))) {
    fail(400, 'INVALID_APPROVAL_POLICY', '审批方式无效');
  }
  const { maxCalls = 12, maxWallMs = 900000, maxTokens, maxIntegrationTokens, maxCost } = budgets ?? {};
  if ((maxIntegrationTokens!==undefined&&!positive(maxIntegrationTokens)) || !positive(maxCalls) || !positive(maxWallMs) || (maxTokens !== undefined && !positive(maxTokens)) ||
      (maxCost !== undefined && !(Number.isFinite(maxCost?.amount) && maxCost.amount >= 0 && text(maxCost.currency)))) {
    fail(400, 'INVALID_BUDGET', '预算上限无效');
  }
  const grantsAllowed = input.unknownResources?.grantsAllowed === true;
  const allowedKinds = grantsAllowed ? input.unknownResources.allowedKinds : [];
  if (grantsAllowed && (!Array.isArray(allowedKinds) || !allowedKinds.length ||
      !allowedKinds.every(k => ['unknown_quota', 'unknown_cost'].includes(k) && ctx.allowedKinds.includes(k)))) {
    fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '该授权类型未启用');
  }
  if(input.planning?.adapter!==undefined&&(mode!=='smart'||input.planning.engineering!==true))
    fail(400,'INVALID_ADAPTER','工程适配器需要智能工程模式。');
  const pytest=input.planning?.pytest===true;
  const projectTests=usesProjectTests(input.planning?.adapter);
  if(input.planning?.targets!==undefined&&!projectTests)
    fail(400,'INVALID_PROJECT_TARGETS','工程目录必须配合 Go、Rust 或联合验收使用。');
  if(input.planning?.pytest!==undefined&&(!pytest||mode!=='smart'||input.planning.engineering!==true||!input.planning.native||
      input.planning.adapter!=='python'||input.planning.generateTests||input.planning.test||input.planning.live||input.planning.visual))
    fail(400,'INVALID_PYTEST','pytest 需要独立的原生 Python 工程及项目自带测试。');
  const generateTests = mode === 'smart' && !input.planning?.test && input.planning?.generateTests === true;
  const automation = input.automation??(pytest||projectTests?{maxReworks:2,autoDeliver:false}:undefined);
  if (automation !== undefined) {
    const test = mode === 'smart' ? input.planning?.test : input.project?.test;
    if ((!pytest && !projectTests && !generateTests && (!text(test) || !/\.(?:test|spec)\.[cm]?js$/i.test(test))) ||
        (automation?.visualReserve!==undefined && (![1,2].includes(automation.visualReserve) || !generateTests || input.planning?.visual!==true)) ||
        ![1, 2].includes(automation?.maxReworks) || typeof automation.autoDeliver !== 'boolean') {
      fail(400, 'INVALID_AUTOMATION', '自主验收需要指定测试或启用生成用例，并设置返工上限和交付方式');
    }
  }
  const draft = {
    schemaVersion: 1, mode, status: 'draft', planVersion: 0,
    selection: { candidates: mode === 'single' ? [singleAgent] : selection.candidates ?? null,
      preferred: selection.preferred ?? [], ...(selection.autoHandoff && { autoHandoff: true }) },
    policy: { preference, approval,
      ...(automation && { automation: { maxReworks: automation.maxReworks, ...(automation.visualReserve&&{visualReserve:automation.visualReserve}), autoDeliver: automation.autoDeliver } }),
      budgets: { maxCalls, maxWallMs, maxTokens, maxIntegrationTokens, maxCost: maxCost && { amount: maxCost.amount, currency: maxCost.currency } },
      requiredGates: ctx.requiredGates, unknownResources: { grantsAllowed, allowedKinds } },
    grants: [], attempts: [], invocations: [], approvals: [], acceptance: [], evidence: [], decisions: [], events: []
  };
  let state = transition(draft, { type: 'plan' });
  if(ctx.memory)state.memory=ctx.memory;
  if (mode === 'smart') {
    const { files = [], references = [], test, proposeFiles = false } = input.planning ?? {};
    if (approval.plan !== 'required' || approval.merge !== 'required' || typeof proposeFiles !== 'boolean') {
      fail(400, 'INVALID_APPROVAL_POLICY', '智能编排需要确认计划和交付');
    }
    const batchReview=reviewSettings(input.planning);
    state.planning = { ...(batchReview&&{batchReview}),...(input.planning?.textOnly&&{textOnly:true}),files: names(files,batchReview), references: names(references),
      test: test ? names([test])[0] : null, proposeFiles, generateTests, browser: generateTests && !input.planning?.exploration && ctx.browser };
    if(input.planning?.subtasks){
      state.planning.subtasks=subtaskGrant(input.planning.subtasks,state.selection.candidates??[],ctx.env);
      if(state.planning.subtasks.fileDrafts&&(input.planning.engineering!==true||input.planning.textOnly||automation?.autoDeliver||
          input.planning.fileOps||input.planning.live||!(generateTests||test||pytest||projectTests)))
        fail(400,'INVALID_SUBTASK_GRANT','文件提案需要独立验收和手动交付的工程，不能同时授权删除、重命名或本机脚本。');
    }
    if(input.planning?.visual===true){
      if(!state.planning.browser||!input.context?.images?.length)fail(400,'VISUAL_TARGET_REQUIRED','按图验收需要第一张目标图和桌面端自动生成的页面用例。');
      state.planning.visual=true;
    }
    if (input.planning?.engineering === true) {
      if (!input.team) fail(400, 'INVALID_TEAM', '自主工程需要使用团队安排，可选一人。');
      state.planning.engineering = true;
      if (input.planning.native===true) {
        state.planning.native=true;
        if (state.policy.automation) state.policy.automation.autoDeliver=false;
      }
      if(input.planning.fileOps!==undefined)state.planning.fileOps=requestedOps(input.planning.fileOps,state.planning);
      if(pytest)state.planning.pytest=true;
      const settings={...state.planning,adapter:input.planning.adapter,targets:input.planning.targets,
        python:input.planning.python,live:!!input.planning.live};
      const adapter=requestedAdapter(settings,ctx.pythonAvailable);
      if(adapter==='python')state.planning.python=true;
      if(projectTests)state.planning.projectTests=projectTargets(settings);
      const min=input.planning.minFunctionCases;
      if(min!==undefined){
        const targets=retainedPaths(state.planning);
        if(!generateTests||!Number.isInteger(min)||min<1||!targets.length||targets.length*min>12||
          input.planning.live||input.planning.visual||!targets.every(f=>state.planning.python?/\.py$/.test(f):/\.(?:[cm]?js|m?ts)$/i.test(f)))
          fail(400,'INVALID_TEST_POLICY','函数验收必须指定可执行的模块和每个模块的最少用例数，合计最多 12 项。');
        state.planning.minFunctionCases=min;
      }
    }else if(input.planning?.fileOps!==undefined){
      fail(400,'INVALID_FILE_OPERATION','删除和重命名需要原生工程。');
    }
    if (input.team !== undefined) {
      state.planning.team=teamSettings(input.team,state.selection,maxCalls,ctx.agents);
      state.selection.autoHandoff=state.planning.team.alternates.length>0;
    }
    state.nodeStates = { planning: { status: 'pending' } };
  }
  const spec = input.project;
  if (spec !== undefined) {
    if (mode !== 'custom' || collaboration || customPlan || approval.plan !== 'required' || approval.merge !== 'required') {
      fail(400, 'INVALID_PROJECT', '项目任务需要分别确认计划和文件交付');
    }
    const { plan, project } = projectPlan(command, spec);
    if(new Set(spec.members.map(catSeat)).size!==spec.members.length)fail(400,'INVALID_TEAM','同一角色不能占用多个席位。');
    if (selection.candidates && spec.members.some(id => !selection.candidates.includes(id))) {
      fail(400, 'INVALID_SELECTION', '成员不在候选范围');
    }
    state.selection.candidates = spec.members;
    state.project = project;
    state.workflow = plan.strategy === 'review_loop' ? 'independent_review' : 'project';
    ctx.writeScopes = project.files;
    state = transition(state, { type: 'planReady', plan }, { ...ctx, planHash: planDigest({ ...state, plan }, hash) });
  }
  const plan = collaboration ? reviewPlan(command, collaboration) : mode === 'single' ? singlePlan(command) : customPlan;
  if (collaboration) state.workflow = 'independent_review';
  if (plan !== undefined) {
    if (customPlan && customPlan.nodes?.some?.(n => n?.writeScope?.length)) {
      fail(400, 'INVALID_PROJECT', '文件任务请使用有明确写入范围的开发模板');
    }
    state = transition(state, { type: 'planReady', plan }, { ...ctx, planHash: planDigest({ ...state, plan }, hash) });
  }
  return { id: 'core-' + randomUUID(), title, command, workspacePath, createdAt: ctx.now,
    stateAuthority: 'orchestration', orchestration: state };
}

// The ledger adapter verifies account binding and caps and releases unused holds
// on revoke. Both operations must be synchronous in the task's transaction.
function changeGrant(task, action, input, ctx, resources, db) {
  const { grants, policy, status } = task.orchestration;
  if (!resources) fail(503, 'GRANTS_UNAVAILABLE', '资源授权服务尚未接入');
  if (!text(input.reason)) fail(400, 'INVALID_GRANT', '需要说明原因');
  if (action !== 'grants') {
    const grant = grants.find(g => g.id === action.split('/')[1]);
    if (!grant) fail(404, 'GRANT_NOT_FOUND', '授权不存在');
    if (grant.revokedAt) fail(409, 'GRANT_REVOKED', '授权已经撤销');
    if (resources.releaseUnused(db, task.id, grant.id) !== true) {
      fail(409, 'REVOKE_PENDING', '未能释放尚未开始的预留');
    }
    Object.assign(grant, { revokedAt: ctx.now, revokedBy: ctx.actor, revokeReason: input.reason });
    return;
  }

  const { kind, providerId, connection, resourceKeys, limits, expiresAt, capId } = input;
  if (!policy.unknownResources.allowedKinds.includes(kind) || !ctx.allowedKinds.includes(kind) ||
      ['completed', 'failed', 'cancelled', 'rejected', 'cancelling', 'needs_revision'].includes(status)) {
    fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '任务不允许该授权');
  }
  if (!text(providerId) || !text(connection?.connectionId) || !text(connection.accountKey) ||
      !(text(connection.configVersion) || Number.isSafeInteger(connection.configVersion)) || !Array.isArray(resourceKeys) || !resourceKeys.length ||
      !resourceKeys.every(text) || !positive(limits?.maxCalls) || !positive(limits.maxWallMs) ||
      (limits.maxTokens !== undefined && !positive(limits.maxTokens)) ||
      !text(expiresAt) || !(Date.parse(expiresAt) > Date.parse(ctx.now))) {
    fail(400, 'INVALID_GRANT', '请检查连接、资源、上限和到期时间');
  }
  const { connectionId, configVersion, accountKey } = connection;
  const scope = { taskId: task.id, providerId, resourceKeys, connection: { connectionId, configVersion, accountKey } };
  const verified = resources.verifyGrant(db, scope, kind, capId, policy.budgets);
  if (verified?.authorized !== true) fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '资源账户未通过核验');
  const cap = verified.providerSpendCap;
  if (kind === 'unknown_cost' && (!text(capId) || cap?.capId !== capId ||
      !Number.isFinite(cap.amount) || cap.amount <= 0 || !text(cap.currency) ||
      !['provider', 'gateway'].includes(cap.enforcement) || !text(cap.verificationMethod) ||
      !text(cap.source) || !(Date.parse(cap.verifiedAt) <= Date.parse(ctx.now)) ||
      !(Date.parse(cap.expiresAt) >= Date.parse(expiresAt)))) {
    fail(403, 'UNKNOWN_COST_UNENFORCEABLE', '缺少有效费用上限');
  }
  const { maxCalls, maxWallMs, maxTokens } = limits;
  grants.push({ id: 'grant-' + randomUUID(), kind, scope, limits: { maxCalls, maxWallMs, maxTokens },
    providerSpendCap: kind === 'unknown_cost' ? { capId, amount: cap.amount, currency: cap.currency,
      source: cap.source, enforcement: cap.enforcement, verifiedAt: cap.verifiedAt,
      verificationMethod: cap.verificationMethod, expiresAt: cap.expiresAt } : null, approvedBy: ctx.actor, approvedAt: ctx.now,
    expiresAt, reason: input.reason });
}

export function createOrchestrationApi({ dataFile, broadcast, writeScopes = [], requiredGates = [],
  onWriteback=undefined, nativeHome=path.join(path.dirname(dataFile),'native'),
  fileOptions = /** @type {{includeOutputs?:string[], protectedPaths?:string[]}} */ ({}),
  mcp=undefined, pythonExecutable=undefined, pythonWheels=process.env.NEKO_PYTHON_WHEELS,
  cardsAllowed=async()=>false, legacyTask=undefined, projectBook=undefined, memberHub=undefined, phone=undefined, skills=undefined, schedulingWeights=undefined,
  env = process.env, localAgents = [], checks = {}, browser=undefined, isOnline=undefined, registry=undefined,
  connections=undefined, resources=undefined, integrationContext=undefined, store = createApiStore(path.join(path.dirname(dataFile), 'orchestration.sqlite'),broadcast) }) {
  /** @type {Array<(ReturnType<typeof textAgents>[number] | ReturnType<typeof codexAgent>
   *  | ReturnType<typeof createCatTeam>['members'][number] | ReturnType<typeof externalCliAgents>[number])
   *  & {explicit?:boolean, accessMode?:string, metered?:boolean, priced?:boolean}>} */
  const models = textAgents(env, resources?.accounts, resources?.direct);
  // Both the legacy project hub and the task composer edit the same book.
  projectBook?.onMemoryChange?.((root,notes)=>store.experience?.vectors.prune(root,notes));
  if (env.NEKO_CODEX_ENABLED === '1') models.push(codexAgent());
  const cats = env.NEKO_AGY_ENABLED === '1' ? createCatTeam() : null;
  if (cats) models.push(...cats.members);
  const extraCli=externalCliAgents(env);
  models.push(...extraCli);
  for(const agent of models)agent.capabilities=cliCapabilities(agent);
  let external=[];
  const agents = [...localAgents, ...models];
  const syncAgents=()=>agents.splice(0,agents.length,...localAgents,...models,...external);
  if (memberHub) {
    const builtin = models.slice();
    let all = builtin;
    let configured, codexSettings;
    memberHub.bind({
      list:()=>all, refreshCats:(force=false)=>cats?.refresh(force),
      apply({disabled,custom,options}) {
        if (options.codex !== codexSettings) {
          codexSettings = options.codex;
          configured = codexSettings && codexAgent(codexSettings);
        }
        all = [...builtin.map(a=>a.agentId==='codex' && configured ? configured : a), ...custom];
        models.splice(0,models.length,...all.filter(a=>!disabled.includes(a.agentId)));
        syncAgents();
      }
    });
  }
  const options = { includeOutputs:fileOptions.includeOutputs, protectedPaths: [...(fileOptions.protectedPaths ?? []), dataFile,
    ...['', '-wal', '-shm'].map(s => path.join(path.dirname(dataFile), 'orchestration.sqlite' + s))] };
  const pythonAvailable=()=>{
    try{return typeof pythonExecutable==='string'&&path.isAbsolute(pythonExecutable)&&
      !!statSync(pythonExecutable,{throwIfNoEntry:false})?.isFile()}catch{return false}
  };
  const inspect=root=>inspectProject(root,options,{pythonConfigured:pythonAvailable(),pytestConfigured:!!pythonWheels&&pythonAvailable(),browser:!!browser});
  const environment=(root,project,native,signal)=>checkEnvironment({
    root,project,native,signal,pythonExecutable,pythonWheels,browser,options
  });
  async function preview(root,request={}){
    await validateRoot(root);
    if(!request||typeof request!=='object'||Array.isArray(request))fail(400,'INVALID_PROJECT','工程设置无效。');
    /**
     * @type {{files:string[], references:string[], test?:string, generateTests:boolean,
     *   pytest?:boolean, python:boolean, projectTests?:ReturnType<typeof projectTargets>,
     *   live?:Awaited<ReturnType<typeof resolveScripts>>}}
     */
    const project={files:names(request.files??[],reviewSettings(request)),references:names(request.references??[]),
      test:request.test?names([request.test])[0]:undefined,generateTests:!request.test&&!request.pytest&&!usesProjectTests(request.adapter),...(request.pytest===true&&{pytest:true}),
      python:request.adapter==='python'||request.python===true};
    if(usesProjectTests(request.adapter)){
      const settings={...request,files:project.files};
      requestedAdapter(settings,pythonAvailable());
      project.projectTests=projectTargets(settings);
    }else if(request.targets!==undefined||request.adapter!==undefined&&!['python','node'].includes(request.adapter))
      fail(400,'UNSUPPORTED_ADAPTER','暂不支持此工程验收方式。');
    if(request.live)project.live=await resolveScripts(root,request.live,options);
    if(!project.projectTests&&(project.pytest||!project.python||request.adapter==='node'))requestedAdapter({...project,adapter:request.adapter,
      python:request.python,native:request.native},pythonAvailable());
    if(project.python&&(project.live||project.test||project.files.some(f=>!/\.py$/i.test(f))))
      fail(400,'INVALID_ADAPTER','Python 函数验收需要纯 Python 文件范围。');
    return environment(root,project,request.native===true);
  }
  const writing = new Set();
  const afterWrite=new Map();
  const routes=new Set();
  let disposed=false;
  const pending=new Map();
  async function recoverDeliveries(){
    for(const row of store.pendingWrites?.()??[]){
      const {id,actor,input}=row;
      if(!store.claimWrite(row)){pending.set(id,'另一进程正在写回此项目，请等它结束后重新打开。');continue}
      try{
        if(!await recoverWrite(get(id),row,store,options,onWriteback))continue;
        // A permission callback belongs to the original session. A phone
        // approval must be re-authorized after reverting the partial batch.
        if(!['desktop','engine','local-user'].includes(actor)){store.dropWrite(row);continue}
        await route('POST','/api/orchestration/tasks/'+id+'/approval',input,actor,undefined,row);
      }catch(e){
        const outstanding=store.pendingWrites().find(r=>r.id===id);
        if(outstanding?.mode==='ready'&&outstanding.token===row.token){
          // The rollback finished but baseline, evidence or authority has
          // changed. Leave the task unapproved for normal review/replanning.
          store.dropWrite(outstanding);
        }else if(outstanding)pending.set(id,e.message);
      }
    }
  }
  const wakes = new Map();
  let opened;
  let closed = false;
  let draining;
  function open() {
    return opened ??= store.open().then(async () => {
      await recoverDeliveries();
      for (const row of store.list()) {
        if (row.status === 'reconnecting') schedule(get(row.id));
        if (['planning','queued','running','verifying','testing','cancelling','paused'].includes(row.status)) {
          const calls=store.flights?store.flights.take(get(row.id)):[];
          if(calls===null)continue; // A live host already monitors the original turn.
          const complete=()=>update(row.id, 'recovery', (task, now) => {
            if(!['planning','queued','running','verifying','testing','cancelling','paused'].includes(task.orchestration.status))return;
            store.terminal?.restore(task);
            const state = task.orchestration;
            if (state.status === 'planning' && !state.planning) return;
            if (state.status === 'paused' && !state.invocations.some(c => ['pending','running'].includes(c.status))) return;
            return interrupted(state, now);
          });
          await engine.finishReceived(get(row.id));
          const current=get(row.id);
          const active=calls.filter(c=>current.orchestration.invocations.some(a=>a.id===c.id&&a.status==='running'));
          if(active.length)engine.rejoin(current,active,complete);
          else complete();
        }
      }
    }).catch(e => { opened = undefined; throw e; });
  }
  function get(id) {
    const task = store.read(id);
    if (!task) fail(404, 'TASK_NOT_FOUND', '找不到编排任务');
    return task;
  }

  function record(task, kind, actor, now) {
    const state = task.orchestration;
    task.updatedAt = now;
    task.stage = stage(state.status);
    if(state.plan?.strategy==='team')state.teamIds=[...new Set(state.plan.nodes.map(n=>state.handoffs?.[n.id]?.to??state.assignments[n.id]))];
    state.events.push({ id: randomUUID(), seq: state.events.length + 1, at: now, actor,
      kind, planVersion: state.planVersion, payload: { status: state.status } });
    return task;
  }

  // In-flight tail for clients joining between two persisted checkpoints.
  const outputTails=new Map();
  const notices=notifier(env,()=>store.notices);
  const historyErrors=new Set();
  function publish(task) {
    const tails=outputTails.get(task.id);
    if(tails){
      for(const key of tails.keys())if(!task.orchestration.invocations.some(c=>c.id===key&&c.status==='running'))tails.delete(key);
      if(!tails.size)outputTails.delete(task.id);
    }
    notices.notify(task);
    sharing?.changed(task.id);
    schedule(task);
    broadcast('orchestration_event', { taskId: task.id, event: task.orchestration.events.at(-1) });
    const { plan, assignments, handoffs, status } = task.orchestration;
    const member = node => handoffs?.[node.id]?.to ?? assignments[node.id];
    const members = plan && (handoffs||task.orchestration.teamIds) ? { teamIds:task.orchestration.teamIds,author: member(plan.nodes[0]),
      reviewer: plan.nodes.length > 1 ? member(plan.nodes.at(-1)) : null } : undefined;
    broadcast('orchestration_snapshot', { taskId: task.id, updatedAt: task.updatedAt, status, members });
  }

  function update(id, kind, step) {
    if(disposed||pending.has(id))return;
    if(writing.has(id)){
      if(!afterWrite.has(id))afterWrite.set(id,[]);
      afterWrite.get(id).push({kind,step});
      return;
    }
    const { task } = store.commit(null, null, db => {
      const current = get(id);
      const now = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
      const state = step(current, now, db);
      if (!state) return;
      const next=proposeContinuation(state,hash,now);
      if(next!==state)kind='continuationProposed';
      current.orchestration = connectionFailure(next, now);
      return record(current, kind, 'engine', now);
    });
    if (task) publish(task);
    return task;
  }
  async function checkCheckpoint(task) {
    const s = task.orchestration;
    if (s.plan && planDigest(s, hash) !== s.planHash) fail(409,'ORCHESTRATION_CONFLICT','已确认的计划发生变化');
    verifyContributors(s,hash);
    if (s.project?.baseline) await checkBaseline(task, options);
    if(s.project?.nativeBase)await verifyNativeProject(nativeHome,task);
    if(s.planning?.discovery)await checkDiscovery(task.workspacePath,s.planning.discovery,options);
  }

  // The database owns the checkpoint. A timer only wakes it and is disposable on shutdown.
  function schedule(task) {
    const { id, orchestration: state } = task;
    clearTimeout(wakes.get(id));
    wakes.delete(id);
    if (closed || state.status !== 'reconnecting') return;
    const { cause, retryAt, at } = state.checkpoint;
    const offline = () => cause !== 'restart' && isOnline && !isOnline();
    const wake = async () => {
      const active = () => !closed && wakes.get(id) === timer;
      if (!active()) return;
      const elapsed = Date.now() - Date.parse(state.startedAt ?? at);
      if (offline() && elapsed < state.policy.budgets.maxWallMs) return schedule(task);
      let reason;
      try {
        if (offline()) reason = 'BUDGET_EXCEEDED';
        else await checkCheckpoint(task);
      } catch (error) { reason = error.code ?? 'WORKSPACE_CHANGED'; }
      if (!active()) return;
      const resumed = update(id, 'checkpointResume', (current, now) => {
        const s = current.orchestration;
        if (s.status !== 'reconnecting' || current.updatedAt !== task.updatedAt) return;
        return reason ? { ...s, status:'blocked', blockedReason:reason, checkpoint:undefined }
          : restore(s, 'engine', now);
      });
      if (resumed) engine.dispatch(resumed);
    };
    const timer = setTimeout(() => wake().catch(e => console.error('Recovery failed', id, e.code)),
      Math.max(offline() ? 1500 : 0, (retryAt ?? 0) - Date.now()));
    wakes.set(id, timer);
  }

  // Reuse the manual merge transaction, including the workspace lock, rollback and idempotency.
  async function deliver(task) {
    const { subjectHash } = task.orchestration;
    try {
      await route('POST', '/api/orchestration/tasks/' + task.id + '/approval', {
        gate: 'merge', decision: 'approve', subjectHash, expectedUpdatedAt: task.updatedAt,
        idempotencyKey: 'auto-' + subjectHash
      }, 'engine');
    } catch (error) {
      update(task.id, 'deliveryBlocked', current => {
        const state = current.orchestration;
        if (state.status !== 'awaiting_merge_approval' || state.subjectHash !== subjectHash) return;
        return { ...state, status: 'blocked', blockedReason: error.code ?? 'DELIVERY_FAILED' };
      });
    }
  }
  // The host supplies provenance. A task request cannot opt into the measured pool.
  const injected=new Set(localAgents.map(a=>a.agentId));
  const originFor=agent=>injected.has(agent.agentId)||env.NEKO_SIMULATION==='1'?'simulation':'measured';
  const withProfiles = pool => pool.map(agent => ({ ...agent, schedulingWeights,
    experienceFor:(node,plan) => store.experience?.lookup({...agent,origin:originFor(agent)},node,plan) }));
  const directoryForChat=()=>channelDirectory(cats&&models.some(a=>cats.members.some(m=>m===a))
    ?[...agents,...cats.claude]:agents);
  // Bound text participants never enter the general planner, project tools or another channel.
  // Suggestions never grant a new API budget or cross the current channel.
  function reviewAlternates(task) {
    const s=task.orchestration;
    if(s.mode!=='custom'||!s.project||s.workflow!=='independent_review')return [];
    const routes=directoryForChat().routes;
    const seats=task.channelId && store.channel(task.channelId).members.map(m=>{
      const profile=routes.get(m.key)?.profile;
      if(profile?.memberId===m.id)return profile.agentId;
    });
    const used=new Set(s.attempts.map(a=>catSeat(a.agentId)));
    return agents.filter(a=>!a.metered&&!a.priced&&!a.explicit&&
      !used.has(catSeat(a.agentId))&&(!seats||seats.includes(a.agentId))&&
      a.health?.status==='available'&&a.health.remaining!==0&&
      a.capabilities?.tags?.includes('text')&&(!a.capabilities.roles||a.capabilities.roles.includes('reviewer')))
      .map(a=>a.agentId);
  }
  function participants(task){
    if(!task?.channelSeats||task.orchestration.project||task.orchestration.planning)return agents;
    const directory=directoryForChat();
    return task.channelSeats.flatMap(m=>{
      const route=directory.routes.get(m.key);
      if(!route||route.profile.memberId!==m.id||route.profile.agentId!==m.agentId)return [];
      const a=bindMember(directory,m,false);
      return [{...a,runNative:undefined}];
    });
  }
  const engine = createEngine({ agents, participants, prepareSeats:async seats=>{
    if(cats&&seats.some(m=>m.agentId.startsWith('neko:')))await cats.refresh();
  },checks, read:get,env, environment, mcp, pythonExecutable, pythonWheels, fileOptions:options,nativeHome,
    flights:()=>store.flights,
    independent:(agent,task,call)=>call.origin==='measured'&&models.includes(agent)&&!agent.explicit&&
      ((agent.agentId==='codex'&&['planner','plan_repair'].includes(call.kind)&&task.orchestration.planning?.native)||
      (call.effectivePermissions.exec==='native'&&(agent.agentId==='codex'||agent.providerId==='antigravity'||
        agent.agentId==='dsh'&&resources?.direct?.builtin&&!task.orchestration.planning?.mcp))),
    skillsFor(task,agent){
      const id=agent.agentId;
      const model=agent.providerId==='acp'?'acp':id==='codex'?'gpt':id.startsWith('neko:')||['dsh','kimi'].includes(id)?id:null;
      return model&&skills?.resolve(task,model,true);
    },
    imagesFor:(task,agent)=>contextImages(task,agent,path.dirname(dataFile)), resources, update, hash, deliver, browser, isOnline,
    onSummary: payload => broadcast('orchestration_summary', payload),
    onTerminal:(payload,archived=false)=>{
      if(archived){broadcast('orchestration_terminal',payload);return}
      const {taskId,invocationId,row}=payload;
      // Persist the public record before it can be seen over SSE. A logging
      // failure should surface in the UI but must never replay a paid action.
      try{
        if(store.terminal?.write(payload)===false)return;
      }catch{historyErrors.add(taskId)}
      if(!outputTails.has(taskId))outputTails.set(taskId,new Map());
      const tails=outputTails.get(taskId);
      if(!tails.has(invocationId))tails.set(invocationId,[]);
      appendTerminal(tails.get(invocationId),row);
      broadcast('orchestration_terminal',payload);
    },
    withProfiles, originFor, learningStamp:()=>store.experience?.stamp(),
    suggestLesson:(task,node,origin)=>store.experience?.suggest(task,node,origin),
    saveImages: store.saveImages, readImage:store.image });

  async function memory(root,body) {
    if(!projectBook)fail(503,'MEMORY_UNAVAILABLE','项目记忆暂不可用');
    let source;
    if(body.taskId){
      await open();
      source=get(body.taskId);
      if(path.relative(path.resolve(source.workspacePath),path.resolve(root))!=='')
        fail(409,'MEMORY_PROJECT','请在原任务的项目中采纳约定。');
    }
    return projectBook.memory(root,body,source);
  }

  async function snapshotMemory(input){
    const {ids,version}=input.memory??{};
    if(!Array.isArray(ids)||!ids.length||ids.length>8||!ids.every(text)||new Set(ids).size!==ids.length)
      fail(400,'INVALID_MEMORY','请选择本次需要的项目约定。');
    const book=await memory(input.workspacePath,{action:'list'});
    const notes=ids.map(id=>book.notes.find(note=>note.id===id));
    if(book.version!==version||notes.some(n=>!n))fail(409,'MEMORY_CHANGED','项目记忆已变化，请刷新后重新选择。');
    return {version,notes};
  }

  async function validateRoot(root){
      if (!text(root) || !path.isAbsolute(root) || /^[/\\]{2}/.test(root) || path.resolve(root) === path.parse(root).root) {
        fail(400, 'INVALID_WORKSPACE', '请选择本地项目目录');
      }
      await validateWorkspaceFile(root, 'neko-tree-probe');
  }

  function route(method,pathname,input=undefined,actor='local-user',checkAccess=undefined,retryWrite=undefined){
    if(closed)fail(503,'CLOSING','服务正在关闭。');
    const work=runRoute(method,pathname,input,actor,checkAccess,retryWrite);
    routes.add(work);
    return work.finally(()=>routes.delete(work));
  }
  // Cancellation can arrive while a client is still probing, before room.request.
  const preparing=new Map();
  async function runRoute(method, pathname, input, actor = 'local-user', checkAccess, retryWrite) {
    const base = '/api/orchestration';
    const activity=pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/activity$/);
    if(activity&&method==='GET'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','会话仅供本机使用。');
      await open();
      return {status:200,body:{activity:store.channelActivity(activity[1])}};
    }
    if(pathname===base+'/recycle'&&['GET','POST'].includes(method)){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','仅限本机管理回收站。');
      await open();
      return {status:200,body:{items:store.recycle(method==='POST'?input??null:undefined,legacyTask)}};
    }
    if(pathname===base+'/channels/running'&&method==='GET'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','会话仅供本机使用。');
      await open();
      return {status:200,body:{relays:store.runningRelays()}};
    }
    if(pathname===base+'/channels/local'&&method==='GET'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','会话仅供本机使用。');
      await open();
      return {status:200,body:{channels:store.channels(),people:directoryForChat().people}};
    }
    if(pathname===base+'/channels/search'&&method==='POST'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','仅限本机搜索');
      if(typeof input?.query!=='string'||!input.query.trim()||input.query.length>128)fail(400,'INVALID_QUERY','请输入搜索内容');
      await open();
      return {status:200,body:{hits:store.channelSearch(input.query.trim())}};
    }
    const channels=pathname.match(/^\/api\/orchestration\/channels(?:\/([\w-]+)\/room)?$/);
    if(channels){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','会话仅供本机使用。');
      if(!['GET','POST'].includes(method))fail(405,'METHOD_NOT_ALLOWED','请求方法不支持');
      if(method==='POST'&&(!input||typeof input!=='object'))fail(400,'INVALID_CHANNEL','无效请求');
      await open();
      const send=method==='POST'&&channels[1]&&input.target;
      const requestKey=JSON.stringify([channels[1],input?.key]);
      if(method==='POST'&&channels[1]&&input.action==='cancel'){
        const waiting=preparing.get(requestKey);
        if(waiting)waiting.cancelled=true;
      }
      const pending=send&&input.action!=='cancel'?{cancelled:false}:null;
      if(pending){
        if(preparing.has(requestKey))fail(409,'DUPLICATE_REQUEST','这条消息正在准备中。');
        preparing.set(requestKey,pending);
      }
      let cards;
      try{
        if(!channels[1]&&method==='GET'){
          await Promise.allSettled([cats?.refresh(),...extraCli.filter(a=>models.includes(a)&&a.health.status==='checking').map(a=>a.preparePlanning(true))]);
        }else if(send&&cats&&['neko','claude'].includes(input.target))await cats.refresh();
        cards=!!(send&&input.cards===true&&await cardsAllowed());
        if(pending?.cancelled)fail(409,'CANCELLED','已在调用前停止。');
      }finally{if(pending)preparing.delete(requestKey)}
      if(closed)fail(503,'CLOSING','服务正在关闭。');
      const directory=directoryForChat();
      if(channels[1]){
        const data=await store.channelRoom(channels[1],method==='POST'?input:undefined,directory,cards,directoryForChat);
        return {status:200,body:{...data,channel:store.channel(channels[1]),receipts:store.channelReceipts(channels[1])}};
      }
      if(method==='POST')return {status:200,body:{channel:store.changeChannel(input,directory)}};
      const recent=store.lastConsultations();
      for(const {option:o} of directory.routes.values()){
        const same=recent.filter(r=>r.agent===o.agentId&&r.model===o.modelId&&(r.effort??'')===o.effort&&
          (o.driver!=='Antigravity'||r.preset==='neko-consult-v1')).slice(0,5);
        if(same.length){
          const values=same.map(r=>r.input+r.output);
          Object.assign(o,{recent:{min:Math.min(...values),max:Math.max(...values),n:values.length}});
        }
      }
      return {status:200,body:{people:directory.people,channels:store.channels()}};
    }
    const room=pathname.match(/^\/api\/orchestration\/tasks\/(core-[\w-]+)\/room$/);
    if(room){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','工友群仅供本机使用。');
      if(method!=='GET'&&method!=='POST')fail(405,'METHOD_NOT_ALLOWED','不支持的操作');
      await open();
      if(method==='POST'&&!input)fail(400,'INVALID_ROOM','消息无效。');
      const cards=method==='POST'&&input?.cards===true&&await cardsAllowed();
      if(closed)fail(503,'CLOSING','服务正在关闭。');
      return {status:200,body:await store.room(get(room[1]),method==='GET'?undefined:input,agents,cards)};
    }
    if(pathname===base+'/search' && method==='POST'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','正文搜索仅供本机使用');
      if(!text(input?.query)||input.query.length>256)fail(400,'INVALID_QUERY','请输入 1 到 256 字');
      await open();
      const matches=store.searchText(input.query.trim().toLowerCase());
      return {status:200,body:{ids:matches.map(m=>m.id),matches}};
    }
    if(pathname===base+'/notifications'&&method==='GET'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','通知记录仅供本机查看。');
      await open();
      return {status:200,body:notices.status()};
    }
    if(pathname===base+'/budgets'&&['GET','POST'].includes(method)){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','每日预算仅限本机设置。');
      await open();
      return {status:200,body:store.budgets(method==='POST'?input:null,agents.map(a=>catSeat(a.agentId)))};
    }
    if(pathname===base+'/stop-all'&&method==='POST'){
      if(!['desktop','local-user'].includes(actor)||input?.confirmed!==true)fail(403,'LOCAL_ONLY','请在本机确认停止全部任务。');
      await open();
      // No await between snapshot and cancellation. The event loop cannot schedule another wave here.
      store.stopRoom?.();
      const stopped=[],pendingWrites=[];
      for(const {id,status} of store.list()){
        if(['completed','failed','cancelled','rejected','needs_revision'].includes(status))continue;
        if(writing.has(id)||pending.has(id)){pendingWrites.push(id);continue}
        const task=status==='cancelling'?get(id):update(id,'cancelAll',({orchestration},now)=>
          transition(orchestration,{type:'cancel',reason:'停止全部'},{actor,now}));
        if(task){
          engine.dispatch(task);
          stopped.push({id,status:task.orchestration.status,unresolved:task.orchestration.cancellation?.unresolvedInvocationIds});
        }
      }
      return {status:200,body:{stopped,pendingWrites}};
    }
    if(pathname===base+'/project/environment'&&method==='POST'){
      if(actor!=='local-user'&&actor!=='desktop')fail(403,'LOCAL_ONLY','环境检查只允许本机使用。');
      return {status:200,body:await preview(input?.workspacePath,input?.planning)};
    }
    if(pathname===base+'/project/inspect'&&method==='POST'){
      if(actor!=='local-user'&&actor!=='desktop')fail(403,'LOCAL_ONLY','工程识别只允许本机使用。');
      return {status:200,body:await inspect(input?.workspacePath)};
    }
    if(pathname===base+'/memory/search'&&method==='POST'){
      if(!['desktop','local-user'].includes(actor))fail(403,'LOCAL_ONLY','语义检索仅限本机。');
      const {workspacePath,query,version}=input;
      if(!text(query)||query.length>4000||!Number.isSafeInteger(version))fail(400,'INVALID_QUERY','请输入检索内容和记忆版本。');
      await validateRoot(workspacePath);
      await open();
      const learning=store.experience;
      const stamp=learning.stamp();
      if(stamp<0)return {status:200,body:{status:'paused',matches:[]}};
      const book=await memory(workspacePath,{action:'list'});
      if(book.version!==version)return {status:200,body:{status:'stale',matches:[]}};
      if(!book.notes.length)return {status:200,body:{status:'ready',indexed:0,reused:0,matches:[]}};
      const result=await learning.vectors.search(workspacePath,book,query,async()=>{
        const current=await memory(workspacePath,{action:'list'});
        return !closed&&current.version===version&&learning.stamp()===stamp;
      });
      return {status:200,body:result};
    }
    if(pathname===base+'/memory'&&method==='POST'){
      await validateRoot(input.workspacePath);
      const book=await memory(input.workspacePath,input);
      if(book.notes.length||input.action!=='list'){
        await open();
        store.experience?.vectors.prune(input.workspacePath,book.notes);
      }
      if(book.notes.length&&['desktop','local-user'].includes(actor)){
        const hints=store.experience?.recall(input.workspacePath,env.NEKO_SIMULATION==='1'?'simulation':'measured',book.notes);
        if(hints?.length)return {status:200,body:{...book,hints}};
      }
      return {status:200,body:book};
    }
    if (pathname===base+'/context' && method==='POST') return {status:200,body:await explore(input,options)};
    if (pathname === base + '/experience' && ['GET','POST'].includes(method)) {
      await open();
      return {status:200, body:method === 'GET' ? store.experience.report() : store.experience.change(input)};
    }
    if (method === 'GET' && [base + '/registry', base + '/registry/cached'].includes(pathname)) {
      if (pathname === base + '/registry') await Promise.all([cats?.refresh(true),...extraCli.filter(a=>models.includes(a)).map(a=>a.preparePlanning(true))]);
      const entries = registry ? [...await registry(), ...models,...external] : agents;
      return { status: 200, body: { features:{...(memberHub&&{coreOnly:true}),subtasks:env.NEKO_SUBTASKS_ENABLED==='1',dynamicMcp:!!mcp&&!!env.NEKO_MCP_READ_TOOLS}, agents: memberRegistry(entries) } };
    }
    if (method === 'GET' && pathname === base + '/connections') {
      const entries = connections ? await connections() : [];
      const known = new Set(entries.map(c => c.connectionId));
      const configured = models.filter(a => !known.has(a.connectionId)).map(a => ({
        connectionId: a.connectionId, providerId: a.providerId, displayName: a.displayName,
        ...(a.priced ? a.connection : {}), accessMode: a.accessMode ?? (a.metered ? 'api_key' : 'none'), authStatus: 'unknown'
      }));
      return { status: 200, body: { connections: [...entries, ...configured].map(({ connectionId, providerId,
        displayName, accessMode, authStatus, accountLabel, configVersion, accountKey }) =>
        ({ connectionId, providerId, displayName, accessMode, authStatus, accountLabel, configVersion, accountKey })) } };
    }
    if (method === 'GET' && pathname === base + '/tasks') {
      await open();
      return { status: 200, body: { tasks: store.list().map(publicTask) } };
    }
    const history=pathname.match(/^\/api\/orchestration\/tasks\/([\w-]+)\/terminal\/([\w-]+)(?:\/([1-9]\d{0,14}))?$/);
    if(history&&method==='GET'&&actor==='local-user'){
      await open();
      const [,id,callId,cursor]=history;
      const task=get(id);
      const call=task.orchestration.invocations.find(c=>c.id===callId);
      if(!call)fail(404,'CALL_NOT_FOUND','找不到这次调用');
      const before=cursor?Number(cursor):undefined;
      const tail=outputTails.get(id)?.get(callId);
      if(tail?.length)call.terminal=tail.slice();
      const body=store.terminal?.page(id,call,before)??historyPage(call,before);
      return {status:200,body:{...body,degraded:historyErrors.has(id)}};
    }
    const screenshot = pathname.match(/^\/api\/orchestration\/tasks\/([^/]+)\/screenshots\/(target|[a-f0-9]{64})$/);
    if (method === 'GET' && screenshot) {
      await open();
      if(screenshot[2]==='target'){
        const task=get(screenshot[1]),s=task.orchestration;
        const id=s.planning?.visual&&s.context?.attachments?.[0];
        if(!id)fail(404,'IMAGE_NOT_FOUND','没有指定目标图');
        const [file]=await imagePaths({id:task.id,workspacePath:path.dirname(dataFile)},[id]);
        const mime=id.endsWith('.jpg')?'jpeg':path.extname(id).slice(1);
        return {status:200,body:{image:'data:image/'+mime+';base64,'+(await readFile(file)).toString('base64')}};
      }
      const bytes = store.image(screenshot[1], screenshot[2]);
      if (!bytes) fail(404, 'IMAGE_NOT_FOUND', '未找到这次验收的截图');
      return { status: 200, body: { image: 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64') } };
    }
    const delivery=pathname.match(/^\/api\/orchestration\/tasks\/([^/]+)\/git$/);
    if(delivery&&method==='POST'){
      if(actor!=='local-user'&&actor!=='desktop')fail(403,'LOCAL_ONLY','Git 交付仅供本机使用。');
      await open();
      const current=()=>get(delivery[1]);
      if(pending.has(delivery[1]))fail(409,'WRITE_PENDING','请先核对写回记录。');
      return {status:200,body:await gitDelivery(current(),input,{current,options,env})};
    }
    const match = pathname.match(/^\/api\/orchestration\/tasks(?:\/([^/]+)(?:\/(approval|scope|resolve|select|test|pause|resume|recover|environment|replan|amend|cancel|reconcile|ledger|comparison|grants(?:\/[^/]+\/revoke)?))?)?$/);
    if (!match) fail(404, 'NOT_FOUND', '编排接口不存在');
    const [, id, action] = match;
    if(method==='GET'&&id&&action==='environment'){
      if(actor!=='local-user'&&actor!=='desktop')fail(403,'LOCAL_ONLY','环境检查只允许本机使用。');
      await open();
      const task=get(id),s=task.orchestration;
      if(!s.project?.engineering)fail(400,'INVALID_PROJECT','需要工程任务。');
      const report=await environment(task.workspacePath,s.project,s.planning?.native);
      if(get(id).orchestration.planHash!==s.planHash)fail(409,'ORCHESTRATION_CONFLICT','计划已更新，请重新检查。');
      return {status:200,body:report};
    }
    if (method === 'GET' && id && (!action || action === 'ledger' || action === 'comparison')) {
      await open();
      // Expiry is a projection on the detached read. A visit must never commit
      // a legacy status migration, refresh activity or trigger scheduling.
      const task = get(id);
      if(pending.has(id))task.writebackIssue=pending.get(id);
      ageHolds(task.orchestration,new Date().toISOString());
      if(action==='comparison')return {status:200,body:store.experience.compare(task)};
      if (action) {
        const overdue=new Map((task.orchestration.reservations??[]).filter(r=>r.status==='unresolved')
          .map(r=>[r.invocationId,r.resolveBy]));
        const ledger=store.ledger(id).map(entry=>overdue.has(entry.invocationId)
          ? {...entry,phase:'unresolved',resolveBy:overdue.get(entry.invocationId)} : entry);
        return {status:200,body:{ledger}};
      }
      try {
        task.replan = (await inspectReplan(task, options))?.hint;
        if (task.replan?.reviewOnly) task.replan.reviewers=reviewAlternates(task);
      }
      catch (error) { task.workspaceError = error.message; }
      store.terminal?.restore(task);
      if(historyErrors.has(id))task.orchestration.historyDegraded=true;
      const tails=outputTails.get(id);
      if(tails)for(const call of task.orchestration.invocations){
        const tail=tails.get(call.id);
        if(call.status==='running'&&tail?.length)call.terminal=tail.slice();
      }
      return { status: 200, body: { task:{...publicTask(task),collaborationRecords:collaborationRecords(task.orchestration)} } };
    }
    if (method !== 'POST' || action==='environment' || action === 'ledger' || action === 'comparison' || (id && !action)) fail(405, 'METHOD_NOT_ALLOWED', '请求方法不支持');
    if(['resolve','scope'].includes(action)&&actor!=='desktop')fail(403,'PROJECT_CONSENT','请在桌面端裁决冲突。');
    if (!text(input.idempotencyKey)) fail(400, 'MISSING_IDEMPOTENCY_KEY', '需要 idempotencyKey');
    const authorizedInput=input;
    if(!id && (input.workspacePath==='' || input.workspacePath==null)){
      const textTask=input.mode==='single'||(input.mode==='custom'&&input.collaboration)||
        (input.mode==='smart' && input.planning?.textOnly===true);
      if(!textTask||input.project||input.context||input.memory||input.customPlan||
         (input.planning && !input.planning.textOnly))fail(400,'INVALID_WORKSPACE','工程或资料任务需要指定目录');
      // A retry resolves to the same isolated directory, never to the caller's cwd.
      const workspacePath=path.join(path.dirname(dataFile),'text-spaces',hash([actor,input.idempotencyKey]));
      await mkdir(workspacePath,{recursive:true});
      input={...input,workspacePath};
    }
    if(!id)await validateRoot(input.workspacePath);
    if(!retryWrite)await open();
    if(pending.has(id))fail(409,'WRITEBACK_PENDING',pending.get(id));
    const scope = JSON.stringify([actor, id ?? path.resolve(input.workspacePath), action ?? 'create', input.idempotencyKey]);
    const digest = hash(input);
    let prepared,scopeDecision;
    if(!id && (input.planning?.engineering===true||input.context||input.planning?.directoryOps!==undefined||input.planning?.live||input.planning?.mcp||input.memory!==undefined) && !store.hasCommand(scope)){
      if(input.mode!=='smart'&&(input.context||input.planning?.live))fail(400,'INVALID_MODE','项目资料仅用于智能编排');
      const memory=input.memory!==undefined?await snapshotMemory(input):undefined;
      const expanded=input.planning?.directoryOps===undefined?undefined:
        await expandDirectories(input.workspacePath,input.planning,options);
      prepared=createTask(expanded?{...input,planning:expanded.planning}:input,{env,pythonAvailable:pythonAvailable(),agents,actor,memory,now:new Date().toISOString(),writeScopes,requiredGates,browser:!!browser,allowedKinds:resources?.allowedKinds??[]});
      if(expanded){
        if(!prepared.orchestration.planning?.native)fail(400,'INVALID_DIRECTORY_OPERATION','请启用智能原生工程。');
        prepared.orchestration.planning.directoryOps=expanded.moves;
      }
      if(input.planning?.mcp){
        const p=prepared.orchestration.planning;
        if(!mcp||!p?.native||!prepared.orchestration.selection.candidates?.includes('dsh'))
          fail(400,'INVALID_MCP_TASK','请在原生工程中选择百炼直连大肥鱼。');
        p.mcp=await mcp.bindTask(input.planning.mcp);
      }
      if(input.planning?.live){
        const p=prepared.orchestration.planning;
        if(!p.engineering||!p.browser||p.test||!p.generateTests)fail(400,'INVALID_PROJECT_SCRIPTS','真实项目验收需要桌面浏览器、自主工程与页面用例。');
        p.live=await resolveScripts(input.workspacePath,input.planning.live,options);
      }
      const s=prepared.orchestration;
      if(s.planning?.engineering){
        s.environment=await environment(input.workspacePath,s.planning,s.planning.native);
        requireEnvironment(s.environment);
        if(s.planning.pytest)s.planning.pytest=s.environment.pytestPlan;
        if(s.planning.projectTests)s.planning.projectTests=s.environment.testPlan;
      }
      if(input.planning?.exploration!==undefined){
        if(env.NEKO_EXPLORATION==='0')fail(403,'EXPLORATION_DISABLED','开放检索已关闭。');
        await discover({home:nativeHome,task:prepared,options,exclude:input.planning.exploration?.exclude});
      }
      if(input.context)prepared.orchestration.context=await prepareContext(prepared,input.context,agents,options,path.dirname(dataFile));
    }
    const transaction = [];
    let sources, task, replay, proposal, changedDuringRecovery;
    let refreshedTree,approvedEnvironment,retryBrowser=false,localEnvironment;
    const approving = id && action === 'approval' && input.decision === 'approve';
    if (id && writing.has(id)) fail(409, 'ORCHESTRATION_CONFLICT', '正在确认交付，请稍后刷新');
    if (approving) writing.add(id);
    try {
      if ((action === 'recover' && input.decision !== 'stop' || action === 'resume' || action==='resolve'||action==='scope') && !store.hasCommand(scope)) {
        const current = get(id);
        if (current.updatedAt !== input.expectedUpdatedAt) fail(409,'ORCHESTRATION_CONFLICT','任务已更新，请刷新');
        try { await checkCheckpoint(current); }
        catch (error) {
          if (action !== 'recover' || error.code !== 'WORKSPACE_CHANGED') throw error;
          changedDuringRecovery = true;
        }
      }
      if(action==='scope'&&!store.hasCommand(scope)){
        scopeDecision=await resolveScope(nativeHome,get(id),input,hash,options,new Date().toISOString());
      }
      if(action==='test'&&!store.hasCommand(scope)){
        const current=get(id);
        const s=current.orchestration;
        if(actor==='desktop'&&s.status==='blocked'&&s.blockedReason==='ENGINE_ERROR'&&!s.project?.live&&
            s.project?.nativeBase&&s.planning?.native&&s.planning.browser&&s.documents&&!s.testResult&&
            s.subjectHash===input.subjectHash&&current.updatedAt===input.expectedUpdatedAt&&
            !s.invocations.some(c=>['unknown','running','pending','cancel_requested'].includes(c.status))){
          await verifyNativeProject(nativeHome,current);
          retryBrowser=true;
        }
        if(s.project?.projectTests||s.project?.pytest){
          if(actor!=='desktop')fail(403,'PROJECT_CONSENT','请从桌面重新运行验收。');
          const retryable=s.status==='needs_revision'&&['BUILD_UNAVAILABLE','TEST_INCOMPLETE','PROJECT_INCOMPLETE'].includes(s.failureReason);
          if((!retryable&&s.status!=='awaiting_merge_approval')||!s.documents||!s.project.nativeBase||
              current.updatedAt!==input.expectedUpdatedAt||!input.subjectHash||hash(s.documents)!==input.subjectHash||
              s.subjectHash!==input.subjectHash||s.invocations.some(c=>['unknown','running','pending','cancel_requested'].includes(c.status)))
            fail(409,'ORCHESTRATION_CONFLICT','验收版本已变化。');
          await checkCheckpoint(current);
          localEnvironment=await environment(current.workspacePath,s.project,true);
          requireEnvironment(localEnvironment);
        }
        if(s.project?.live){
          if(actor!=='desktop')fail(403,'PROJECT_CONSENT','请从桌面重新运行验收。');
          const retryable=s.status==='needs_revision'&&['PROJECT_INCOMPLETE','TEST_INCOMPLETE'].includes(s.failureReason);
          if((!retryable&&!['awaiting_merge_approval','awaiting_test'].includes(s.status))||
              current.updatedAt!==input.expectedUpdatedAt||hash(s.documents)!==input.subjectHash)
            fail(409,'ORCHESTRATION_CONFLICT','验收版本已变化。');
          await checkCheckpoint(current);
          const {fingerprint,count,bytes}=await projectTree(current.workspacePath,s.project.live,options);
          refreshedTree={fingerprint,count,bytes};
        }
      }
      if (action === 'replan' && !store.hasCommand(scope)) {
        const current = get(id);
        if (current.updatedAt !== input.expectedUpdatedAt) fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新');
        if(input.reviewer!==undefined && !reviewAlternates(current).includes(input.reviewer))
          fail(403,'INVALID_REVIEWER','请选择可用且独立的本群审查成员。');
        proposal = await prepareReplan(current, options, agents, hash, withProfiles, input.reviewer);
      }
      if (approving && !store.hasCommand(scope)) {
        const current = get(id);
        const state = current.orchestration;
        if (state.project) {
          if (current.updatedAt !== input.expectedUpdatedAt) fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新');
          // Validate the exact gate before reading or modifying any workspace file.
          const context = { ...(state.documents && documentContext(state, hash)), planHash: planDigest(state, hash), actor };
          transition(state, { ...input, type: 'approval' }, context);
          checkExtras(state,input.reviewedExtras,actor,input.gate==='plan');
          if(state.project.reviewedExtras&&state.planHash!==context.planHash)fail(409,'ORCHESTRATION_CONFLICT','补充文件授权已变化。');
          if(state.project.fileOps){
            if(actor!=='desktop'||input.confirmFileOps!==true)fail(403,'FILE_OPERATION_CONSENT','请在桌面端核对删除和重命名范围。');
            if(state.planHash!==context.planHash)fail(409,'ORCHESTRATION_CONFLICT','文件操作授权已变化。');
          }
          if (input.gate === 'plan') {
            if (state.planning?.native && actor!=='desktop') fail(403,'PROJECT_CONSENT','请在桌面端授权原生工程执行。');
            if(state.project.live && actor!=='desktop')fail(403,'PROJECT_CONSENT','请在 Neko 主窗口授权运行项目脚本。');
            if(state.planning?.mcp){
              if(!mcp)fail(409,'MCP_OFFLINE','MCP 服务未连接。');
              await mcp.verifyTask(state.planning.mcp);
            }
            if(state.planning?.discovery)await checkDiscovery(current.workspacePath,state.planning.discovery,options);
            await verifyDirectories(current.workspacePath,state.project,options);
            if(state.replans?.at(-1)?.reason==='SCOPE_REVIEW')await checkCheckpoint(current);
            sources = await snapshot(current, options);
            if(state.planning?.discovery)await discoveryAccess(nativeHome,state).verify(sources);
            checkOpsBase(state.project,sources.baseline);
            if(state.project.engineering){
              approvedEnvironment=await environment(current.workspacePath,{...state.project,...sources},state.planning?.native);
              requireEnvironment(approvedEnvironment);
            }
            if (state.planning?.native) {
              if (!state.plan.nodes.some(n=>n.writeScope.length && agents.some(a=>a.agentId===state.assignments[n.id] && a.runNative)))
                fail(400,'NATIVE_UNAVAILABLE','请给 Codex、猫猫或百炼直连大肥鱼分配开发步骤。');
              if((state.project.shared||state.project.fileOps)&&state.plan.nodes.some(n=>n.writeScope.length&&
                  !agents.some(a=>a.agentId===state.assignments[n.id]&&a.runNative)))
                fail(400,'NATIVE_UNAVAILABLE','同文件协作的全部写入者都需要原生工作区。');
              sources.nativeBase=await authorizeNative(nativeHome,current,sources,options);
              if(state.project.pytest||state.project.projectTests){
                const base=await loadBaseline(path.join(nativeHome,'base'),sources.nativeBase);
                for(const [name,digest] of Object.entries((state.project.pytest??state.project.projectTests).hashes))
                  if((base.files[name]?.sha256??null)!==digest)fail(409,'WORKSPACE_CHANGED','工程清单或测试文件已变化。');
              }
            }
            if(state.project.live){
              const {fingerprint,count,bytes}=await projectTree(current.workspacePath,state.project.live,options);
              sources.tree={fingerprint,count,bytes};
            }
            if(state.project.engineering && !state.project.baseline && state.context?.refs.some(ref=>
              ref.full&&state.project.references.includes(ref.file)&&sources.baseline[ref.file]!==ref.hash)){
              fail(409,'WORKSPACE_CHANGED','引用文件已变化，请重新选择并核对内容。');
            }
            if (state.replans && state.project.baseline && hash(sources.baseline) !== hash(state.project.baseline)) {
              fail(409, 'WORKSPACE_CHANGED', '修订后文件又有变化，请核对新版本。');
            }
          } else {
            if(state.project.live && (await projectTree(current.workspacePath,state.project.live,options)).fingerprint!==state.project.tree.fingerprint)
              fail(409,'WORKSPACE_CHANGED','项目内容在验收后发生变化，请重新验收。');
            if (state.planning?.native) await verifyNativeProject(nativeHome,current);
            if(state.planning?.discovery)await checkDiscovery(current.workspacePath,state.planning.discovery,options);
            if(state.planning?.batchReview&&!retryWrite){
              if(actor!=='desktop')fail(403,'PROJECT_CONSENT','请在桌面端分批核对文件。');
              verifyReview(state,input);
            }
            if(state.project.fileOps)checkOperations(state.project,state.documents);
            if(state.project.shared||state.project.fileOps){
              verifyContributors(state,hash);
              const final=includeExtras(state,integratedFiles(state,new Set(state.plan.nodes.map(n=>n.id))));
              if(state.mergePending||hash(final)!==state.subjectHash)fail(409,'ORCHESTRATION_CONFLICT','合并结果与验收版本不符。');
            }
            checkAccess?.();
            await applyProject(current, options, transaction,{store,actor,input,retry:retryWrite,onWriteback});
          }
        }
      }
      checkAccess?.();
      ({ task, replay } = store.commit(scope, digest, db => {
        let current = id ? get(id) : null;
        const prev = current?.orchestration;
        if (id && (current.updatedAt !== input.expectedUpdatedAt ||
            (action === 'resume' && input.planVersion !== undefined && input.planVersion !== prev.planVersion))) {
          fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新');
        }
        const now = new Date(Math.max(Date.now(), current ? Date.parse(current.updatedAt) + 1 : 0)).toISOString();
        const ctx = { env, actor, now, writeScopes, requiredGates, browser: !!browser, allowedKinds: resources?.allowedKinds ?? [] };
        if (!id) {
          let seats;
          if(input.channelId!==undefined){
            if(!['desktop','local-user'].includes(actor)||typeof input.channelId!=='string')fail(403,'INVALID_CHANNEL','会话无效');
            const group=store.channel(input.channelId);
            if(input.channelRevision!=null&&group.revision!==input.channelRevision)fail(409,'CHANNEL_CHANGED','群成员配置已更新，请重新打开任务。');
            const routes=directoryForChat().routes;
            const available=group.members.flatMap(({id,key})=>{
              const route=routes.get(key);
              if(!route||route.profile.memberId!==id)return [];
              const {agentId,driverId,modelId,reasoningEffort}=route.profile;
              return [{id,key,agentId,driverId,modelId,reasoningEffort}];
            });
            const ids=input.mode==='single'?[input.singleAgent]:input.collaboration?[input.collaboration.author,input.collaboration.reviewer]:
              input.project?.members??input.selection?.candidates;
            if(input.customPlan||(input.mode==='smart'&&!ids?.length)||ids&&(!Array.isArray(ids)||ids.some(id=>!available.some(a=>a.agentId===id))))
              fail(403,'CHANNEL_MEMBER','请从本会话已邀请的成员中选择执行人。');
            if(input.mode==='single'||input.collaboration)seats=available.filter(a=>ids.includes(a.agentId));
            else if(ids?.some(id=>id.startsWith('neko:claude-')))fail(400,'TEXT_ONLY','Antigravity 小克目前支持单人文本和双人审查。');
          }
          const pool=seats?participants({channelSeats:seats,orchestration:{}}):agents;
          if(seats&&pool.some(a=>a.health?.status&&a.health.status!=='available'||a.health?.remaining===0))
            fail(409,'CHANNEL_UNAVAILABLE','该工友连接或额度暂不可用，请刷新后再选择。');
          current = prepared ?? createTask(input, { ...ctx, agents:pool, pythonAvailable:pythonAvailable() });
          if(seats)current.channelSeats=seats;
          if(input.channelId!==undefined){
            current.channelId=input.channelId;
          }
          const s=current.orchestration;
          const ids=s.selection.candidates?.filter(id=>agents.some(a=>a.explicit && a.agentId===id))??[];
          if (ids.length) {
            if(!memberHub?.consume(authorizedInput)) fail(403,'MEMBER_CONSENT','请在桌面端确认本次任务允许使用的外部成员');
            s.authorizedApis=ids;
          }
        }
        else if (action.startsWith('grants')) {
          changeGrant(current, action, input, ctx, resources, db);
        } else if (action === 'reconcile') {
          const revised = reconcile(prev,input,db,now);
          if (!revised) return current;
          current.orchestration = revised;
        } else if (action === 'amend') {
          current.orchestration = amendTask(current, input, hash, now, actor);
        } else if (action === 'replan') {
          current.orchestration = revise(prev, proposal, hash, now);
        } else if (action === 'recover') {
          if (prev.status === 'blocked' && ['network','confirmed','busy'].includes(prev.checkpoint?.cause) && input.decision === 'retry') {
            current.orchestration = restore(prev, actor, now);
          } else {
            acknowledge(prev, input, actor, now);
            current.orchestration = prev.status === 'cancelling'
              ? transition(prev, { type:'cancelProgress' }) : restore(prev, actor, now);
          }
          // The old stop remains confirmed. Require a new plan before resending anything.
          if (changedDuringRecovery) Object.assign(current.orchestration,{
            status:'blocked', blockedReason:'WORKSPACE_CHANGED', checkpoint:undefined
          });
        } else if(action==='scope'){
          if(!scopeDecision||prev.status!=='blocked'||prev.blockedReason!=='SCOPE_REVIEW')fail(409,'SCOPE_REVIEW','任务状态已更新');
          current.orchestration=scopeDecision;
        } else if(action==='resolve'){
          current.orchestration=resolveMerge(prev,input,now);
        } else if (action === 'select') {
          if (prev.status !== 'awaiting_selection') fail(409, 'INVALID_TRANSITION', '当前不能选择方案');
          current.orchestration = selectWinner(prev, input.nodeId);
        } else if (action === 'test') {
          if (!localEnvironment&&((!retryBrowser&&!refreshedTree&&prev.status !== 'awaiting_test') || !prev.project?.test || hash(prev.documents) !== input.subjectHash)) {
            fail(409, 'ORCHESTRATION_CONFLICT', '候选已更新或不可测试');
          }
          if(refreshedTree||localEnvironment){
            for(const e of prev.evidence)if(e.validity==='valid')e.validity='superseded';
            if(refreshedTree)prev.project.tree=refreshedTree;
            if(localEnvironment)prev.environment=localEnvironment;
            prev.testResult=prev.buildResult=prev.projectRun=prev.failureReason=undefined;
            prev.localCheckAt=now;
          }
          if(retryBrowser)delete prev.blockedReason;
          prev.status = 'testing';
        } else {
          if (action === 'pause' && prev.status === 'planning' && prev.planning) fail(409, 'INVALID_TRANSITION', '规划中可取消任务');
          if (action === 'approval') {
            if (input.gate === 'merge') {
              if (!text(input.subjectHash)) fail(400, 'INVALID_APPROVAL', '缺少集成版本');
              if (!prev.documents && !integrationContext) fail(503, 'INTEGRATION_UNAVAILABLE', '集成版本核验尚未接入');
              const { subjectHash, acceptanceDefHash } = prev.documents
                ? documentContext(prev, hash) : integrationContext(current);
              Object.assign(ctx, { subjectHash, acceptanceDefHash });
            } else {
              if (input.gate !== 'plan' || !input.planVersion || !text(input.planHash)) {
                fail(400, 'INVALID_APPROVAL', '计划审批需要版本和哈希');
              }
              if (!prev.plan) fail(409, 'INVALID_TRANSITION', '尚未生成计划');
              ctx.planHash = planDigest(prev, hash);
            }
          }
          const { gate, planVersion, planHash, subjectHash, decision, note, reason } = input;
          if ([note, reason].some(v => v != null && typeof v !== 'string')) fail(400, 'INVALID_REQUEST', '说明必须是文本');
          current.orchestration = transition(prev, { type: action, gate, planVersion, planHash, subjectHash, decision, note, reason }, ctx);
          if(action==='approval'&&decision==='approve'&&prev.project?.reviewedExtras){
            current.orchestration.decisions.push({kind:'reviewedExtras',gate,actor,at:now,planVersion:prev.planVersion,
              files:prev.project.reviewedExtras.map(({path,hash,kind})=>({path,hash,kind}))});
          }
          if(action==='approval'&&gate==='merge'&&decision==='approve'&&prev.planning?.batchReview&&!retryWrite){
            current.orchestration.decisions.push({kind:'batchReview',subjectHash,planVersion:prev.planVersion,
              batches:input.reviewedBatches,actor,at:now});
          }
          if (sources) Object.assign(current.orchestration.project, sources);
          if(approvedEnvironment)current.orchestration.environment=approvedEnvironment;
        }
        for(const entry of transaction)entry.commit?.(db);
        if(retryWrite)(current.orchestration.decisions??=[]).push({
          kind:'writebackRecovery',at:now,subjectHash:input.subjectHash,actor:'engine'
        });
        return record(current, action ?? 'create', actor, now);
      }));
    } catch (e) {
      let failure;
      for(const entry of transaction.reverse()){
        try{await entry.rollback()}catch(error){failure??=error}
      }
      if(failure){pending.set(id,failure.message);throw failure}
      throw e;
    } finally {
      if(approving){
        writing.delete(id);
        const waiting=afterWrite.get(id)??[];
        afterWrite.delete(id);
        for(const {kind,step} of waiting)update(id,kind,step);
        if(waiting.length&&task)task=get(id);
      }
    }
    for(const entry of transaction){
      try{await entry.cleanup()}catch(error){console.warn('写回临时文件清理失败',error.code)}
    }
    if (!replay) {
      publish(task);
      if (action !== 'reconcile') engine.dispatch(task,!!approvedEnvironment);
    }
    return { status: id ? 200 : 201, body: { task:{...publicTask(task),collaborationRecords:collaborationRecords(task.orchestration)} } };
  }

  const sharing=phone && mobile({options:phone,open,get,route,agents});
  return {
    setAcp(entries){external=entries;syncAgents()},
    desktopPhone:sharing?.desktop,
    closePhone:sharing?.close,
    async desktopProject({action,root=undefined,id=undefined,body=undefined}){
      if(action==='preparePython'){
        await validateRoot(root);
        if(!pythonAvailable()||!pythonWheels||env.NEKO_PYTHON_PREPARE==='0')throw Error('请先配置可信解释器和项目外的 wheel 目录。');
        return prepareLockedPython({root,options,pythonExecutable,pythonWheels,env,signal:AbortSignal.timeout(300000)},body);
      }
      if(action==='environment')return preview(root,body);
      if(action==='inspect')return inspect(root);
      if(action==='catalog')return scriptCatalog(root,options);
      if(action==='scopePreview'){
        await open();
        const current=get(id);
        await checkCheckpoint(current);
        return scopePreview(nativeHome,current,hash);
      }
      if(!['approval','test','resolve','scope'].includes(action)||typeof id!=='string'||!/^[\w-]+$/.test(id))throw Error('验收请求无效');
      return (await route('POST','/api/orchestration/tasks/'+id+'/'+action,body,'desktop')).body;
    },
    idle:()=>Promise.allSettled([engine.idle(),draining]),
    // Expose project metadata to workspace tools without creating a second legacy task.
    async terminalDirectory(id,callId){
      await open();
      return terminalTarget(nativeHome,get(id),callId);
    },
    roomBusy:()=>store.roomBusy?.()??false,
    beginConsultation:(id,model,request,stats)=>store.beginConsultation(id,model,request,stats),
    async memberChat(body,invoke){
      const task=await this.workspace(body.taskId);
      const data=JSON.parse(body.prompt);
      const context=consultationContext(task,body);
      const history=recentHistory(data.history);
      const prompt=JSON.stringify({message:data.message,history,references:data.references,context});
      if(!data.message?.trim()||data.message.length>4000||prompt.length>100000||/-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{20,}/.test(prompt))
        throw Error('请检查消息长度与敏感信息。');
      const finish=store.beginConsultation(task.id,body.id,body.request,{records:context.length,history:history.length,bytes:Buffer.byteLength(prompt)});
      const answer=await invoke({...body,prompt});
      finish(answer.usage);
      return answer;
    },
    async workspace(id) {
      await open();
      const { title, command, workspacePath, updatedAt, orchestration: state } = get(id);
      return { id, title, command, workspacePath, updatedAt, stage: stage(state.status),
        collaborationRecords:collaborationRecords(state),coreStatus: state.status, artifacts: [], delivery: state.documents && {
          files: Object.keys(state.documents).filter(f=>state.documents[f]!==null).map(path => ({ path }))
        } };
    },
    async start() {
      if (existsSync(path.join(path.dirname(dataFile), 'orchestration.sqlite'))) await open();
    },
    close() {
      if(closed)return draining;
      store.stopRoom?.();
      notices.close();
      sharing?.close();
      closed = true;
      for (const timer of wakes.values()) clearTimeout(timer);
      wakes.clear();
      const stops=engine.close();
      draining=Promise.allSettled([opened,stops,...routes]).then(async()=>{
        await engine.idle();
        disposed=true;
        await store.close();
      });
      return draining;
    },
    async handle(method, pathname, input) {
      try {
        return await route(method, pathname, input);
      } catch (error) {
        const { code } = error;
        const status = error.status ?? (Object.hasOwn(error, 'field') ? 400 :
          ['INVALID_TRANSITION', 'ORCHESTRATION_CONFLICT','WORKSPACE_CHANGED'].includes(code) ? 409 : 500);
        if (status >= 500 && status !== 503) throw error;
        return { status, body: { code: code ?? 'INVALID_REQUEST', error: error.message,...(error.environment&&{environment:error.environment}) } };
      }
    }
  };
}
