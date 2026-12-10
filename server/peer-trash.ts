import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join, parse, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { inside, peerTrashFolder, reservedTrashPath, validAbsolute } from './peer-file-share.ts'
import { ServiceError } from './service-error.ts'

const recordId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const legacyId = /^\d{14}-[a-f0-9]{8}$/
type RecordBody = { id: string; path: string; name: string; dir: boolean; size: number; stored: string; deleted_at: number }
type TrashEntry = { record: RecordBody; root: string; journal: string }

function newLegacyId(date: Date) {
  const time = [date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(part => String(part).padStart(2, '0')).join('')
  return String(date.getFullYear()) + time + '-' + randomUUID().slice(0, 8)
}

function directory(path: string, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new ServiceError(403, '回收站路径必须为本机普通目录')
  return !!info
}

async function sizeOf(path: string): Promise<number> {
  const info = await lstat(path)
  if (!info.isDirectory()) return info.size
  let bytes = 0
  for (const entry of await readdir(path)) {
    if (entry.toLowerCase() === '.git') throw new ServiceError(403, '不能移动 Git 仓库或包含 Git 仓库的目录')
    bytes += await sizeOf(join(path, entry))
  }
  return bytes
}

/** Recover using a journal created before the same-filesystem rename. A record is visible while its payload exists. */
export class PeerTrash {
  private readonly roots: string[]
  private readonly protectedPaths: string[]
  private readonly legacyDirectory?: string

  constructor(paths: unknown, protectedPaths: string[], legacyDirectory?: string) {
    if (!Array.isArray(paths) || !paths.length) throw new Error('节点回收站需要明确的可操作目录')
    this.roots = [...new Set(paths.map(path => {
      if (typeof path !== 'string' || !validAbsolute(path)) throw new Error('节点回收站开放目录须为绝对路径')
      const actual = realpathSync(path)
      if (actual === parse(actual).root || reservedTrashPath(actual) || !directory(actual)) throw new Error('无效的回收站开放目录')
      return actual
    }))].sort((a, b) => b.length - a.length)
    if (legacyDirectory) {
      if (!validAbsolute(legacyDirectory)) throw new Error('旧回收站须为绝对路径')
      const path = resolve(legacyDirectory)
      const parent = realpathSync(dirname(path))
      if (path === parse(path).root || relative(dirname(path), parent)) throw new Error('旧回收站需位于本机普通目录')
      directory(path)
      this.legacyDirectory = path
    }
    this.protectedPaths = [...protectedPaths, ...(this.legacyDirectory ? [dirname(this.legacyDirectory)] : [])]
      .filter(Boolean).map(path => existsSync(path) ? realpathSync(path) : resolve(path))
  }

  private target(path: string) {
    const expanded = /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path
    const segments = process.platform === 'win32' ? /[/\\]/ : '/'
    const parts = expanded.split(segments)
    if (!validAbsolute(expanded) || parts.includes('..') ||
      (process.platform === 'win32' && parts.some(part => /[. ]$/.test(part)))) {
      throw new ServiceError(400, '请给出规范的绝对路径')
    }
    const target = resolve(expanded)
    const root = this.roots.find(root => target !== root && inside(root, target))
    if (!root || inside(target, homedir()) || this.roots.some(root => inside(target, root)) || reservedTrashPath(target) ||
      target.split(segments).some(part => part.toLowerCase() === '.git') ||
      this.protectedPaths.some(protectedPath => inside(target, protectedPath) || inside(protectedPath, target))) {
      throw new ServiceError(403, '路径不在获准移入回收站的范围内')
    }
    return { target, root }
  }

  private existingParent(path: string, root: string) {
    const parent = dirname(path)
    let existing = parent
    while (existing !== root && !lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing)
    if (!inside(root, existing) || !directory(existing) || relative(existing, realpathSync(existing))) {
      throw new ServiceError(403, '原路径的上级目录已变化')
    }
    return existing
  }

  private parent(path: string, root: string, create = false) {
    const parent = dirname(path)
    const existing = this.existingParent(path, root)
    if (parent !== existing && create) mkdirSync(parent, { recursive: true, mode: 0o700 })
    if (!directory(parent) || relative(parent, realpathSync(parent))) throw new ServiceError(404, '原路径的上级目录不存在')
  }

  /** Legacy stores the journal centrally and keeps the payload on its original filesystem. */
  private legacyPayloadRoot(path: string, root: string) {
    const records = this.legacyDirectory!
    let mount = this.existingParent(path, root)
    const dev = lstatSync(mount, { bigint: true }).dev
    const central = lstatSync(records, { throwIfNoEntry: false, bigint: true }) ?? lstatSync(dirname(records), { bigint: true })
    if (central.dev === dev) return records
    while (dirname(mount) !== mount && lstatSync(dirname(mount), { bigint: true }).dev === dev) mount = dirname(mount)
    return join(mount, peerTrashFolder)
  }

  async move(path: string) {
    const { target, root } = this.target(path)
    this.parent(target, root)
    const before = lstatSync(target, { throwIfNoEntry: false, bigint: true })
    if (!before) throw new ServiceError(404, '文件不存在')
    if (!before.isFile() && !before.isDirectory() && !before.isSymbolicLink()) throw new ServiceError(400, '需要文件、目录或符号链接')
    const size = await sizeOf(target)
    this.parent(target, root)
    const after = lstatSync(target, { throwIfNoEntry: false, bigint: true })
    if (!after || before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) {
      throw new ServiceError(409, '文件在移入回收站前已变化')
    }
    const legacy = this.legacyDirectory
    if (legacy) this.legacyRecords(true)
    const trash = legacy ? this.legacyPayloadRoot(target, root) : join(root, peerTrashFolder)
    directory(trash, true)
    const id = legacy ? newLegacyId(new Date()) : randomUUID()
    const entry = join(trash, id)
    mkdirSync(entry, { mode: 0o700 })
    const name = basename(target)
    const stored = join(entry, legacy ? name : 'payload')
    const record = { id, path: target, name, dir: after.isDirectory(), size, stored, deleted_at: Date.now() / 1000 }
    const journal = legacy ? join(legacy, id + '.json') : join(entry, 'record.json')
    let ownedJournal = false
    try {
      writeFileSync(journal, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
      ownedJournal = true
      renameSync(target, stored)
    } catch (error) {
      try {
        if (ownedJournal) unlinkSync(journal)
        rmdirSync(entry)
      } catch { /* An unfinished record is ignored on restart. */ }
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') throw new ServiceError(409, '原路径和回收站需要位于同一文件系统')
      throw error
    }
    return record
  }

  private readJournal(journal: string, id: string) {
    const meta = lstatSync(journal, { throwIfNoEntry: false })
    if (!meta) return
    if (!meta.isFile() || meta.size > 32_000) throw new ServiceError(422, '回收站记录须为普通 JSON 文件')
    let record: RecordBody
    try { record = JSON.parse(readFileSync(journal, 'utf8')) }
    catch { throw new ServiceError(422, '回收站记录无效') }
    if (record?.id !== id || typeof record.path !== 'string' || !validAbsolute(record.path) ||
      typeof record.stored !== 'string' || !validAbsolute(record.stored) ||
      typeof record.dir !== 'boolean' || record.name !== basename(record.path) ||
      !Number.isSafeInteger(record.size) || record.size < 0 || !Number.isFinite(record.deleted_at) || record.deleted_at < 0) {
      throw new ServiceError(422, '回收站记录无效')
    }
    return record
  }

  private record(root: string, id: string): TrashEntry | undefined {
    const trash = join(root, peerTrashFolder)
    const entry = join(trash, id)
    if (!directory(trash) || !directory(entry) || relative(entry, realpathSync(entry))) return
    const journal = join(entry, 'record.json')
    const stored = join(entry, 'payload')
    const payload = lstatSync(stored, { throwIfNoEntry: false })
    if (!payload) return
    try {
      const record = this.readJournal(journal, id)
      if (!record || this.target(record.path).root !== root || record.stored !== stored ||
        record.dir !== payload.isDirectory()) return
      return { record, root, journal }
    } catch { return }
  }

  private legacyRecords(create = false) {
    const records = this.legacyDirectory
    if (!records) return
    const parent = dirname(records)
    if (!directory(parent) || relative(parent, realpathSync(parent))) {
      throw new ServiceError(403, '旧回收站上级目录已变化')
    }
    if (directory(records, create)) return records
  }

  private legacyRecord(id: string): TrashEntry | undefined {
    const records = this.legacyRecords()
    if (!records) return
    const journal = join(records, id + '.json')
    const record = this.readJournal(journal, id)
    if (!record) return
    const { target, root } = this.target(record.path)
    const trash = this.legacyPayloadRoot(target, root)
    const entry = join(trash, id)
    const stored = join(entry, basename(target))
    if (relative(stored, record.stored)) throw new ServiceError(409, '旧回收站副本路径与记录不符')
    if (!directory(trash) || !directory(entry)) throw new ServiceError(404, '旧回收站副本不存在')
    if (relative(entry, realpathSync(entry))) throw new ServiceError(403, '旧回收站副本目录已变化')
    const payload = lstatSync(stored, { throwIfNoEntry: false })
    if (!payload || record.dir !== payload.isDirectory() ||
      (!payload.isDirectory() && !payload.isFile() && !payload.isSymbolicLink())) {
      throw new ServiceError(409, '旧回收站副本已缺失或类型发生变化')
    }
    return { record: { ...record, path: target, stored }, root, journal }
  }

  private legacyEntries() {
    const records = this.legacyRecords()
    const entries: TrashEntry[] = []
    const unresolved: { id: string; reason: string }[] = []
    if (records) {
      for (const name of readdirSync(records)) {
        const id = name.slice(0, -5)
        if (!name.endsWith('.json')) continue
        if (!legacyId.test(id)) {
          unresolved.push({ id, reason: '旧回收站记录编号无效' })
          continue
        }
        try {
          const entry = this.legacyRecord(id)
          if (entry) entries.push(entry)
          else unresolved.push({ id, reason: '旧回收站记录已变化' })
        } catch (error) {
          if (!(error instanceof ServiceError)) throw error
          unresolved.push({ id, reason: error.message })
        }
      }
    }
    return { entries, unresolved }
  }

  auditLegacy() {
    const { entries, unresolved } = this.legacyEntries()
    return { available: entries.length, unresolved }
  }

  list() {
    const items: RecordBody[] = []
    for (const root of this.roots) {
      const trash = join(root, peerTrashFolder)
      if (!directory(trash)) continue
      for (const entry of readdirSync(trash, { withFileTypes: true })) {
        if (!entry.isDirectory() || !recordId.test(entry.name)) continue
        const record = this.record(root, entry.name)
        if (record) items.push(record.record)
      }
    }
    items.push(...this.legacyEntries().entries.map(item => item.record))
    return items.sort((a, b) => b.deleted_at - a.deleted_at || b.id.localeCompare(a.id))
  }

  restore(id: string) {
    if (legacyId.test(id)) {
      const entry = this.legacyRecord(id)
      if (entry) return this.restoreEntry(entry)
    } else if (recordId.test(id)) {
      for (const root of this.roots) {
        const entry = this.record(root, id)
        if (entry) return this.restoreEntry(entry)
      }
    } else throw new ServiceError(400, '删除记录无效')
    throw new ServiceError(404, '没有这条删除记录')
  }

  private restoreEntry({ record, root, journal }: TrashEntry) {
    this.parent(record.path, root, true)
    const payload = lstatSync(record.stored, { bigint: true })
    const existing = lstatSync(record.path, { throwIfNoEntry: false, bigint: true })
    if (existing && (!payload.isFile() || !existing.isFile() || existing.dev !== payload.dev || existing.ino !== payload.ino)) {
      throw new ServiceError(409, '原位置已有同名项')
    }
    if (payload.isFile()) {
      // A hard link reserves the original name without replacing an unrelated file.
      if (!existing) {
        try { linkSync(record.stored, record.path) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ServiceError(409, '原位置已有同名项')
          throw error
        }
      }
      unlinkSync(record.stored)
    } else renameSync(record.stored, record.path)
    try {
      unlinkSync(journal)
      rmdirSync(dirname(record.stored))
    } catch {
      // A journal without a payload is ineligible for restore.
    }
    return { ...record, restored_at: Date.now() / 1000 }
  }
}
