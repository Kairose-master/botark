import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import { rendererAlias, rendererPlugins } from './vite.shared.mts'

/**
 * Official BotArk interactive marketing & showcase website (`site/`),
 * served primarily at `https://botark.space/`.
 * Uses relative `base: './'` so assets work cleanly on both the custom domain
 * (`https://botark.space/`) and GitHub Pages (`https://qybaihe.github.io/botark/`).
 */
export default defineConfig({
  root: resolve('site'),
  base: './',
  publicDir: resolve('site/public'),
  resolve: { alias: rendererAlias },
  plugins: rendererPlugins(),
  server: { port: 5178, strictPort: false },
  build: {
    outDir: resolve('dist/site'),
    emptyOutDir: true
  }
})
