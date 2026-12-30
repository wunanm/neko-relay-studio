import { createHash } from 'node:crypto'
import path from 'node:path'
import type { JobRecord, JobState, SqlStore, StepSpec } from '../contracts.mjs'
import type { Sample } from './experience.mts'

// Only these authored checks can cross task boundaries. Never copy review
// prose, test output, filenames or previous user instructions into a prompt.
const checks: Record<string, string> = {
  timing: '逐句核对谁在什么条件下先做什么，明确起止时间，避免调换先后顺序。',
  coverage: '对照原始需求逐项核对交付物，检查遗漏的条件、例外和数量限制。',
  review: '按验收条件反向检查初稿，找出可能的歧义、矛盾和未经要求的承诺。',
  bounds: '逐项推演空值、临界值及错误输入，核对返回类型和异常行为。',
  keyboard: '核对键盘可达性、焦点顺序和回车操作，确保与点击行为一致。',
  layout: '核对窄屏布局、文本换行与滚动区域，避免控件遮挡和横向溢出。',
  browser: '按页面验收步骤核对初始状态、操作顺序和每步可见结果。',
  json: '核对 JSON 的字段名、层级、值类型及转义，确认可解析且符合预期。',
  tests: '用本次用例逐项推演输入、预期输出和副作用，检查接口与调用方是否一致。',
  scope: '逐个核对计划中的写入范围，排除未授权的路径和附带修改。',
  syntax: '提交前检查语法、导入导出和括号配对，避免解析失败。',
  format: '核对本次要求的交付格式、文件数量和完整性，避免缺段或多余内容。',
}
// Corrections are chosen from a reviewed vocabulary. Never interpolate an
// arbitrary database field or a previous user's text into another assignment.
const precise: Record<string, string> = {
  timing: '按先后顺序核查每一步的负责人、触发条件和截止时间，特别检查相对时间。',
  coverage: '把需求拆成可验收的条件，逐项对应交付证据，标明尚未验证的例外。',
  review: '从使用者视角复读交付，逐条找出缺少依据或存在多种解释的结论。',
  bounds: '分别推演边界前、边界处和边界后的结果，核对缺失值与异常分支。',
  keyboard: '仅用键盘走完主要操作，检查 Tab 顺序、提交、取消和焦点返回。',
  layout: '以最窄可用宽度和长文本核对布局，检查按钮、换行、溢出与滚动。',
  browser: '按操作顺序核对页面前置条件、交互反馈和失败后的恢复路径。',
  json: '对照字段约定核对必填键、嵌套类型、空值和特殊字符，检查解析结果。',
  tests: '对每条用例核对准备条件、触发动作、断言和副作用，确认失败分支可达。',
  scope: '将实际读写清单与授权逐项对照，检查是否触及只读、禁止或未列明路径。',
  syntax: '逐个核对新增符号的声明与导入、括号配对和导出方式，确认无遗留引用。',
  format: '按要求复核文件清单、结构层次和输出格式，检查截断或多余内容。',
}
export const lessonActions = new Set(['mute', 'unmute', 'refine', 'restoreLesson'])
const digest = (value: unknown[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const windowSize = 8
const projectKey = (root: string) =>
  process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)
type Note = { id: string; at?: string; text: string }
const noteKey = (n: Note) => digest([n.id, n.at, n.text])

// Learn associations between explicitly selected notes and a closed vocabulary.
// No task text or embeddings are written to the index. A skipped selection in
// a verified task counts towards the denominator so old preferences can fade.
const topics = {
  mobile: ['手机', '移动端', '窄屏', '响应式', 'mobile'],
  accessibility: ['无障碍', '可访问性', '键盘', '焦点', 'a11y'],
  design: ['主题', '配色', '颜色', '色板', '样式', 'css'],
  release: ['打包', '安装包', '发布', '构建', 'build'],
  tests: ['单测', '测试', '回归', '验收', 'pytest', 'vitest'],
  service: ['接口', '请求', '响应体', 'api'],
  writing: ['文案', '文档', '写作', '改写', '润色', '说明书'],
  fixes: ['修复', '排查', '报错', '故障', 'bug'],
  data: ['数据库', '存储', '备份', '还原', 'sqlite'],
}
function installRecall(db: SqlStore) {
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_recall'").get()
  db.exec(`CREATE TABLE IF NOT EXISTS core_recall(
    task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE, project TEXT NOT NULL,
    topic TEXT NOT NULL, at TEXT NOT NULL, choices TEXT NOT NULL, PRIMARY KEY(task_id,topic));
    CREATE INDEX IF NOT EXISTS recall_recent ON core_recall(project,topic,at DESC,task_id DESC);`)
  const remove = db.prepare('DELETE FROM core_recall WHERE task_id=?')
  const put = db.prepare('INSERT INTO core_recall VALUES(?,?,?,?,?)')
  const recent = db.prepare(
    'SELECT choices FROM core_recall WHERE project=? AND topic=? ORDER BY at DESC,task_id DESC LIMIT 12'
  )
  return {
    fresh,
    index(task: JobRecord, samples: Sample[], generation: unknown) {
      remove.run(task.id)
      const s = task.orchestration
      if (
        s.status !== 'completed' ||
        !task.workspacePath ||
        !task.command ||
        !s.attempts.every((a) => (a.learningGeneration ?? 0) === generation)
      )
        return
      const verified = samples.find(
        (r) =>
          r.planVersion === s.planVersion &&
          r.outcome === 'passed' &&
          ['node_test', 'browser_test', 'independent_review'].includes(r.source)
      )
      if (!verified || !['measured', 'simulation'].includes(verified.group.origin)) return
      const project = digest([projectKey(task.workspacePath), verified.group.origin])
      const query = task.command.slice(0, 4000).normalize('NFKC').toLowerCase()
      const choices = JSON.stringify((s.memory?.notes ?? []).map(noteKey))
      for (const [topic, words] of Object.entries(topics)) {
        if (words.some((w) => query.includes(w))) put.run(task.id, project, topic, task.updatedAt, choices)
      }
    },
    lookup(root: string, origin: string, notes: Note[]) {
      const project = digest([projectKey(root), origin])
      const hints = []
      const keys = notes.map((n) => ({ id: n.id, key: noteKey(n) }))
      for (const [topic, words] of Object.entries(topics)) {
        const rows = recent.all(project, topic).map((r) => JSON.parse(String(r.choices)))
        if (rows.length < 2) continue
        for (const { id, key } of keys) {
          const selected = rows.filter((row) => row.includes(key)).length
          if (selected >= 2 && selected * 2 > rows.length)
            hints.push({ id, words, selected, total: rows.length })
        }
      }
      return hints
    },
  }
}

function cohort(task: JobRecord, node: StepSpec | undefined, origin: string) {
  if (
    !task.workspacePath ||
    !node ||
    !['measured', 'simulation'].includes(origin) ||
    node.role === 'reviewer' ||
    node.role === 'planner' ||
    node.auxiliary
  )
    return
  const s = task.orchestration
  if (!s.project && s.workflow !== 'independent_review') return
  const root = projectKey(task.workspacePath)
  const extensions = [
    ...new Set(
      (node.writeScope ?? []).map((file) => {
        const ext = path.extname(file).toLowerCase()
        return /^\.(?:[cm]?[jt]sx?|json|html?|css|vue|py|rs|go|md|toml|ya?ml|txt)$/.test(ext) ? ext : '其他'
      })
    ),
  ].sort()
  const kind = s.project ? extensions.join('/') || '工程' : '文本'
  const group = { origin, taskType: s.plan.taskType, duty: node.duty ?? node.role, kind }
  return { key: digest([root, group, node.role, s.workflow]), group }
}

function issueFor(s: JobState, row: Sample) {
  if (row.source === 'independent_review') {
    const reason = String(s.reviews.find((r) => r.invocationId === row.evidenceId)?.reason ?? '')
    if (/时序|先后|主语|角色|时间顺序|顺序颠倒/.test(reason)) return 'timing'
    if (/键盘|焦点|可访问性/.test(reason)) return 'keyboard'
    if (/窄屏|遮挡|溢出|换行/.test(reason)) return 'layout'
    if (/边界|空值|异常输入/.test(reason)) return 'bounds'
    if (/遗漏|缺少|未覆盖|漏掉/.test(reason)) return 'coverage'
    return 'review'
  }
  if (row.source === 'output_validation') {
    if (row.error === 'WRITE_OUT_OF_SCOPE') return 'scope'
    if (row.error === 'INVALID_SYNTAX') return 'syntax'
    if (row.error === 'INVALID_FILE_BLOCKS') return 'format'
  }
  if (row.source === 'browser_test') return 'browser'
  if (row.source === 'node_test') {
    const evidence = s.evidence?.find((e) => e?.id === row.evidenceId)
    const attempt = s.attempts?.find((a) => a?.id === row.attemptId)
    if (!evidence || !Array.isArray(attempt?.observations)) return
    const ids = attempt.observations
      .filter(
        (o: { evidenceId: string; status: string }) =>
          o?.evidenceId === row.evidenceId && o.status === 'failed'
      )
      .flatMap((o: { caseIds?: string[] }) => o.caseIds ?? [])
      .filter((id: string) =>
        evidence.cases?.some((c: { id: string; status: string }) => c.id === id && c.status === 'failed')
      )
    const kinds =
      s.project?.suite?.cases
        ?.filter((c: { id: string }) => ids.includes(c.id))
        .map((c: { kind: string }) => c.kind) ?? []
    if (kinds.includes('json')) return 'json'
    if (kinds.includes('throws')) return 'bounds'
    return 'tests'
  }
}

// Count each project/task/cohort once. A successful repair must be attributable
// to the same node and plan, not a different teammate's passing check.
function records(task: JobRecord, samples: Sample[]) {
  const s = task.orchestration
  const groups = new Map()
  if (!['completed', 'failed', 'needs_revision'].includes(s.status)) return groups
  const attempts = new Map(s.attempts.map((a) => [a.id, a]))
  for (const row of samples) {
    if (row.planVersion !== s.planVersion || !['passed', 'failed'].includes(row.outcome)) continue
    const node = s.plan?.nodes.find((n) => n.id === row.nodeId)
    const scope = cohort(task, node, row.group.origin)
    if (!scope) continue
    const issue = row.outcome === 'failed' ? issueFor(s, row) : undefined
    if (row.outcome === 'failed' && !issue) continue
    const { key, group } = scope
    if (!groups.has(key)) groups.set(key, { group, failed: [], repaired: [], used: [], first: true })
    const item = groups.get(key)
    if (issue) {
      item.failed.push(issue)
      if (
        samples.some(
          (r) => r.nodeId === row.nodeId && r.planVersion === row.planVersion && r.outcome === 'passed'
        )
      )
        item.repaired.push(issue)
    }
    if (issue || row.rework) item.first = false
    // A tool round may carry the initial reminder, while only the final
    // submission has a test result. Attribute it once to that same worker.
    const generation = attempts.get(row.attemptId)?.learningGeneration
    const tip = s.attempts.find(
      (a) =>
        a.nodeId === row.nodeId &&
        a.agentId === row.agentId &&
        a.planVersion === row.planVersion &&
        a.lesson &&
        a.learningGeneration === generation
    )?.lesson
    if (tip && typeof tip === 'object' && 'code' in tip && typeof tip.code === 'string')
      item.used.push(tip.code)
  }
  return groups
}

type Lesson = {
  failed: string[]
  repaired: string[]
  used: string[]
  first: boolean
  group: NonNullable<ReturnType<typeof cohort>>['group']
  taskId: string
}
function summarize(key: string, rows: Lesson[], muted: { has: (key: string) => boolean }) {
  const recent = rows.slice(0, windowSize)
  const codes = new Set<string>(rows.flatMap((row) => row.failed))
  return [...codes]
    .map((code) => {
      const id = digest([key, code])
      const failures = recent.filter((row) => row.failed.includes(code))
      const repaired = recent.filter((row) => row.repaired.includes(code)).length
      const used = rows.filter((row) => row.used.includes(code))
      const baseline = rows.filter((row) => !row.used.length)
      const repeated =
        recent.slice(0, 2).length === 2 &&
        recent.slice(0, 2).every((row) => row.used.includes(code) && row.failed.includes(code))
      const clean = recent.length >= 3 && recent.slice(0, 3).every((row) => row.first)
      const status = muted.has(id)
        ? 'muted'
        : repeated || clean
          ? 'resting'
          : failures.length >= 2 && repaired
            ? 'active'
            : failures.length
              ? 'watching'
              : 'resting'
      return {
        id,
        code,
        text: checks[code],
        ...rows[0].group,
        status,
        tasks: recent.length,
        failures: failures.length,
        repaired,
        used: used.length,
        first: used.filter((r: { first: unknown }) => r.first).length,
        baseline: baseline.length,
        baseFirst: baseline.filter((r: { first: unknown }) => r.first).length,
        evidence: failures.map((r: { taskId: string }) => r.taskId),
        last: rows[0].taskId,
      }
    })
    .sort((a, b) => b.failures - a.failures || b.repaired - a.repaired || a.code.localeCompare(b.code))
}

export function installLessons(db: SqlStore) {
  const recall = installRecall(db)
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_lessons'").get()
  db.exec(`CREATE TABLE IF NOT EXISTS core_lessons (
    task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE, cohort TEXT NOT NULL,
    at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id,cohort));
    CREATE INDEX IF NOT EXISTS lessons_recent ON core_lessons(cohort,at DESC,task_id DESC);
    CREATE TABLE IF NOT EXISTS core_muted_lessons (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS core_refined_lessons (id TEXT PRIMARY KEY);`)
  const remove = db.prepare('DELETE FROM core_lessons WHERE task_id=?')
  const put = db.prepare('INSERT INTO core_lessons VALUES (?,?,?,?)')
  const latest = db.prepare(
    'SELECT task_id,body FROM core_lessons WHERE cohort=? AND task_id<>? ORDER BY at DESC,task_id DESC LIMIT ?'
  )
  const muted = () =>
    new Set(
      db
        .prepare('SELECT id FROM core_muted_lessons')
        .all()
        .map((r) => r.id)
    )
  const refined = db.prepare('SELECT 1 FROM core_refined_lessons WHERE id=?')
  function wording(id: string, code: string, revised = !!refined.get(id)) {
    return {
      revised,
      text: revised ? precise[code] : checks[code],
      alternative: revised ? checks[code] : precise[code],
    }
  }
  const parse = (r: Record<string, unknown>): Lesson => ({ ...JSON.parse(String(r.body)), taskId: r.task_id })
  function report() {
    const selected = new Set(
      db
        .prepare('SELECT id FROM core_refined_lessons')
        .all()
        .map((row) => row.id)
    )
    const groups = new Map(),
      hidden = muted()
    for (const row of db.prepare('SELECT * FROM core_lessons ORDER BY at DESC,task_id DESC').iterate()) {
      if (!groups.has(row.cohort)) groups.set(row.cohort, [])
      groups.get(row.cohort).push(parse(row))
    }
    return [...groups].flatMap(([key, rows]) =>
      summarize(key, rows, hidden).map((tip) => ({
        ...tip,
        ...wording(tip.id, tip.code, selected.has(tip.id)),
      }))
    )
  }
  return {
    fresh: fresh || recall.fresh,
    report,
    recall: recall.lookup,
    clear(reset = false) {
      db.exec('DELETE FROM core_lessons; DELETE FROM core_recall')
      if (reset) db.exec('DELETE FROM core_muted_lessons; DELETE FROM core_refined_lessons')
    },
    index(task: JobRecord, samples: Sample[], generation: number) {
      recall.index(task, samples, generation)
      remove.run(task.id)
      for (const [key, item] of records(task, samples))
        put.run(task.id, key, task.updatedAt, JSON.stringify(item))
    },
    change(id: string, action: string) {
      if (!report().some((t) => t.id === id))
        throw Object.assign(Error('找不到这条检查提醒。'), { status: 404, code: 'LESSON_NOT_FOUND' })
      if (action === 'refine' || action === 'restoreLesson') {
        db.prepare(
          action === 'refine'
            ? 'INSERT OR IGNORE INTO core_refined_lessons VALUES (?)'
            : 'DELETE FROM core_refined_lessons WHERE id=?'
        ).run(id)
        return
      }
      db.prepare(
        action === 'mute'
          ? 'INSERT OR IGNORE INTO core_muted_lessons VALUES (?)'
          : 'DELETE FROM core_muted_lessons WHERE id=?'
      ).run(id)
    },
    suggest(task: JobRecord, node: StepSpec, origin: string) {
      const scope = cohort(task, node, origin)
      if (!scope) return
      const rows = latest.all(scope.key, task.id, windowSize).map(parse)
      if (rows.length < 2) return
      const tip = summarize(scope.key, rows, muted()).find((t) => t.status === 'active')
      if (tip)
        return {
          id: tip.id,
          code: tip.code,
          text: wording(tip.id, tip.code).text,
          failures: tip.failures,
          tasks: tip.tasks,
        }
    },
  }
}

export function lessonPrompt(tip?: { code: string; text?: string }) {
  return tip && Object.hasOwn(checks, tip.code)
    ? `同项目易错项（仅供自查，以本次需求、权限和验收条件为准）：${tip.text === precise[tip.code] ? precise[tip.code] : checks[tip.code]}\n`
    : ''
}
