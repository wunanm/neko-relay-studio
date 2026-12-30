import type { JobState } from '../contracts.mjs'
import { required } from '../required.mts'
import { projectAdapter } from './adapterCatalog.mts'
import { runSession } from './adapterLifecycle.mts'
import { discoveryAccess, nativeBuildAccess } from './exploration.mts'
import { buildModules, integrationBuild } from './moduleBuild.mts'
import { testCandidate } from './project.mts'
import { createProjectSession } from './projectTests.mts'
import { createPytestSession } from './pytest.mts'
import { createPythonSession } from './pythonCheck.mts'
import { acceptanceView } from './reviewedChanges.mts'
import { createLiveSession, type LiveBrowser } from './runProject.mts'

function snapshot({
  state,
  signal,
  browser,
  nativeHome,
}: {
  state: JobState
  signal: AbortSignal
  browser?: Parameters<typeof testCandidate>[2]
  nativeHome?: string
}) {
  if (state.planning?.discovery) {
    const access = discoveryAccess(required(nativeHome, 'nativeHome'), state, signal)
    const files = { ...state.project.source, ...state.documents }
    if (state.project.test && !state.project.suite) throw Error('探索模式需要已授权的隔离用例。')
    return {
      build: () => buildModules(files, state.project.files, signal, { access }),
      ...(state.project.suite && {
        test: async () => ({
          result: await (await import('./isolatedJs.mts')).isolatedTests(
            files,
            state.project.suite,
            signal,
            access
          ),
        }),
      }),
    }
  }
  return {
    ...(state.project.engineering && {
      build: () => integrationBuild(state, signal, nativeBuildAccess(nativeHome, state, signal)),
    }),
    ...(state.project.test && { test: () => testCandidate(state, signal, browser) }),
  }
}

type Candidate = {
  project: {
    files: string[]
    source: Record<string, string>
    engineering?: boolean
    live?: object
    projectTests?: object
    python?: boolean
    pytest?: unknown
    test?: string
    suite?: object
    adapter?: object
    nativeBase?: object
    reviewedExtras?: JobState['project']['reviewedExtras']
  }
  documents: Record<string, string>
  planning?: { native?: boolean; discovery?: unknown; engineering?: boolean }
}
interface AcceptanceContext {
  state: Candidate
  signal: AbortSignal
  root?: string
  nativeHome?: string
  browser?: LiveBrowser & import('./browserCases.mts').BrowserRunner
  options?: { protectedPaths?: string[] }
  pythonExecutable?: string
  pythonWheels?: string
  progress?: (outcome: NonNullable<JobState['projectRun']>) => void
}

function sessionFor(context: AcceptanceContext, mode: string) {
  const { state, root, nativeHome, browser } = context
  if (mode === 'functions') {
    const { suite } = state.project
    if (
      !suite ||
      !('cases' in suite) ||
      !Array.isArray(suite.cases) ||
      !('hash' in suite) ||
      typeof suite.hash !== 'string'
    )
      throw Error('Missing Python suite')
    return createPythonSession({
      ...context,
      state: { ...state, project: { ...state.project, suite: { cases: suite.cases, hash: suite.hash } } },
    })
  }
  if (mode === 'snapshot') return snapshot({ ...context, state: state as JobState })
  if (!root) throw Error('Missing project root')
  if (mode === 'live') {
    if (!browser || !state.project.live) throw Error('Missing live browser')
    return createLiveSession({ ...context, root, browser, state: state as JobState })
  }
  if (!nativeHome || !state.project.nativeBase) throw Error('Missing project baseline')
  if (mode === 'pytest' && state.project.pytest)
    return createPytestSession({
      ...context,
      nativeHome,
      root,
      state: state as import('./pytest.mts').PytestState,
    })
  if (state.project.projectTests)
    return createProjectSession({
      ...context,
      root,
      nativeHome,
      state: state as import('./projectTests.mts').ProjectTestState,
    })
  throw Error('Missing project plan')
}

export async function runAcceptance(context: AcceptanceContext) {
  const adapter = projectAdapter(context.state.project)
  const session = sessionFor({ ...context, state: acceptanceView(context.state) }, adapter.mode)
  const reports = await runSession(session, context.signal)
  for (const report of [reports.build, reports.result, reports.projectRun]) {
    if (report) report.adapter = adapter
  }
  return reports
}
