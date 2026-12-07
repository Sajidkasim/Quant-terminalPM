import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const backend = loadEnv(mode, '.', 'QT_').QT_API_ORIGIN || 'http://127.0.0.1:8010'
  const proxy = { '/api': backend }
  return { server: { strictPort: true, proxy }, preview: { proxy } }
})
