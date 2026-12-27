import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { phoneAssets } from './scripts/phoneAssets.mts'

const root = realpathSync(fileURLToPath(new URL('.', import.meta.url)))
export default defineConfig({
  // Use one drive for the HTML entry and Rollup output even through a Windows junction.
  root,
  plugins: [react(), phoneAssets()],
  // Keep React's cached runtime stable when only Neko panels change.
  build: {
    rollupOptions: {
      input: { index: path.join(root, 'index.html'), phone: path.join(root, 'phone.html') },
      output: { manualChunks: { react: ['react', 'react-dom/client'] } },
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
