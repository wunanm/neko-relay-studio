import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { phoneAssets } from './scripts/phoneAssets.mts'

// These glyphs are shared by lazy panels. Keep the eager icons in the app
// graph so the main entry never pulls in the entire desktop icon set.
const panelIcons = new Set([
  'circle-check',
  'copy',
  'file-code-2',
  'file-up',
  'folder',
  'git-branch',
  'globe',
  'list-checks',
  'monitor',
  'paperclip',
  'plug-zap',
  'rotate-ccw',
  'scan-search',
  'search',
  'server',
  'sliders-horizontal',
  'smartphone',
  'square',
  'terminal',
  'users',
])
const root = realpathSync(fileURLToPath(new URL('.', import.meta.url)))
export default defineConfig({
  // Use one drive for the HTML entry and Rollup output even through a Windows junction.
  root,
  plugins: [react(), phoneAssets()],
  // Keep React's cached runtime stable when only Neko panels change.
  build: {
    rollupOptions: {
      input: { index: path.join(root, 'index.html'), phone: path.join(root, 'phone.html') },
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)) return 'react'
          if (id.includes('/lucide-react/') && panelIcons.has(path.basename(id, '.js'))) return 'panel-icons'
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3456',
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (out, request) => {
            if (request.headers.origin === `http://${request.headers.host}`)
              out.setHeader('origin', `http://${out.getHeader('host')}`)
          })
        },
      },
    },
  },
})
