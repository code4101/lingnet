import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 从 npm 脚本运行时直接用 npm 的 JS 入口；否则按当前 Node 安装位置查找。
export function npmCli(): string | undefined {
  const nodeDir = dirname(process.execPath)
  return [
    process.env.npm_execpath,
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find(path => path && existsSync(path))
}
