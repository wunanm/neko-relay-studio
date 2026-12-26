import type { CaseItem } from '../contracts.mjs'
import { retainedPaths } from './fileOps.mjs'
import { suiteHash, validScenario } from './browserCases.mjs'

export const testKinds = ['call', 'throws', 'json', 'contains', 'excludes']
export const generatedTestFile = '.neko-acceptance.test.mjs'

export const caseInstructions = [
  '同步设计 cases 验收用例，先明确需求中的输入和期望，再安排实现。每项包含 criterion（验收条件序号，从 1 开始）、title、kind、file（交付路径）、input 和 expected（均为字符串）。绝不输出测试代码或命令。',
  'JS、TypeScript 或已启用的 Python 模块用 call 或 throws，input 是 JSON 数组字符串，首项为导出名（默认导出用 default），其余项为实参。call 的 expected 是 JSON 编码的返回值，throws 填异常类型名。明确导出名和参数，覆盖正常值与空值或边界，优先用可直接运行的 .mjs。例 {"criterion":1,"title":"空清单返回零","kind":"call","file":"count.mjs","input":"[\\"count\\",[]]","expected":"0"}。',
  'JSON 文件用 json，input 是 JSON 键路径数组字符串，根节点填 "[]"，expected 是 JSON 编码的值。文件内容用 contains 或 excludes，input 填 "[]"，expected 填要检查的文字。不要用内容匹配代替运行行为。每个条件尽量给可复现用例，共不超过 12 个。text 任务或没有可自动核验的条件用 cases: []。无法实测的条件保留为独立人工核对项，不要编造预期。',
]

function check(ok: unknown, hint?: string): asserts ok {
  if (!ok) throw Object.assign(Error('测试用例与交付范围或接口不符'), { code: 'INVALID_TEST_CASE', hint })
}

function parse(value: string, hint?: string) {
  try {
    return JSON.parse(value, (_, v) => {
      check(typeof v !== 'number' || Number.isFinite(v))
      return v
    })
  } catch {
    check(false, hint)
  }
}

// The model supplies data only. The same interpreter and inputs are used for every attempt.
const runner = `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

for (const { id, file, kind, input, expected } of cases) {
  test(id, { timeout: 4000 }, async () => {
    if (kind === 'call' || kind === 'throws') {
      const [name, ...args] = input;
      const mod = await import(pathToFileURL(file).href);
      const fn = mod[name];
      assert.equal(typeof fn, 'function', file + ' 缺少导出函数 ' + name);
      if (kind === 'throws') await assert.rejects(async () => fn(...args), { name: expected });
      else assert.deepStrictEqual(await fn(...args), expected);
      return;
    }
    const text = await readFile(file, 'utf8');
    if (kind === 'json') {
      let actual = JSON.parse(text);
      for (const key of input) {
        assert.ok(actual != null && Object.hasOwn(actual, key), '缺少字段 ' + key);
        actual = actual[key];
      }
      assert.deepStrictEqual(actual, expected);
    } else {
      assert.equal(text.includes(expected), kind === 'contains');
    }
  });
}
`

// A missing criterion, text search or untested file always leaves final delivery to a person.
type CaseInput = {
  criterion: number
  title: string
  kind: string
  file: string
  input: string
  expected: unknown
}
export function generateSuite(
  raw: CaseInput[],
  project: { files: string[]; fileOps?: { from: string }[]; live?: unknown; python?: unknown } | undefined,
  acceptance: unknown[],
  browser = false,
  minFunctionCases?: number
) {
  const targets = project
    ? retainedPaths({
        files: project.files,
        fileOps: project.fileOps?.map((op) => ({ from: op.from })),
      }).filter((file): file is string => typeof file === 'string')
    : []
  const pages = raw.filter((c) => c.kind === 'browser')
  check(pages.length <= 6 && (browser || !pages.length), '浏览器场景最多6个，需启用浏览器验收')
  if (project?.live) check(pages.length > 0 && pages.length === raw.length)
  if (browser && project && !project.live) {
    check(
      targets
        .filter((f: string) => /\.html?$/i.test(f))
        .every((file: string) => pages.some((c) => c.file === file)),
      '每个交付 HTML 都要有 browser 用例，file 填 HTML 路径'
    )
  }
  check(raw.length <= 12 && (project || raw.length === 0))
  if (minFunctionCases)
    check(raw.length && project && raw.every((c) => c.kind === 'call'), '需要函数行为用例')
  if (project?.python) check(raw.length > 0, 'Python 函数验收需要可执行用例')
  if (!raw.length || !project) return
  const seen = new Set()
  const cases: CaseItem[] = raw.map(({ criterion, title, kind, file, input: rawInput, expected }, index) => {
    const at = `第${index + 1}项用例`
    check(
      criterion >= 1 && criterion <= acceptance.length,
      `${at} criterion 必须在 1 到 ${acceptance.length} 之间`
    )
    check(title.length <= 120 && targets.includes(file), `${at} 文件必须是交付路径，标题最多120个字符`)
    const input: unknown = parse(rawInput, `${at} input 必须是 JSON 数组字符串`)
    check(Array.isArray(input), `${at} input 必须为数组`)
    if (project.python) check(kind === 'call' || kind === 'throws', `${at} Python 仅支持函数调用。`)
    if (kind === 'browser') {
      check(typeof expected === 'string')
      expected = parse(expected, `${at} expected 必须是 JSON 断言数组字符串`)
      check(
        validScenario(project.live ? 'page.html' : file, input, expected),
        at +
          ' 浏览器动作或断言格式错误。文件为 HTML，操作至多8行，断言1到8行。click、visible、hidden 只写操作名和选择器，count 的第三项必须为整数。'
      )
    } else if (kind === 'call' || kind === 'throws') {
      check(
        (project.python
          ? /^(?:[a-zA-Z_]\w*\/)*[a-zA-Z_]\w*\.py$/.test(file)
          : /\.(?:[cm]?js|ts|mts)$/i.test(file)) &&
          typeof input[0] === 'string' &&
          /^[a-zA-Z_$][\w$]*$/.test(input[0])
      )
      check(typeof expected === 'string')
      if (kind === 'throws') check(/^[\w$]*Error$/.test(expected))
      else expected = parse(expected)
    } else if (kind === 'json') {
      check(
        /\.json$/i.test(file) && input.every((k: unknown) => typeof k === 'string' || Number.isSafeInteger(k))
      )
      check(typeof expected === 'string')
      expected = parse(expected)
    } else {
      check(input.length === 0 && (kind === 'contains' || kind === 'excludes'))
    }
    const key = JSON.stringify([
      file,
      kind === 'throws' ? 'call' : kind,
      input,
      ['contains', 'excludes', 'browser'].includes(kind) ? expected : null,
    ])
    check(!seen.has(key), `${at} 与之前的用例重复，请合并相同的操作和断言`)
    seen.add(key)
    return { id: `Neko-${index + 1}`, criterion, title, kind, file, input, expected }
  })
  const behavioral = cases.filter((c: { kind: string }) =>
    ['call', 'throws', 'json', 'browser'].includes(c.kind)
  )
  const covered = acceptance.every((_: unknown, i) =>
    behavioral.some((c: { criterion: number }) => c.criterion === i + 1)
  )
  const other = targets.filter(
    (file: string) =>
      !behavioral.some((c: { file: string; kind: string }) => c.file === file && c.kind !== 'throws')
  )
  const complete = covered && !other.length
  if (minFunctionCases) {
    const missing = targets.filter(
      (file: string) => cases.filter((c: { file: string }) => c.file === file).length < minFunctionCases
    )
    check(!missing.length, `每个模块至少 ${minFunctionCases} 条不同的 call，请补齐 ${missing.join(', ')}`)
    check(complete, '验收条件缺少 call 覆盖。将工程约束保留在对应步骤，逐项验证行为条件。')
  }
  // A static page may exercise companion files. Require recorded loading on
  // both viewports as well as behavioral assertions and a separate visual pass.
  const companions =
    covered &&
    !project.live &&
    pages.length === cases.length &&
    pages.some((c) => c.input.length) &&
    other.length &&
    other.every((f: string) => /\.(css|m?js|svg)$/i.test(f))
      ? other
      : undefined
  const local = cases.filter((c: { kind: string }) => c.kind !== 'browser')
  const source = project.python
    ? JSON.stringify(local)
    : local.length
      ? `const cases = JSON.parse(${JSON.stringify(JSON.stringify(local))});\n${runner}`
      : ''
  return { cases, complete, ...(companions && { companions }), source, hash: suiteHash(cases, source) }
}

export function caseResults(cases: { id: string }[], stdout: string) {
  const rows = new Map<string, string>()
  for (const [, verdict, id] of stdout.matchAll(/^(ok|not ok) \d+ - (Neko-\d+)\r?$/gm)) {
    rows.set(id, verdict === 'ok' ? 'passed' : 'failed')
  }
  return cases.map(({ id }: { id: string }) => ({ id, status: rows.get(id) ?? 'not_run' }))
}
