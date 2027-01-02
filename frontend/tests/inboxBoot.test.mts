import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Run the actual entry and App with a controlled preference read. React's
// synchronous renderer exposes a Suspense fallback on the very first render.
const { outputFiles } = await build({
  absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
  entryPoints: ['src/main.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  packages: 'external',
  supported: { 'dynamic-import': false },
  define: { 'import.meta.env.VITE_API_BASE': 'undefined' },
  plugins: [
    {
      name: 'isolate-inbox-startup',
      setup(builder) {
        builder.onResolve({ filter: /^\.\// }, ({ path, importer }) =>
          !importer || ['./App', './services/appearance', './shared/overscroll'].includes(path)
            ? undefined
            : { path: path === './uiPreferences' ? './services/uiPreferences' : path, external: true }
        )
      },
    },
  ],
})
const entry = new Script(outputFiles[0].text)
const require = createRequire(import.meta.url)

async function launch(desktop: boolean, failFirst = false) {
  let release = () => {}
  const prefs = new Promise<void>((resolve) => {
    release = resolve
  })
  const state = { imports: 0, reads: 0, frames: [] as string[] }
  const dataset: Record<string, string> = {}
  const modules: Record<string, unknown> = {
    'react-dom/client': {
      createRoot: () => ({
        render: (app: ReactNode) => {
          assert.equal(dataset.accent, 'amber', 'apply preferences before the first commit')
          state.frames.push(renderToStaticMarkup(app))
        },
      }),
    },
    './services/api': { relayApi: { checkHealth: async () => ({ ok: true }) } },
    './services/localHistory': { connectHistory: () => {} },
    './services/uiPreferences': {
      uiPreferences: {
        getItem: (key: string) => (key === 'neko:appearance' ? '{"accent":"amber"}' : null),
        preload() {
          state.reads++
          return prefs
        },
      },
    },
    './viewValues': { ensureValue: () => ({}) },
    './workbench/useWorkspace': { useWorkspace: () => ({ textTasks: [], bin: {} }) },
    './components/ErrorBoundary': { ErrorBoundary: ({ children }: { children: ReactNode }) => children },
    './channels/RecycleBin': { RecycleDialog: () => null },
    './workbench/WorkspaceServices': { WorkspaceServices: () => null },
  }
  entry.runInNewContext({
    document: { getElementById: () => ({}), documentElement: { dataset, style: { setProperty() {} } } },
    window: { desktopAPI: desktop ? { isDesktop: true } : undefined },
    require(name: string) {
      if (name === 'react' || name === 'react/jsx-runtime') return require(name)
      if (name === './channels/AppShell') {
        state.imports++
        if (failFirst && state.imports === 1) throw Error('module load failed')
        return () => 'inbox ready'
      }
      if (name.endsWith('.css') || name === 'lucide-react') return {}
      assert.ok(Object.hasOwn(modules, name), name)
      return modules[name]
    },
  })
  await setImmediate()
  assert.equal(state.reads, 1)
  assert.equal(state.imports, desktop ? 1 : 0)
  assert.equal(state.frames.length, 0, 'never mount before preferences')
  release()
  await setImmediate()
  assert.equal(state.frames.length, 1)
  return state
}

test('a preloaded desktop inbox renders on the first commit without a second lazy import', async () => {
  const { frames, imports } = await launch(true)
  assert.match(frames[0], /inbox ready/)
  assert.equal(imports, 1)
})

test('browser and rejected desktop preload retain the lazy inbox fallback', async () => {
  for (const desktop of [false, true]) {
    const { frames, imports } = await launch(desktop, desktop)
    assert.match(frames[0], /正在打开消息/)
    assert.equal(imports, desktop ? 2 : 1)
  }
})
