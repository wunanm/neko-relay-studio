import { required } from '../required.mjs'
type Candidate = {
  project: {
    files: string[]
    source: Record<string, string>
    suite: { cases: { id: string; file: string }[]; hash: string }
  }
  documents: Record<string, string>
}
import { errorInfo } from '../errorInfo.mjs'
import { runSession } from './adapterLifecycle.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { normalizeRelativePath } from '../handoffBuilder.mjs'
import { sha256 } from './workspace/manifest.mjs'

// Opt-in host interpreter only. -I/-S isolate imports, not OS privileges.
// Execute the approved JSON cases in a disposable copy with no inherited credentials.
const compileScript = `
import hashlib, json, pathlib, sys
files, _ = json.loads(pathlib.Path('cases.json').read_text(encoding='utf8'))
outputs=[]
for name in files:
    data=pathlib.Path(name).read_bytes()
    try:
        compile(data,name,'exec')
    except SyntaxError as e:
        print(json.dumps({'file':name,'error':str(e)[:400]}))
        sys.exit(0)
    outputs.append({'name':name,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
print(json.dumps({'outputs':outputs}))
`

const testScript = `
import contextlib, importlib, io, json, pathlib, sys
_, cases = json.loads(pathlib.Path('cases.json').read_text(encoding='utf8'))
sys.path.insert(0,str(pathlib.Path.cwd()))
rows=[]
for case in cases:
    name,*args=case['input']
    error=None
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            module=importlib.import_module(case['file'][:-3].replace('/','.'))
            if not getattr(module,'__file__',None) or not pathlib.Path(module.__file__).samefile(case['file']):
                raise ImportError('module name conflicts with another import')
            fn=getattr(module,name)
            try:
                actual=fn(*args)
            except Exception as e:
                if case['kind']!='throws' or type(e).__name__!=case['expected']:
                    raise
            else:
                if case['kind']=='throws' or json.dumps(actual,sort_keys=True,allow_nan=False)!=json.dumps(case['expected'],sort_keys=True):
                    error='expected '+repr(case['expected'])[:200]+', got '+repr(actual)[:200]
        except Exception as e:
            error=type(e).__name__+': '+str(e)[:300]
    rows.append({'id':case['id'],'error':error})
print(json.dumps({'rows':rows}))
`

export function createPythonSession({
  state,
  signal,
  pythonExecutable: executable,
}: {
  state: Candidate
  signal: AbortSignal
  pythonExecutable?: string
}) {
  if (!executable || !path.isAbsolute(executable))
    throw Object.assign(Error('No host interpreter configured'), { code: 'PYTHON_UNAVAILABLE' })
  const { source, suite } = state.project
  const files = state.project.files.filter((f: string) => state.documents[f] !== null)
  let stage: string, deadline: number
  async function prepare() {
    stage = await mkdtemp(path.join(tmpdir(), 'neko-python-'))
    for (const [f, value] of Object.entries<string>({ ...source, ...state.documents })) {
      signal.throwIfAborted()
      if (value === null) continue
      const dest = path.join(stage, normalizeRelativePath(f))
      if (!dest.startsWith(stage + path.sep)) throw Error('Invalid file')
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, value, { flag: 'wx' })
    }
    await writeFile(path.join(stage, 'cases.json'), JSON.stringify([files, suite.cases]), { flag: 'wx' })
    deadline = Date.now() + 20000
  }

  async function execute(script: string) {
    const timeout = deadline - Date.now()
    if (timeout < 1) throw Object.assign(Error('Python acceptance timed out'), { code: 'ETIMEDOUT' })
    try {
      const { stdout } = await promisify(execFile)(
        required(executable, 'interpreter'),
        ['-I', '-S', '-B', '-c', script],
        {
          cwd: stage,
          signal,
          timeout,
          windowsHide: true,
          maxBuffer: 256 * 1024,
          env: {
            SystemRoot: process.env.SystemRoot,
            TEMP: stage,
            TMP: stage,
            HOME: stage,
            USERPROFILE: stage,
          },
        }
      )
      return JSON.parse(stdout)
    } catch (error) {
      signal.throwIfAborted()
      const missing = ['ENOENT', 'EACCES', 'EPERM'].includes(String(errorInfo(error).code))
      throw Object.assign(Error(missing ? 'Host interpreter unavailable' : 'Python acceptance failed'), {
        code: missing
          ? 'PYTHON_UNAVAILABLE'
          : errorInfo(error).killed
            ? 'ETIMEDOUT'
            : 'PYTHON_EXECUTION_FAILED',
      })
    }
  }

  async function build() {
    const { file, error, outputs } = await execute(compileScript)
    if (error && files.includes(file))
      return { status: 'failed', exitCode: 1, failure: { summary: error, paths: [file] } }
    if (
      !files.length ||
      !Array.isArray(outputs) ||
      outputs.length !== files.length ||
      !files.every(
        (f: string, i: number) => outputs[i]?.name === f && outputs[i].sha256 === sha256(state.documents[f])
      )
    )
      throw Object.assign(Error('Incomplete compilation'), { code: 'INCOMPLETE_ACCEPTANCE' })
    return { compiler: 'Python compile', status: 'passed', exitCode: 0, outputs }
  }

  async function test() {
    const { rows } = await execute(testScript)
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length !== suite.cases.length ||
      rows.some((r, i) => r?.id !== suite.cases[i].id || (r.error !== null && typeof r.error !== 'string'))
    )
      throw Object.assign(Error('Incomplete results'), { code: 'INCOMPLETE_ACCEPTANCE' })
    const cases = rows.map((r) => ({ id: r.id, status: r.error === null ? 'passed' : 'failed' }))
    const bad = suite.cases.filter((_: unknown, i: number) => rows[i].error !== null)
    const detail = rows
      .flatMap((r, i) => (r.error === null ? [] : [`${suite.cases[i].file} ${r.id} ${r.error}`]))
      .join('\n')
      .slice(0, 1500)
    return {
      result: {
        testHash: suite.hash,
        tests: cases.length,
        cases,
        status: bad.length ? 'failed' : 'passed',
        exitCode: bad.length ? 1 : 0,
        ...(bad.length && {
          detail,
          failure: { summary: detail, paths: [...new Set(bad.map((c: { file: string }) => c.file))] },
        }),
      },
    }
  }

  async function cleanup() {
    if (stage) await rm(stage, { recursive: true, force: true, maxRetries: 5 })
  }
  return { prepare, build, test, cleanup }
}

export async function pythonCheck(state: Candidate, signal: AbortSignal, pythonExecutable?: string) {
  return runSession(createPythonSession({ state, signal, pythonExecutable }), signal)
}
