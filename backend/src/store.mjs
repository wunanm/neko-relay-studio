import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const DEFAULT_DATA_FILE = path.join(PROJECT_ROOT, 'data', 'tasks.json');

export const TASK_STAGES = Object.freeze([
  'CREATED',
  'NEKO_WORKING',
  'WAITING_HANDOFF_APPROVAL',
  'GPT_WORKING',
  'SELECT_LANE',
  'FAILED',
  'IN_REVIEW',
  'APPROVED'
]);

export const HANDOFF_MODES = Object.freeze(['auto', 'gate']);
export const WORKFLOW_TOPOLOGIES = Object.freeze(['relay', 'fanout', 'hybrid']);
export const GPT_TARGETS = Object.freeze(['desktop', 'web', 'codex']);
export const NEKO_MODELS = Object.freeze(['carbon', 'neon', 'hydrogen', 'helium']);
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh','max','ultra','persistent']);
export const FISH_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const NEKO_MODEL_CATALOG = Object.freeze([
  {
    id: 'carbon',
    label: '碳猫猫 · Carbon',
    fullName: 'Gemini 4 Carbon',
    rpcModel: 'Gemini 4 Carbon',
    tagline: '重炮推理大猫 · 深度架构与复杂前端'
  },
  {
    id: 'neon',
    label: '氖猫猫 · Neon',
    fullName: 'Gemini 4 Neon',
    rpcModel: 'Gemini 4 Neon',
    tagline: '星辰编排猫娘 · 旗舰全能与灵动审美'
  },
  {
    id: 'hydrogen',
    label: '氢猫猫 · Hydrogen',
    fullName: 'Gemini 4 Hydrogen',
    rpcModel: 'Gemini 4 Hydrogen',
    tagline: '光速敲码小猫 · 极速响应与轻量页面'
  },
  {id:'helium', label:'氦猫猫 · Helium', fullName:'Gemini Helium', rpcModel:'Gemini Helium', tagline:'哈基米 · Antigravity'}
]);

export const catTiers = {medium:'中',low:'低',high:'高',xhigh:'超高'};
export const catVariants = Object.entries(catTiers).flatMap(([tier,title]) =>
  NEKO_MODEL_CATALOG.filter(m=>tier!=='xhigh'||m.id!=='carbon').map(m=>({
    modelId:(m.id==='helium'?'gemini-':'gemini-4-')+m.id+'-'+tier,
    displayName:m.label.split(' · ')[0]+(tier==='medium'?'':' · '+title)
  })));
export const catSeat = id => catVariants.some(m=>'neko:'+m.modelId===id) ? id.slice(0,id.lastIndexOf('-')) : id;

export const DEFAULT_GPT_MODEL_CATALOG = Object.freeze([
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3-Astra',
    tagline: '王牌旗舰龙娘 · 最强推理与复杂后端',
    defaultEffort: 'high'
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2-Sol',
    tagline: '极速主力龙娘 · 日常编码与高频联调',
    defaultEffort: 'medium'
  },
  {
    id: 'gpt-6.2-astra',
    label: 'GPT-6.2-Astra',
    tagline: '深思工程龙娘 · 大型模块与严谨收尾',
    defaultEffort: 'high'
  },
  {
    id: 'gpt-reserve',
    label: 'GPT-Reserve',
    tagline: '轻巧省流龙娘 · 快速脚本与轻量接口',
    defaultEffort: 'medium'
  },
  {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1-Terra',
    tagline: '视觉全能龙娘 · 多模态与综合任务',
    defaultEffort: 'medium'
  },
  {
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1-Sol',
    tagline: '稳健均衡龙娘 · 经典逻辑与收尾测试',
    defaultEffort: 'medium'
  }
]);

export const ARTIFACT_KINDS = Object.freeze(['doc', 'frontend', 'backend', 'test', 'script']);

export function httpError(status, message) {
  return Object.assign(new Error(message), {status});
}

export function timestamp() {
  return new Date().toISOString();
}

export function addTimeline(task, actor, title, detail) {
  const entry = {
    id: `event-${randomUUID()}`,
    timestamp: timestamp(),
    actor,
    title
  };

  if (typeof detail === 'string' && detail.trim()) {
    entry.detail = detail.trim().slice(0, 8000);
  }

  task.timeline.push(entry);
  return entry;
}

export function createChecklist(needsFrontend = true) {
  const items = [
    {
      id: 'architecture',
      label: '架构设计与接口契约一致',
      checked: false
    },
    {
      id: 'backend',
      label: '后端服务与核心业务逻辑正常',
      checked: false
    },
    {
      id: 'tests',
      label: '语法检查与冒烟测试通过',
      checked: false
    },
    {
      id: 'security',
      label: '工作区文件读写与异常处理符合预期',
      checked: false
    }
  ];

  if (needsFrontend) {
    items.splice(1, 0, {
      id: 'frontend',
      label: '前端交互与前后端联调符合预期',
      checked: false
    });
  }

  return items;
}

export function syncFrontendChecklist(task) {
  const index = task.reviewChecklist.findIndex((item) => item.id === 'frontend');

  if (task.needsFrontend && index === -1) {
    task.reviewChecklist.splice(1, 0, {
      id: 'frontend',
      label: '前端交互与前后端联调符合预期',
      checked: false
    });
  }

  if (!task.needsFrontend && index !== -1) {
    task.reviewChecklist.splice(index, 1);
  }
}

export function inferArtifactKind(filePath) {
  const normalized = filePath.replaceAll('\\', '/').toLowerCase();

  if (
    /(^|\/)(__tests__|tests?|spec)(\/|$)/.test(normalized) ||
    /(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized)
  ) {
    return 'test';
  }

  if (/\.(md|mdx|txt|rst)$/.test(normalized)) {
    return 'doc';
  }

  if (normalized.startsWith('frontend/') || /\.(tsx|jsx|vue|css|scss|html)$/.test(normalized)) {
    return 'frontend';
  }

  if (normalized.startsWith('scripts/') || /\.(ps1|bat|cmd|sh)$/.test(normalized)) {
    return 'script';
  }

  return 'backend';
}

export function upsertArtifact(task, artifact) {
  const key = artifact.path.replaceAll('\\', '/');
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

  const index = task.artifacts.findIndex(
    (item) => normalize(item.path.replaceAll('\\', '/')) === normalize(key)
  );

  const record = {
    path: key,
    author: artifact.author,
    kind: artifact.kind || inferArtifactKind(key),
    summary: artifact.summary || '',
    updatedAt: artifact.updatedAt || timestamp()
  };

  if (index === -1) {
    task.artifacts.push(record);
  } else {
    task.artifacts[index] = record;
  }

  return record;
}

export function createTask({
  title,
  command,
  workspacePath,
  topology = 'relay',
  handoffMode = 'gate',
  needsFrontend = true,
  gptTarget = 'desktop',
  nekoModel = 'carbon',
  gptModel = 'gpt-6.3-astra',
  gptReasoningEffort = 'high',
  fanoutModels = []
}) {
  const now = timestamp();

  const task = {
    id: `task-${randomUUID()}`,
    title,
    command,
    workspacePath: path.resolve(workspacePath),
    topology,
    handoffMode,
    needsFrontend,
    nekoModel,
    gptModel,
    gptReasoningEffort,
    fanoutModels: Array.isArray(fanoutModels) ? fanoutModels : [],
    lanes: [],
    winningLaneId: null,
    stage: 'CREATED',
    nekoSummary: '',
    gptSummary: '',
    handoffPrompt: '',
    gptTarget,
    artifacts: [],
    timeline: [],
    reviewChecklist: createChecklist(needsFrontend),
    reviewNote: '',
    createdAt: now,
    updatedAt: now
  };

  addTimeline(task, 'user', '创建接力任务', command);

  return task;
}

export function createBootstrapTask(projectRoot = PROJECT_ROOT) {
  const now = timestamp();

  const task = {
    id: 'task-bootstrap-001',
    title: '自举任务 #001：打造 Neko × GPT 双姝接力工坊',
    command:
      '开发连接 Antigravity 猫猫与 ChatGPT 的多智能体接力平台，' +
      '实现任务派发、阶段审批、交接包生成、代码落盘与终审验收。',
    workspacePath: path.resolve(projectRoot),
    topology: 'relay',
    handoffMode: 'auto',
    needsFrontend: true,
    nekoModel: 'carbon',
    gptModel: 'gpt-6.3-astra',
    gptReasoningEffort: 'high',
    lanes: [],
    winningLaneId: null,
    stage: 'IN_REVIEW',
    nekoSummary: '已完成架构设计、REST API 与 SSE 契约、React 工作台以及回复解包脚本。',
    gptSummary:
      '已提供零依赖 Node.js 后端、JSON 持久化、交接包编译、' +
      '客户端桥接、文件安全校验及独立冒烟测试脚本。实际运行结果以本机测试为准。',
    handoffPrompt: [
      '# Neko × GPT Relay Studio 自举任务 #001',
      '',
      '猫猫已完成架构、接口契约与前端工作台。',
      'GPT 负责实现 Node.js 22 原生 ESM 后端与自动化冒烟测试。',
      '',
      '请检查以下文件并完成最终验收：',
      '- ARCHITECTURE.md',
      '- API_CONTRACT.md',
      '- frontend/src/App.tsx',
      '- backend/src/server.mjs',
      '- backend/src/smokeTest.mjs',
      '',
      '测试命令：node backend/src/smokeTest.mjs'
    ].join('\n'),
    gptTarget: 'desktop',
    artifacts: [],
    timeline: [],
    reviewChecklist: createChecklist(true),
    reviewNote: '',
    createdAt: now,
    updatedAt: now
  };

  const artifacts = [
    ['ARCHITECTURE.md', 'neko', 'doc', '接力工作流与系统架构设计'],
    ['API_CONTRACT.md', 'neko', 'doc', 'REST API 和 SSE 数据契约'],
    ['frontend/src/App.tsx', 'neko', 'frontend', 'React 可视化接力工作台'],
    ['scripts/apply-gpt-response.mjs', 'neko', 'script', 'GPT 回复自动解包脚本'],
    ['backend/package.json', 'gpt', 'backend', '零依赖 ESM 项目配置'],
    ['backend/src/store.mjs', 'gpt', 'backend', '任务持久化与自举种子'],
    ['backend/src/handoffBuilder.mjs', 'gpt', 'backend', '交接包生成与安全文件解包'],
    ['backend/src/bridges.mjs', 'gpt', 'backend', 'Antigravity、剪贴板与 GPT 客户端桥接'],
    ['backend/src/server.mjs', 'gpt', 'backend', 'REST API 与 SSE 编排服务'],
    ['backend/src/smokeTest.mjs', 'gpt', 'test', '独立自动化冒烟测试']
  ];

  for (const [filePath, author, kind, summary] of artifacts) {
    upsertArtifact(task, {
      path: filePath,
      author,
      kind,
      summary,
      updatedAt: now
    });
  }

  addTimeline(task, 'user', '启动自举任务 #001', task.command);
  addTimeline(task, 'neko', '完成架构设计与前端工作台', task.nekoSummary);
  addTimeline(task, 'system', '生成 GPT 接力交接包');
  addTimeline(task, 'gpt', '提交后端实现与冒烟测试脚本', task.gptSummary);
  addTimeline(task, 'system', '进入终审台', '等待指挥官运行冒烟测试并检查前后端联调结果。');

  return task;
}

export async function atomicWriteJson(filePath, value) {
  const directory = path.dirname(filePath);

  await mkdir(directory, { recursive: true });

  const temporary = path.join(directory, `.tasks-${process.pid}-${randomUUID()}.tmp`);

  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      flush: true,
      mode: 0o600
    });

    for(let attempt=0;;attempt++){
      try { await rename(temporary,filePath);break; }
      catch(error){
        if(attempt>=5||!['EPERM','EBUSY','EACCES'].includes(error.code))throw error;
        await new Promise(resolve=>setTimeout(resolve,20*2**attempt));
      }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function validateStoredTasks(tasks) {
  if (!Array.isArray(tasks)) {
    throw new Error('tasks.json 必须是任务数组或包含 tasks 数组的对象。');
  }

  const ids = new Set();

  for (const task of tasks) {
    if (
      !task ||
      typeof task !== 'object' ||
      typeof task.id !== 'string' ||
      !task.id ||
      typeof task.workspacePath !== 'string' ||
      !TASK_STAGES.includes(task.stage) ||
      !Array.isArray(task.timeline) ||
      !Array.isArray(task.artifacts) ||
      !Array.isArray(task.reviewChecklist)
    ) {
      throw new Error('tasks.json 包含无效任务，已停止写入以保护现有数据。');
    }

    if (ids.has(task.id)) {
      throw new Error(`tasks.json 包含重复任务 ID：${task.id}`);
    }

    ids.add(task.id);
  }
}

export async function createTaskStore({
  dataFile = DEFAULT_DATA_FILE,
  projectRoot = PROJECT_ROOT,
  seedDemo = true,
  onChange = _task => {}
} = {}) {
  const absoluteDataFile = path.resolve(dataFile);

  let tasks = [];
  let source = '';

  try {
    source = await readFile(absoluteDataFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  source = source.replace(/^\uFEFF/, '').trim();

  if (source) {
    let parsed;

    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new Error(`无法解析 ${absoluteDataFile}，原始文件已保留。${error.message}`);
    }

    tasks = Array.isArray(parsed) ? parsed : parsed?.tasks;
    validateStoredTasks(tasks);
    for (const item of tasks) {
      if (!WORKFLOW_TOPOLOGIES.includes(item.topology)) item.topology = 'relay';
      // Only records predating model selection lack this field. Preserve a
      // retired or unknown identity so resuming cannot silently change models.
      if (item.nekoModel==null) item.nekoModel='carbon';
      else if(typeof item.nekoModel!=='string'||!item.nekoModel.trim())item.nekoModel='unknown';
      if (typeof item.gptModel !== 'string' || !item.gptModel.trim()) {
        item.gptModel = 'gpt-6.3-astra';
      }
      if (!REASONING_EFFORTS.includes(item.gptReasoningEffort)) {
        item.gptReasoningEffort = 'high';
      }
      if (!Array.isArray(item.lanes)) item.lanes = [];
      if (item.winningLaneId === undefined) item.winningLaneId = null;
    }
  }

  // Serialize the read/check/mutate/write sequence across processes as well
  // as across requests. Reject an outdated snapshot before touching files.
  async function exclusive(operation){
    const {DatabaseSync}=await import('node:sqlite');
    await mkdir(path.dirname(absoluteDataFile),{recursive:true});
    const guard=new DatabaseSync(absoluteDataFile+'.lock');
    try{
      try{guard.exec('BEGIN EXCLUSIVE')}
      catch(error){
        if(error.errcode===5)throw httpError(409,'另一个窗口正在保存，请稍后重试。');
        throw error;
      }
      const disk=await readFile(absoluteDataFile,'utf8').catch(error=>{
        if(error.code==='ENOENT')return '';
        throw error;
      });
      if(disk.replace(/^\uFEFF/,'').trim()!==source)throw httpError(409,'任务已被其他实例修改，请重新打开后再保存。');
      return await operation();
    }finally{guard.close()}
  }
  async function persist(next){
    await atomicWriteJson(absoluteDataFile,next);
    source=JSON.stringify(next,null,2);
    tasks=next;
  }
  if (seedDemo && tasks.length === 0) {
    await exclusive(()=>persist([createBootstrapTask(projectRoot)]));
  }

  // 单进程串行提交，避免并发 PATCH、后台桥接与代码落盘相互覆盖。
  let queue = Promise.resolve();

  /** @template T @param {() => T | PromiseLike<T>} operation @returns {Promise<T>} */
  function serialize(operation) {
    const result = queue.then(()=>exclusive(operation));
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  function notify(task) {
    try {
      onChange(structuredClone(task));
    } catch (error) {
      console.error('[Relay Store] SSE 广播失败：', error.message);
    }
  }

  function list() {
    return structuredClone(tasks).sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
    );
  }

  function get(id) {
    const task = tasks.find((item) => item.id === id);

    if (!task) {
      throw httpError(404, '任务不存在。');
    }

    return structuredClone(task);
  }

  async function insert(task) {
    return serialize(async () => {
      if (tasks.some((item) => item.id === task.id)) {
        throw httpError(409, '任务 ID 已存在。');
      }

      const record = structuredClone(task);
      record.updatedAt = timestamp();

      const next = [...tasks, record];

      await persist(next);
      notify(record);

      return structuredClone(record);
    });
  }

  async function update(id, mutate) {
    return serialize(async () => {
      const index = tasks.findIndex((item) => item.id === id);

      if (index === -1) {
        throw httpError(404, '任务不存在。');
      }

      const previous = tasks[index];
      const draft = structuredClone(previous);
      if (previous.stage === 'APPROVED') throw httpError(409, '已归档任务只读，请新建任务。');
      const transaction = [];
      let result;
      try {
        result = await mutate(draft, transaction);

        const previousTime = Date.parse(previous.updatedAt);

        draft.updatedAt = new Date(
          Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)
        ).toISOString();

        draft.id = previous.id;
        draft.createdAt = previous.createdAt;

        if (!TASK_STAGES.includes(draft.stage)) {
          throw new Error(`非法任务状态：${draft.stage}`);
        }

        const next = tasks.slice();
        next[index] = draft;
        await persist(next);
      } catch (error) {
        const failures=[];
        for(const change of transaction.reverse()){
          try{await change.rollback()}catch(e){failures.push(e)}
        }
        if(failures.length)throw new AggregateError([error,...failures],'任务未提交，部分文件回滚失败，请核对备份。',{cause:error});
        throw error;
      }
      for(const change of transaction){
        try{await change.cleanup()}catch(e){console.warn('提交后清理临时文件失败',e.code)}
      }
      notify(draft);

      return {
        task: structuredClone(draft),
        result
      };
    });
  }

  return {
    dataFile: absoluteDataFile,
    stageCounts: () => Object.fromEntries(TASK_STAGES.map(stage =>
      [stage, tasks.filter(task => task.stage === stage).length])),
    list,
    get,
    insert,
    update,
    idle: () => queue
  };
}
