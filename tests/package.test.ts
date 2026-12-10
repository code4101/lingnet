import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { npmCli } from '../scripts/npm-cli.ts'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  bin: Record<string, string>; files: string[]; scripts: Record<string, string>
}

test('安装包只暴露一个启动命令，并随包携带运行所需文件', () => {
  assert.equal(pkg.bin.lingnet, 'bin/lingnet.js')
  assert.ok(pkg.scripts.prepack, '打包前需要重新构建独立前端')
  assert.ok(pkg.files.includes('bin'))
  assert.ok(pkg.files.includes('dist'))
  assert.ok(pkg.files.includes('server'))
  assert.ok(pkg.files.includes('src'))
  const launcher = readFileSync(join(root, 'bin/lingnet.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(launcher.startsWith('#!/usr/bin/env node\n'))
  assert.ok(launcher.includes("import '../server/main.ts'"))
})

test('打包清单不含测试与宿主私有源码', () => {
  const cli = npmCli()
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts']
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', windowsHide: true })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd: root, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32',
    })
  assert.equal(result.status, 0, result.stderr)
  const files = (JSON.parse(result.stdout) as { files: { path: string }[] }[])[0]!.files.map(file => file.path)
  assert.ok(files.includes('bin/lingnet.js'))
  assert.ok(files.includes('server/main.ts'))
  assert.ok(files.includes('src/main.tsx'))
  assert.ok(!files.some(path => path.startsWith('tests/')))
  assert.ok(!files.some(path => path.startsWith('test-results/')))
  assert.ok(!files.some(path => path.startsWith('node_modules/')))
  assert.ok(!files.some(path => path.includes('codeyun/')))
})
