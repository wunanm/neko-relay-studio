import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { build } from 'vite'
import config from '../vite.config.ts'

test('only the inbox static graph gets early module and style hints on the main page', async () => {
  const root = path.resolve(import.meta.dirname, '..')
  const result = await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    plugins: [
      ...(config.plugins ?? []).filter((p) => p && 'name' in p && p.name === 'neko-inbox-preload'),
      {
        name: 'tiny-inbox',
        load(id) {
          if (id.endsWith('/src/main.tsx'))
            return `import './styles.css'; import './shared/store'; window.openInbox = () => import('./channels/AppShell')`
          if (id.endsWith('/channels/AppShell.tsx'))
            return `import './shell.css'; import '../shared/store'; export {user} from './api'; export const open = () => import('./Conversation')`
          if (id.endsWith('/shared/store.ts')) return 'window.shared = true'
          if (id.endsWith('/channels/api.ts')) return 'export const user = 1'
          if (id.endsWith('/channels/Conversation.tsx')) return 'export default 2'
          if (id.endsWith('/phone/entry.tsx')) return 'window.phone = true'
          if (id.endsWith('/shell.css')) return '.rail { color: blue }'
          if (id.endsWith('/styles.css')) return '.app { color: red }'
        },
      },
    ],
    build: {
      write: false,
      rollupOptions: {
        input: { index: path.join(root, 'index.html'), phone: path.join(root, 'phone.html') },
        output: {
          manualChunks(id) {
            if (id.endsWith('/channels/api.ts')) return 'api'
            if (id.endsWith('/shared/store.ts')) return 'store'
          },
        },
      },
    },
  })
  assert.ok(!Array.isArray(result) && 'output' in result)
  const page = (name: string) => {
    const html = result.output.find((file) => file.fileName === name)
    assert.ok(html?.type === 'asset' && typeof html.source === 'string')
    return html.source
  }
  const html = page('index.html')
  assert.match(html, /rel="modulepreload" crossorigin href="\/assets\/AppShell-/)
  assert.match(html, /rel="modulepreload" crossorigin href="\/assets\/api-/)
  assert.match(html, /rel="preload" as="style" crossorigin href="\/assets\/[^"]+\.css"/)
  assert.equal(html.match(/rel="stylesheet"/g)?.length, 1)
  assert.equal(html.match(/store-/g)?.length, 1)
  assert.ok(html.indexOf('<script type=') < html.indexOf('/assets/AppShell-'))
  assert.ok(html.indexOf('rel="stylesheet"') < html.indexOf('/assets/AppShell-'))
  assert.doesNotMatch(html, /Conversation-/)
  assert.doesNotMatch(page('phone.html'), /AppShell-|api-|as="style"/)
})
