import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { phoneAssets } from './scripts/phoneAssets.mjs'

export default defineConfig({
  // Use one drive for the HTML entry and Rollup output even through a Windows junction.
  root: realpathSync(fileURLToPath(new URL('.', import.meta.url))),
  plugins: [react(), phoneAssets()],
  // Keep React's cached runtime stable when only Neko panels change.
  build: {
    rollupOptions: {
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
