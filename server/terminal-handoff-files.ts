import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Keep the handoff readable by the same local Claude process, including after a daemon restart. */
export class TerminalHandoffFiles {
  private readonly root: string
  constructor(workspace: string) {
    this.root = join(workspace, 'terminal-handoffs')
  }

  async prepare(document: string) {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (!(await lstat(this.root)).isDirectory()) throw new Error('终端交接目录无效')
    const directory = await realpath(this.root)
    if (/[\x00-\x1f\x7f-\x9f]/.test(directory)) throw new Error('终端交接目录包含不支持的字符')
    const digest = createHash('sha256').update(document).digest('hex')
    const path = join(directory, digest + '.md')
    if (!await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) {
      const staging = join(directory, randomUUID() + '.tmp')
      try {
        await writeFile(staging, document, { flag: 'wx', mode: 0o600 })
        await link(staging, path).catch(error => { if (error.code !== 'EEXIST') throw error })
      } finally { await unlink(staging).catch(() => {}) }
    }
    if (!(await lstat(path)).isFile() || createHash('sha256').update(await readFile(path)).digest('hex') !== digest) {
      throw new Error('终端交接文件校验失败')
    }
    return path
  }
}
