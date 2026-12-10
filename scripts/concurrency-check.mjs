#!/usr/bin/env node
// 循环任务开工前的固定检查：最近 N 分钟（默认 10）内 src/server 是否有改动。
// 退出码 0 表示无改动，1 表示检测到改动，2 表示参数无效。
import { readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const root = join(import.meta.dirname, '..')
const minutes = Number(process.argv[2] ?? 10)
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error('并发检查的分钟数无效：' + process.argv[2])
  process.exit(2)
}
const since = Date.now() - minutes * 60_000
const changed = []

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.isFile() && statSync(path).mtimeMs >= since) {
      changed.push(relative(root, path).split(sep).join('/'))
    }
  }
}

for (const directory of ['src', 'server']) walk(join(root, directory))
changed.sort()
if (changed.length) {
  console.log(`检测到并发修改（最近 ${minutes} 分钟，${changed.length} 个文件）：`)
  for (const file of changed) console.log('  ' + file)
  console.log('本轮跳过。')
  process.exit(1)
}
console.log(`最近 ${minutes} 分钟 src/server 无改动，可以开始本轮。`)
