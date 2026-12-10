import { spawn } from 'node:child_process'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { ServiceError } from './service-error.ts'

type ExportCommand = 'export-session-delivery' | 'export-terminal-outbox' | 'export-session-cards' |
  'audit-session-private-scope' | 'transfer-migration-goals'

export function readLegacySnapshotCopyId(value: unknown, label: string) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new ServiceError(409, label + '的迁移副本标识无效')
  return value
}

export function legacySnapshotCommand(python: string, dataDir: string, command: ExportCommand, label: string) {
  if (!isAbsolute(python) || !isAbsolute(dataDir)) throw new Error(label + '需要 Python 可执行文件与数据目录的绝对路径')
  return async function run<Result>(targets: readonly unknown[] | Record<string, unknown> | null,
    read: (stream: ReadableStream<Uint8Array>) => Promise<Result>) {
    const directory = targets && await mkdtemp(join(tmpdir(), 'lingnet-export-selection-'))
    const selection = directory && join(directory, 'selection.json')
    try {
      if (selection) await writeFile(selection, JSON.stringify(targets), { flag: 'wx', mode: 0o600 })
      const env = { ...process.env }
      for (const key of Object.keys(env)) {
        if (key.startsWith('LINGNET_LEGACY_') && key.includes('TOKEN')) delete env[key]
      }
      delete env.LINGNET_TARGET_ADMIN_TOKEN
      const child = spawn(python, ['-I', '-m', 'lingnet', '--data-dir', dataDir, command, ...(selection ? [selection] : [])], {
        env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 120_000,
      })
      let failed = false
      child.once('error', () => { failed = true })
      const closed = new Promise<number | null>(resolve => child.once('close', resolve))
      try {
        const stream = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
        const snapshot = await read(stream).catch(error => {
          if (failed) throw new Error('无法启动' + label + '命令')
          if (child.exitCode !== null && child.exitCode !== 0) throw new Error(label + '命令执行失败')
          throw error
        })
        if (await closed !== 0 || failed) throw new Error(label + '命令执行失败')
        return snapshot
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await closed
      }
    } finally {
      if (selection && directory) {
        try {
          await unlink(selection)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        } finally {
          await rmdir(directory)
        }
      }
    }
  }
}
