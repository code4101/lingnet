import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const env = { ...process.env, LINGNET_STANDALONE: '1' }

function run(label: string, args: string[]) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(label + '失败：\n' + (result.stdout || '') + (result.stderr || ''))
}

// 安装包只带灵网自己的前端；宿主组件由宿主自行构建时注入。
// 构建输出留在内存里：prepack 期间写 stdout 会打断 npm pack --json 的输出。
run('LingNet 导入检查', ['server/main.ts', '--check-imports'])
run('LingNet 类型检查', ['node_modules/typescript/bin/tsc', '--noEmit'])
run('LingNet 独立构建', ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'error'])
console.error('独立安装包前端已构建到 dist/')
