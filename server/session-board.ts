import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { keyOf, type SessionRef } from '../src/domain.ts'
import { ServiceError } from './service-error.ts'

const maximumBytes = 512 * 1024
const missing = () => new ServiceError(404, '画板文件不可用')

function inside(root: string, path: string) {
  const offset = relative(root, path)
  return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset)
}
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}
export function boardRevision(content: string) {
  return digest(content).slice(0, 16)
}
/** 画板按会话 key 分文件，同一个工作目录里的多个会话不会互相覆盖。 */
function relativeFile(target: SessionRef) {
  return join('.lingnet', 'boards', digest(keyOf(target)).slice(0, 16) + '.md')
}

/**
 * 画板是会话自己的 Markdown 工作状态空间。文件放在会话工作目录内，AI 才能在
 * Codex 的 cwd 沙箱里直接读写；元数据（是否把画板 skill 注入运行上下文）放在
 * 工作区数据库，默认没有记录时不产生任何注入。
 */
export class SessionBoards {
  private readonly database: DatabaseSync
  private readonly readOnly: boolean

  constructor(database: DatabaseSync, readOnly = false) {
    this.database = database
    this.readOnly = readOnly
    if (!readOnly) database.exec(`CREATE TABLE IF NOT EXISTS session_boards (
      session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
    )`)
  }

  static available(database: DatabaseSync) {
    return !!database.prepare("SELECT 1 FROM sqlite_master WHERE name='session_boards'").get()
  }

  configured(target: SessionRef) {
    return !!this.database.prepare('SELECT 1 FROM session_boards WHERE session=?').get(keyOf(target))
  }

  enabled(target: SessionRef) {
    return this.database.prepare('SELECT enabled FROM session_boards WHERE session=?').get(keyOf(target))?.enabled === 1
  }

  /** 返回画板的绝对路径；不创建目录，读取时由调用方决定是否写入。 */
  location(target: SessionRef, cwd: string) {
    const file = relativeFile(target)
    return { file, path: join(cwd, file), directory: dirname(join(cwd, file)) }
  }

  private async checkedDirectory(target: SessionRef, cwd: string) {
    const location = this.location(target, cwd)
    try {
      await mkdir(location.directory, { recursive: true, mode: 0o700 })
      const [root, directory] = await Promise.all([realpath(cwd), realpath(location.directory)])
      if (!inside(root, directory)) throw missing()
      return { ...location, directory }
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw missing()
    }
  }

  private async content(target: SessionRef, cwd: string) {
    if (!isAbsolute(cwd)) throw missing()
    const { path, directory } = this.location(target, cwd)
    try {
      // 先确认真实目录还在工作目录内，再读文件；符号链接目录不能把画板引到外面。
      const [root, actual] = await Promise.all([realpath(cwd), realpath(directory)])
      if (!inside(root, actual)) throw missing()
      const info = await lstat(path)
      // AI 或用户都可能写这个目录；拒绝符号链接和特殊文件，避免越界读取。
      if (!info.isFile() || info.isSymbolicLink()) throw new ServiceError(409, '画板文件不是普通文件')
      if (info.size > maximumBytes) throw new ServiceError(413, '画板内容超过 512 KiB')
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => { throw missing() })
      try {
        const opened = await handle.stat()
        if (!opened.isFile() || opened.size > maximumBytes) throw new ServiceError(409, '画板文件状态已变化')
        return await handle.readFile('utf8')
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
  }

  private async write(target: SessionRef, cwd: string, content: string) {
    if (Buffer.byteLength(content, 'utf8') > maximumBytes) throw new ServiceError(413, '画板内容超过 512 KiB')
    const { path, directory } = await this.checkedDirectory(target, cwd)
    const temporary = join(directory, randomUUID() + '.tmp')
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(content, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      // rename 替换的是目录项本身，不会顺着已有的符号链接写到别处。
      await rename(temporary, path)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
  }

  async state(target: SessionRef, cwd: string) {
    const { path, file } = this.location(target, cwd)
    const configured = this.configured(target)
    const text = await this.content(target, cwd)
    return { configured, enabled: configured && this.enabled(target), path, file, content: text, revision: boardRevision(text) }
  }

  async configure(target: SessionRef, cwd: string, enabled: boolean, content?: string) {
    if (this.readOnly) throw new ServiceError(405, '画板在当前工作区为只读')
    if (enabled) {
      const current = content ?? await this.content(target, cwd)
      // 首次启用就落一份空文件，AI 之后直接读写存在的路径。
      if (!this.configured(target) || !(await this.exists(target, cwd))) await this.write(target, cwd, current)
    }
    this.database.prepare(`INSERT INTO session_boards (session,enabled) VALUES (?,?)
      ON CONFLICT(session) DO UPDATE SET enabled=excluded.enabled`).run(keyOf(target), enabled ? 1 : 0)
    return this.state(target, cwd)
  }

  private async exists(target: SessionRef, cwd: string) {
    try {
      const info = await lstat(this.location(target, cwd).path)
      return info.isFile()
    } catch { return false }
  }

  async save(target: SessionRef, cwd: string, content: string, baseRevision: string, force = false) {
    if (this.readOnly) throw new ServiceError(405, '画板在当前工作区为只读')
    if (typeof content !== 'string') throw new ServiceError(422, '画板内容无效')
    if (Buffer.byteLength(content, 'utf8') > maximumBytes) throw new ServiceError(413, '画板内容超过 512 KiB')
    const current = await this.content(target, cwd)
    if (!force && boardRevision(current) !== baseRevision) {
      return { conflict: true as const, content: current, revision: boardRevision(current), ...this.location(target, cwd) }
    }
    await this.write(target, cwd, content)
    return { conflict: false as const, revision: boardRevision(content), ...this.location(target, cwd) }
  }

  /**
   * 只有会话显式启用过画板才生成 skill。运行时据此注入 developerInstructions；
   * 关闭时返回 undefined，现有 harness 的行为完全不变。
   */
  instructions(target: SessionRef, cwd: string | undefined) {
    if (!cwd || !this.configured(target) || !this.enabled(target)) return undefined
    const { path } = this.location(target, cwd)
    return `## 画板（协作工作状态空间）

用户在这个会话右侧打开了一块画板。它是你和用户共同维护的一份 Markdown 文档，用来沉淀架构设计、上下文、方案草图；常用形式是 Mermaid 图。

- 文件路径：\`${path}\`
- 你可以直接用文件工具读取或修改它；文件不存在时可以创建。
- 修改前先读取当前内容，只改与当前任务相关的部分，保留用户和其他轮次写入的内容。
- Mermaid 图放在 \`\`\`mermaid 代码块中。
- 当用户说“画到画板”“记到画板”“更新画板”时，直接更新这个文件，不要只在回复里画。`
  }
}
