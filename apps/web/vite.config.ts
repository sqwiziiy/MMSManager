import react from '@vitejs/plugin-react'
import process from 'node:process'
import { defineConfig } from 'vitest/config'

const webPort = Number(process.env['MMSMANAGER_WEB_PORT'] || 5173)
const apiPort = Number(process.env['MMSMANAGER_API_PORT'] || 4174)

export default defineConfig({
  plugins: [react()],
  // Let Rollup coalesce tiny shared UI modules when their consumers overlap.
  // This is a minimum for merging, not an increase to Vite's size warning.
  build: {
    rollupOptions: {
      output: {
        experimentalMinChunkSize: 3600,
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          // Keep the tiny grammars off non-editor routes even when Rollup
          // coalesces small shared UI modules into an earlier chunk.
          const syntax = /\/@codemirror\/legacy-modes\/mode\/(toml|properties)\.js$/.exec(id)?.[1]
          if (syntax) return `syntax-${syntax}`
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: false,
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
