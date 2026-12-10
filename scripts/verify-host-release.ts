import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const hosts = ['CODEYUN', 'CODEHUB'] as const
const workspace = resolve(import.meta.dirname, '..')
for (const key of ['LINGNET_TEST_LEGACY_ROOT', 'LINGNET_TEST_LEGACY_PYTHON']) {
  if (!process.env[key]) throw new Error('请配置 ' + key)
}
const sources = hosts.map(host => {
  const root = process.env['LINGNET_SMOKE_' + host]
  if (!root) throw new Error('请配置 LINGNET_SMOKE_' + host)
  return { host, frontend: resolve(root, 'frontend') }
})

async function run(label: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  console.log(label)
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: 'inherit' })
  const [code] = await once(child, 'close')
  if (code !== 0) throw new Error(label + '失败')
}

using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-packaged-hosts-'))
const env = { ...process.env }
delete env.LINGNET_PREVIEW_CANONICAL
delete env.LINGNET_PREVIEW_TARGET
await run('LingNet 类型检查', ['node_modules/typescript/bin/tsc', '--noEmit'], workspace, env)
await run('LingNet 构建', ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'error'], workspace, env)
for (const { host, frontend } of sources) {
  for (const mode of ['production', 'lingnet-release']) {
    const dist = join(scratch.path, host + '-' + mode)
    await run(host + ' ' + mode, ['node_modules/vite/bin/vite.js', 'build', '--mode', mode,
      '--outDir', dist, '--logLevel', 'error'], frontend, env)
    env['LINGNET_TEST_' + host + (mode === 'production' ? '_LEGACY_DIST' : '_RELEASE_DIST')] = dist
  }
}
await run('双宿主构建产物回归', ['node_modules/@playwright/test/cli.js', 'test',
  'tests/host-login.spec.ts', '--reporter=dot'], workspace, env)
