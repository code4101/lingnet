import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath, searchForWorkspaceRoot } from 'vite'
import react from '@vitejs/plugin-react'

const project = fileURLToPath(new URL('.', import.meta.url))
// 独立安装包不携带宿主私有组件：打包构建时关闭 CodeYun 可选前端入口。
const standalone = process.env.LINGNET_STANDALONE === '1'
const codeYun = resolve(project, '../codeyun/frontend')
const plateEditor = resolve(codeYun, 'src/components/rich-text/PlateEditor.tsx')
const sharedPlate = !standalone && existsSync(plateEditor)
const markdownRenderer = resolve(codeYun, 'src/components/rich-text/LingnetMarkdownContent.tsx')
const sharedMarkdown = !standalone && existsSync(markdownRenderer)
const dockedResource = resolve(codeYun, 'src/plugins/modules/lingnet/LingnetDockResource.tsx')
const sharedResources = !standalone && existsSync(dockedResource)
const localPriceDisplay = resolve(project, 'src/shared/tokenUsage.ts')
const localQuestionSize = resolve(project, 'src/shared/questionSize.ts')
const localNumberFormat = resolve(project, 'src/shared/numberFormat.ts')
const localTurnStyle = resolve(project, 'src/shared/turnStyle.ts')
const hostedSources = {
  'virtual:codeyun-plate-editor': sharedPlate
    ? `export { PlateEditor } from ${JSON.stringify(normalizePath(plateEditor))}` : 'export const PlateEditor = null',
  'virtual:codeyun-lingnet-markdown': sharedMarkdown
    ? `export { default } from ${JSON.stringify(normalizePath(markdownRenderer))}` : 'export default null',
  'virtual:codeyun-lingnet-dock-resource': sharedResources
    ? `export default () => import(${JSON.stringify(normalizePath(dockedResource))})` : 'export default null',
  'virtual:lingnet-message-pricing':
    `export { priceDetails } from ${JSON.stringify(normalizePath(localPriceDisplay))};
     export { cnyAmount, currencyQuote, ensureCurrency, subscribeCurrency } from ${JSON.stringify(normalizePath(resolve(project, 'src/shared/currency.ts')))}`,
  'virtual:lingnet-question-size':
    `export { questionSize } from ${JSON.stringify(normalizePath(localQuestionSize))};
     export { formatChineseCompactNumber } from ${JSON.stringify(normalizePath(localNumberFormat))}`,
  'virtual:lingnet-turn-style':
    `import * as controls from ${JSON.stringify(normalizePath(localTurnStyle))}; export default controls;`,
}

export default defineConfig({
  base: './',
  plugins: [react(), {
    name: 'lingnet-shared-sources',
    resolveId(id) { if (Object.hasOwn(hostedSources, id)) return '\0' + id },
    load(id) {
      const name = id.slice(1)
      if (id.startsWith('\0') && Object.hasOwn(hostedSources, name)) return hostedSources[name as keyof typeof hostedSources]
    },
  }, {
    name: 'lingnet-katex-woff2',
    enforce: 'pre',
    transform(css, id) {
      if (normalizePath(id).endsWith('/katex/dist/katex.min.css')) {
        return css.replace(/,\s*url\([^)]*\.(?:woff|ttf)["']?\)\s*format\([^)]*\)/g, '')
      }
    },
  }],
  resolve: {
    alias: {
      ...(sharedPlate || sharedMarkdown || sharedResources ? { '@': resolve(codeYun, 'src') } : {}),
    },
    dedupe: ['react', 'react-dom'],
  },
  // The browser bundle serves JS and CSS on the sealed route. Keep the shared
  // math fonts in its lazy stylesheet without duplicating the other formats.
  build: {
    assetsInlineLimit: file => normalizePath(file).includes('/katex/dist/fonts/') && file.endsWith('.woff2') ? true : undefined,
    rollupOptions: {
      input: { index: resolve(project, 'index.html'), 'host-preview': resolve(project, 'host-preview.js') },
      preserveEntrySignatures: 'exports-only',
      output: {
        entryFileNames: chunk => chunk.name === 'host-preview' ? 'host-preview.js' : 'assets/[name]-[hash].js',
        chunkFileNames: chunk => `assets/${chunk.name.replace(/[^\w-]/g, '-')}-[hash].js`,
      },
    },
  },
  server: {
    ...(sharedPlate || sharedMarkdown || sharedResources ? { fs: { allow: [searchForWorkspaceRoot(project), codeYun] } } : {}),
    proxy: { '/api': `http://127.0.0.1:${process.env.LINGNET_API_PORT ?? 8793}` },
  },
})
