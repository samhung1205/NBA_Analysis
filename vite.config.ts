import build from '@hono/vite-build/cloudflare-pages'
import devServer from '@hono/vite-dev-server'
import adapter from '@hono/vite-dev-server/cloudflare'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // 每次建置先清空 dist/，避免 deploy 時把已刪除或來源不明的舊檔一起上傳
    build({ emptyOutDir: true }),
    devServer({
      adapter,
      entry: 'src/index.tsx'
    })
  ]
})
