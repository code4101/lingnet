import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { npmCli } from './npm-cli.ts'

const root = resolve(import.meta.dirname, '..')
const cli = npmCli()
// Git Bash 自带的 tar 会把 C: 当成远端主机，Windows 固定用系统 bsdtar。
const tar = process.platform === 'win32'
  ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar'

function run(label: string, command: string, args: string[], cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(label + '失败：' + (result.stderr || result.stdout))
  return result.stdout
}

function npm(args: string[], cwd = root) {
  return cli
    ? run('npm ' + args[0], process.execPath, [cli, ...args], cwd)
    : run('npm ' + args[0], process.platform === 'win32' ? 'npm.cmd' : 'npm', args, cwd)
}

function freePort() {
  return new Promise<number>((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (!address || typeof address === 'string') { probe.close(); reject(new Error('无法分配端口')); return }
      const { port } = address
      probe.close(() => resolvePort(port))
    })
  })
}

async function waitForHealth(origin: string, child: ReturnType<typeof spawn>, output: () => string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('安装包服务提前退出：\n' + output())
    try {
      const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) })
      if (response.ok) return
    } catch { /* 启动中 */ }
    await pause(200)
  }
  throw new Error('安装包服务未在 30 秒内就绪：\n' + output())
}

using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-package-'))
const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', scratch.path])) as { filename: string }[]
const tarball = join(scratch.path, packed[0]!.filename)
const entries = run('读取安装包文件列表', tar, ['-tzf', tarball]).split(/\r?\n/).filter(Boolean)
for (const required of ['package/dist/index.html', 'package/server/main.ts', 'package/src/main.tsx']) {
  if (!entries.includes(required)) throw new Error('安装包缺少 ' + required)
}
for (const forbidden of ['package/tests/', 'package/test-results/', 'package/node_modules/']) {
  if (entries.some(entry => entry.startsWith(forbidden))) throw new Error('安装包包含不该发布的 ' + forbidden)
}

const installed = join(scratch.path, 'installed')
mkdirSync(installed, { recursive: true })
run('解包', tar, ['-xzf', tarball, '-C', installed])
// 复用当前依赖树验证启动，不在这里重新下载一遍运行器依赖。
symlinkSync(join(root, 'node_modules'), join(installed, 'package', 'node_modules'),
  process.platform === 'win32' ? 'junction' : 'dir')

const port = await freePort()
const child = spawn(process.execPath, [join(installed, 'package', 'bin', 'lingnet.js')], {
  cwd: join(installed, 'package'),
  env: { ...process.env, LINGNET_IN_MEMORY: '1', LINGNET_PORT: String(port), LINGNET_RECOVERY: '0',
    LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: join(scratch.path, 'work'),
    LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '' },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let output = ''
child.stdout?.on('data', chunk => { output += chunk })
child.stderr?.on('data', chunk => { output += chunk })
try {
  const origin = 'http://127.0.0.1:' + port
  await waitForHealth(origin, child, () => output)
  const page = await fetch(origin + '/', { signal: AbortSignal.timeout(5000) })
  if (!page.ok || !(await page.text()).includes('id="root"')) throw new Error('安装包首页无法打开')
  console.log('安装包冒烟通过：' + packed[0]!.filename + '，' + entries.length + ' 个文件，服务已在 ' + port + ' 端口启动')
} finally {
  child.kill()
  await Promise.race([new Promise(done => child.once('close', done)), pause(3000)])
}
