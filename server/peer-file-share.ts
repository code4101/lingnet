import { createHash, randomUUID } from 'node:crypto'
import { constants, realpathSync, statSync } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { buildPeerArchive, type PeerArchive } from './peer-archive.ts'
import { transferChunkBytes } from './peer-file.ts'
import { ServiceError } from './repository.ts'

const archiveAge = 24 * 3600_000
const archivePrefix = 'lingnet-archive:'

export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

export function validAbsolute(path: string) {
  return isAbsolute(path) && !path.includes('\0') && (process.platform !== 'win32' ||
    (!/^[/\\]{2}[.?][/\\]/.test(path) && !path.replace(/^[A-Z]:/i, '').includes(':')))
}

export const peerTrashFolder = '.lingnet-trash'
export const reservedTrashPath = (path: string) => path.split(process.platform === 'win32' ? /[/\\]/ : '/')
  .some(part => (process.platform === 'win32' ? part.toLowerCase() : part) === peerTrashFolder)

export function resolvePeerShareRoots(paths: readonly string[], privatePaths: readonly string[]) {
  return [...new Set(paths.map(path => {
    try {
      if (!validAbsolute(path)) throw new Error('absolute path required')
      const actual = realpathSync(path)
      if (!statSync(actual).isDirectory() || reservedTrashPath(actual) || privatePaths.some(folder => inside(folder, actual))) {
        throw new Error('share root is reserved or not a directory')
      }
      return actual
    } catch { throw new ServiceError(422, '共享目录须为可访问的本机绝对目录') }
  }))]
}

function shareError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new ServiceError(404, '共享路径不存在')
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') throw new ServiceError(403, '共享路径不可访问')
  throw error
}

export class PeerFileShare {
  private readonly roots: { configured: string; actual: string }[]
  private readonly privatePaths: string[]
  private readonly archives = new Map<string, PeerArchive & { expires: NodeJS.Timeout }>()
  private closed = false

  constructor(paths: unknown, privatePaths: string[] = [], canonical = false) {
    if (!Array.isArray(paths) || !paths.length) throw new Error('LINGNET_PEER_SHARE_PATHS 须为非空绝对目录数组')
    this.roots = paths.map(path => {
      if (typeof path !== 'string' || !validAbsolute(path)) throw new Error('共享目录须为绝对路径')
      const configured = resolve(path)
      // Administrator-selected roots were resolved and checked when saved.
      // Keeping that exact path prevents a moved share from blocking web startup or following a replacement link.
      const actual = canonical ? configured : realpathSync(configured)
      if (!canonical && !statSync(actual).isDirectory()) throw new Error('共享根必须是目录')
      return { configured, actual }
    })
    this.privatePaths = privatePaths.map(path => resolve(path))
  }

  private hidden(path: string) {
    return reservedTrashPath(path) || this.privatePaths.some(folder => inside(folder, path))
  }

  async info(path: string, withHash: boolean) {
    const target = await this.checked(path)
    const info = await stat(target, { bigint: true }).catch(shareError)
    const meta = { path: target, name: basename(target), is_dir: info.isDirectory(), mtime: Number(info.mtimeNs) / 1e9,
      size: info.isDirectory() ? 0 : Number(info.size), sha256: '' }
    if (info.isDirectory()) return meta
    if (!info.isFile() || !Number.isSafeInteger(meta.size)) throw new ServiceError(400, '只能读取普通文件或目录')
    if (!withHash) return meta
    return this.withFile(target, async handle => {
      const started = await handle.stat({ bigint: true })
      if (started.dev !== info.dev || started.ino !== info.ino || started.size !== info.size ||
        started.mtimeNs !== info.mtimeNs || started.ctimeNs !== info.ctimeNs) throw new ServiceError(409, '共享文件已变化')
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
      const ended = await handle.stat({ bigint: true })
      if (started.mtimeNs !== ended.mtimeNs || started.ctimeNs !== ended.ctimeNs || started.size !== ended.size) {
        throw new ServiceError(409, '共享文件已变化')
      }
      return { ...meta, sha256: hash.digest('hex') }
    })
  }

  async list(path: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new ServiceError(400, '目录条数必须在 1–5000 之间')
    const target = await this.checked(path)
    if (!(await stat(target).catch(shareError)).isDirectory()) throw new ServiceError(400, '共享路径不是目录')
    const children = (await readdir(target, { withFileTypes: true }).catch(shareError))
      .filter(child => !child.name.startsWith('.') && !this.hidden(join(target, child.name)) &&
        (child.isFile() || child.isDirectory()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    const entries = []
    for (const child of children.slice(0, limit)) {
      const info = await lstat(join(target, child.name)).catch(() => undefined)
      const dir = child.isDirectory()
      if (info?.isSymbolicLink()) continue
      entries.push({ name: child.name, dir, size: dir ? null : info?.size ?? null, mtime: info ? info.mtimeMs / 1000 : null })
    }
    await this.checked(target)
    return { path: target, entries, total: children.length }
  }

  async buildArchive(path: string) {
    const target = await this.checked(path)
    if (!(await stat(target).catch(shareError)).isDirectory()) throw new ServiceError(400, '只有目录需要打包')
    return buildPeerArchive(target, path => this.openFile(path, target), async path =>
      (await readdir(await this.checked(path, target), { withFileTypes: true }).catch(shareError))
        .filter(entry => !this.hidden(join(path, entry.name))))
  }

  async pack(path: string) {
    const archive = await this.buildArchive(path)
    if (this.closed) {
      await archive.handle.close()
      throw new ServiceError(503, '节点正在停止')
    }
    const id = archivePrefix + randomUUID()
    const expires = setTimeout(() => { void this.dropArchive(id) }, archiveAge).unref()
    this.archives.set(id, { ...archive, expires })
    return { path: id, name: archive.name, is_dir: true, mtime: archive.mtime, size: archive.size, sha256: archive.sha256 }
  }

  async close() {
    this.closed = true
    await Promise.all([...this.archives.keys()].map(id => this.dropArchive(id)))
  }

  private async dropArchive(id: string) {
    const archive = this.archives.get(id)
    if (!archive) return
    this.archives.delete(id)
    clearTimeout(archive.expires)
    await archive.handle.close().catch(() => {})
  }

  async read(path: string, offset: number, length: number) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || !Number.isSafeInteger(offset + length) ||
      offset < 0 || length < 1 || length > transferChunkBytes) throw new ServiceError(400, '读取范围无效')
    const read = async (handle: Awaited<ReturnType<typeof open>>) => {
      const data = Buffer.allocUnsafe(length)
      let count = 0
      while (count < length) {
        const { bytesRead } = await handle.read(data, count, length - count, offset + count)
        if (!bytesRead) break
        count += bytesRead
      }
      return data.subarray(0, count)
    }
    if (path.startsWith(archivePrefix)) {
      const archive = this.archives.get(path)
      if (!archive) throw new ServiceError(404, '目录压缩包已失效，请重新打包')
      archive.expires.refresh()
      return read(archive.handle)
    }
    return this.withFile(await this.checked(path), read)
  }

  private async checked(path: string, within?: string) {
    const expanded = path === '~' ? homedir() : /^~(?:\/|\\)/.test(path) ? join(homedir(), path.slice(2)) : path
    if (!validAbsolute(expanded)) throw new ServiceError(400, '需要共享范围内的绝对路径')
    const target = resolve(expanded)
    if (this.hidden(target)) throw new ServiceError(403, '共享接口不能访问回收站')
    const roots = this.roots.filter(root => inside(root.configured, target) || inside(root.actual, target))
    if (!roots.length) throw new ServiceError(403, '路径不在共享目录内')
    const actual = await realpath(target).catch(shareError)
    if (this.hidden(actual)) throw new ServiceError(403, '共享接口不能访问回收站')
    if (!roots.some(root => inside(root.actual, actual)) || (within && !inside(within, actual))) {
      throw new ServiceError(403, '路径不在共享目录内')
    }
    return actual
  }

  private async withFile<T>(target: string, read: (handle: Awaited<ReturnType<typeof open>>) => Promise<T>) {
    const handle = await this.openFile(target)
    try { return await read(handle) } finally { await handle.close() }
  }

  private async openFile(path: string, within?: string) {
    const target = await this.checked(path, within)
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(shareError)
    try {
      const opened = await handle.stat({ bigint: true })
      const confirmed = await stat(await this.checked(path, within), { bigint: true }).catch(shareError)
      if (!opened.isFile() || !confirmed.isFile()) throw new ServiceError(400, '只能读取普通文件')
      if (opened.dev !== confirmed.dev || opened.ino !== confirmed.ino) throw new ServiceError(409, '共享文件已更换')
      return handle
    } catch (error) {
      await handle.close()
      throw error
    }
  }
}
