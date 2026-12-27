import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { JobRecord } from '../contracts.mjs'
import { gitLock } from '../gitFlow.mts'
import { normalizeRelativePath, validateWorkspaceFile } from '../handoffBuilder.mts'
import { runtimePaths } from '../localPaths.mts'
import { required } from '../required.mts'
import { gitArgs } from '../runtimeSafety.mts'
import { fingerprint } from '../workspaceFiles.mts'
import { command } from './projectProcess.mts'

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
function check(ok: unknown, msg: string, code = 'GIT_CONFLICT'): asserts ok {
  if (!ok) throw Object.assign(Error(msg), { code, status: 409 })
}
const safe = (file: string) =>
  normalizeRelativePath(file) === file &&
  !/(^|\/)(\.git|\.relay|\.env(?:\..*)?|\.ssh|id_rsa|credentials|secrets?)(\/|$)|\.(pem|key|pfx|p12)$|[^\x20-\uffff]|[\x7f]/i.test(
    file
  )
function environment(env: NodeJS.ProcessEnv) {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^GIT_|^GH_(?:REPO|HOST|DEBUG|BROWSER|EDITOR)/i.test(key))
  )
  return {
    ...clean,
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_HOST: 'github.com',
  }
}
async function invoke(
  exe: string,
  args: string[],
  opts: {
    cwd: string
    env: {
      GIT_LITERAL_PATHSPECS: string
      GIT_TERMINAL_PROMPT: string
      GIT_OPTIONAL_LOCKS: string
      GH_PROMPT_DISABLED: string
      GH_NO_UPDATE_NOTIFIER: string
      GH_HOST: string
    }
  }
) {
  const r = await command(exe, args, { timeout: 60000, limit: 4 * 1024 * 1024, ...opts }).catch(() => null)
  check(
    r?.exitCode === 0,
    exe === 'git'
      ? 'Git 操作未完成，请检查安装、仓库状态或身份设置。'
      : '请检查 GitHub CLI 登录与网络。可按原预览重新核对远端。',
    'GIT_COMMAND'
  )
  return required(r, 'r').stdout.trimEnd()
}
function summary(task: JobRecord, chosen: string[]) {
  const t = task.orchestration.testResult
  const tests = t
    ? '状态 ' +
      (t.status ?? '未报告') +
      '，通过 ' +
      (t.passed ?? t.tests ?? '未知') +
      '，跳过 ' +
      (t.skipped ?? '未知')
    : '未记录自动化结果'
  const shots = t?.screenshots ?? []
  const title =
    String(task.title || 'Neko 交付')
      .replace(/[^\x20-\uffff]|[\x7f]/g, ' ')
      .trim()
      .slice(0, 120) || 'Neko 交付'
  const lines = [
    `## ${title}`,
    '',
    task.orchestration.project.writebackSource
      ? '本次提交来自已完成任务的勾选文件。验收记录对应合并外部修改前的候选。'
      : '本次提交来自已完成任务的勾选文件。验收记录对应完整交付候选。',
    '',
    ...chosen.map((file: string) => `- ${file.replace(/[\x60<>]/g, '')}`),
    '',
    '## 验收',
    tests,
    `桌面和窄屏截图${shots.length ? `共 ${shots.length} 张，保留在本地任务中，未上传。` : '未记录。'}`,
  ]
  return { title, body: lines.join('\n') }
}
export async function publishDraft(
  view: { head: string; repo: string; base: string; branch: string; body: string; title: string },
  commit: string,
  run: (exe: string, args: string[]) => Promise<string>
) {
  const { repo, branch, base, head, title, body } = view
  const ref = `refs/heads/${branch}`
  const url = `https://github.com/${repo}.git`
  await run('gh', ['auth', 'status', '--hostname', 'github.com'])
  const refs = (await run('git', ['ls-remote', '--refs', url, ref, `refs/heads/${base}`])).split(/\r?\n/)
  const remote = (name: string) => refs.find((r: string) => r.endsWith(`\t${name}`))?.split('\t')[0]
  check(remote(`refs/heads/${base}`) === head, '远端基线已经改变，请核对目标仓库和分支。')
  const existing = remote(ref)
  check(!existing || existing === commit, '同名远端分支指向其他提交，已停止。')
  const rows = JSON.parse(
    await run('gh', [
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      branch,
      '--base',
      base,
      '--state',
      'all',
      '--json',
      'url,headRefOid,isCrossRepository,headRefName,baseRefName,state,isDraft',
    ])
  )
  check(Array.isArray(rows), '无法核对既有 PR。')
  const prior = rows.find(
    (r: { headRefName: unknown; baseRefName: unknown; isCrossRepository: boolean }) =>
      r.headRefName === branch && r.baseRefName === base && r.isCrossRepository === false
  )
  if (prior) {
    check(existing === commit && prior.headRefOid === commit, '已有 PR 的提交与本次不一致。')
    return { url: prior.url, state: prior.state, draft: prior.isDraft, reused: true }
  }
  // Empty lease permits creation only. Never overwrite an existing remote ref.
  if (!existing) await run('git', ['push', `--force-with-lease=${ref}:`, url, `${commit}:${ref}`])
  const link = await run('gh', [
    'pr',
    'create',
    '--repo',
    repo,
    '--head',
    branch,
    '--base',
    base,
    '--draft',
    '--title',
    title,
    '--body',
    body,
  ])
  check(
    link.startsWith(`https://github.com/${repo}/pull/`) && /\/\d+$/.test(link),
    '未收到可核对的 PR 地址，请使用原预览重试核对。'
  )
  return { url: link, state: 'OPEN', draft: true }
}

export async function gitDelivery(
  task: JobRecord,
  input: { action: unknown; files?: string[]; confirmed?: boolean; digest?: string; confirmRepo?: unknown },
  { env = process.env, options = {}, run = invoke, current = () => task } = {}
) {
  check(env.NEKO_CORE_GIT !== '0', '本机已关闭 Git 交付。')
  const s = task.orchestration,
    p = s.project
  check(
    s.status === 'completed' && p?.baseline && s.documents && !task.writebackIssue,
    '仅支持已完成写回的工程。'
  )
  const op = input?.action
  check(typeof op === 'string' && ['preview', 'commit', 'draft'].includes(op), '不支持此 Git 操作。')
  const root = task.workspacePath
  return gitLock(root, async () => {
    const clean = environment(env)
    const cli = (bin: string, args: string[], extra = {}) =>
      run(bin === 'gh' ? runtimePaths.gh || 'gh' : 'git', bin === 'gh' ? args : gitArgs(args), {
        cwd: root,
        env: clean,
        ...extra,
      })
    const git = (args: string[], extra?: { env?: NodeJS.ProcessEnv; input?: string | Buffer }) =>
      cli('git', args, extra)
    check(
      (await realpath(await git(['rev-parse', '--show-toplevel']))) === (await realpath(root)),
      '请选择 Git 仓库根目录。'
    )
    const base = await git(['branch', '--show-current'])
    check(/^[A-Za-z0-9_][A-Za-z0-9./_-]{0,159}$/.test(base), '需要明确的源分支。')
    const head = await git(['rev-parse', '--verify', 'HEAD'])
    const remote = await git(['remote', 'get-url', '--push', 'origin']).catch(() => '')
    const repo =
      /^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(
        remote
      )?.[1]
    // Never sweep the user's pre-existing, uncommitted edits into a delivery.
    // The Git parent must match the reviewed disk bytes, even after a merge.
    const baseline = { ...p.baseline }
    const sourceFiles = { ...p.source }
    for (const [file, before] of Object.entries(p.writebackSource ?? {})) {
      baseline[file] = before === null ? null : sha(before)
      if (before === null) delete sourceFiles[file]
      else sourceFiles[file] = before
    }
    const eligible = p.files.filter(
      (f) =>
        Object.hasOwn(s.documents, f) &&
        Object.hasOwn(baseline, f) &&
        (s.documents[f] === null ? null : sha(s.documents[f])) !== baseline[f]
    )
    check(eligible.length && eligible.every(safe), '没有可提交的验收变更，或文件不在许可范围。')
    const chosen = input.files ?? eligible
    check(
      Array.isArray(chosen) &&
        chosen.length &&
        chosen.every((f) => eligible.includes(f)) &&
        new Set(chosen).size === chosen.length,
      '请勾选已验收的文件。'
    )
    const files = [...chosen].sort()
    const tree = await git(['ls-tree', '-z', head, '--', ...files])
    const entries = new Map<string, { mode: string; oid: string }>(
      tree
        .split('\0')
        .filter(Boolean)
        .map((s) => {
          const [spec, file] = s.split('\t')
          const [mode, type, oid] = spec.split(' ')
          check(type === 'blob' && ['100644', '100755'].includes(mode), '不支持链接或子模块。')
          return [file, { mode, oid }]
        })
    )
    const verify = async () => {
      const fresh = current()
      check(
        fresh?.updatedAt === task.updatedAt &&
          fresh?.orchestration.status === 'completed' &&
          (await git(['rev-parse', 'HEAD'])) === head &&
          (await git(['branch', '--show-current'])) === base,
        '任务或仓库基线已改变。'
      )
      for (const file of files) {
        const { absolute } = await validateWorkspaceFile(root, file, options)
        check(
          (await fingerprint(absolute)) === (s.documents[file] === null ? null : sha(s.documents[file])),
          `验收后有外部改动 · ${file}`
        )
      }
    }
    await verify()
    for (const file of files) {
      const old = baseline[file]
      if (old === null) {
        check(!entries.has(file), `基线存在同名文件 · ${file}`)
        continue
      }
      const source = sourceFiles[file]
      check(typeof source === 'string' && sha(source) === old && entries.has(file), `缺失基线 · ${file}`)
      const original = await git(['hash-object', '--stdin'], { input: source })
      const oid = required(entries.get(file), 'get').oid
      check(
        original === oid ||
          (source.includes('\r\n') &&
            (await git(['hash-object', '--stdin'], { input: source.replace(/\r\n/g, '\n') })) === oid),
        `交付前已有未提交内容，无法独立提交 · ${file}`
      )
    }
    const description = summary(task, files)
    const digest = sha(
      JSON.stringify([
        task.id,
        task.updatedAt,
        s.planHash,
        root,
        repo,
        base,
        head,
        description,
        files.map((f) => [f, baseline[f], s.documents[f]]),
      ])
    )
    const branch = `codex/neko-${digest.slice(0, 16)}`
    const view = {
      ...description,
      eligible,
      files,
      digest,
      repo,
      base,
      head,
      branch,
      canPublish: !!repo && env.NEKO_GIT_PUBLISH === '1',
    }
    if (op === 'preview') return view
    check(input.confirmed === true && input.digest === digest, '请重新预览并确认本次提交。')
    if (op === 'draft')
      check(view.canPublish && input.confirmRepo === repo, '外部发布未开启或目标仓库不匹配。')
    const ref = `refs/heads/${branch}`
    const dir = await mkdtemp(path.join(tmpdir(), 'neko-git-'))
    const index = { env: { ...clean, GIT_INDEX_FILE: path.join(dir, 'index') } }
    let commit: string
    try {
      await git(['read-tree', head], index)
      for (const file of files) {
        if (s.documents[file] === null) await git(['update-index', '--force-remove', '--', file], index)
        else {
          const blob = await git(['hash-object', '-w', '--stdin'], { input: s.documents[file] })
          await git(
            ['update-index', '--add', '--cacheinfo', entries.get(file)?.mode ?? '100644', blob, file],
            index
          )
        }
      }
      const treeId = await git(['write-tree'], index)
      const actual = (
        await git(['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only', '-z', head, treeId])
      )
        .split('\0')
        .filter(Boolean)
      check(
        actual.length === files.length && actual.every((f) => files.includes(f)),
        'Git 实际内容与勾选范围不一致。'
      )
      await verify()
      const prior = await git(['for-each-ref', '--format=%(objectname)', ref])
      if (prior) {
        check(
          /^[0-9a-f]{40,64}$/.test(prior) &&
            (await git(['show', '-s', '--format=%T %P', prior])) === `${treeId} ${head}`,
          '独立分支已改变。'
        )
        commit = prior
      } else {
        check(op === 'commit', '请先确认本地独立分支。')
        commit = await git([
          'commit-tree',
          treeId,
          '-p',
          head,
          '-m',
          description.title,
          '-m',
          `Neko delivery ${digest}`,
        ])
        await git(['update-ref', ref, commit, '0'.repeat(head.length)])
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
    if (op === 'commit') return { ...view, commit }
    await verify()
    return {
      ...view,
      commit,
      pr: await publishDraft({ ...view, repo: required(repo, 'repository') }, commit, cli),
    }
  })
}
