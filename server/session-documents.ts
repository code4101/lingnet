import { constants, realpathSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DocumentDirectoryPage, SessionDocument, SessionDocumentKind } from '../src/domain.ts'
import { buildPeerArchive } from './peer-archive.ts'
import { ServiceError } from './service-error.ts'

const privateParts = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', 'keychains', '.password-store',
  '.git', '.codex', '.claude', '.dsh'])
const privateName = /^(?:id_rsa|id_ed25519|id_ecdsa|\.env|\.netrc|\.pgpass|\.npmrc|\.pypirc|credentials)|\.(?:pem|key|p12|pfx|keychain|keychain-db)$/i
const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
function inside(root: string, path: string) {
  const offset = relative(root, path)
  return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset)
}
function absolute(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') &&
    isAbsolute(value) && (process.platform !== 'win32' || /^[a-z]:[/\\][^:]*$/i.test(value))
}
function privatePath(path: string) {
  return path.split(sep).some(part => privateParts.has(part.toLowerCase()) || privateName.test(part))
}
const missing = () => new ServiceError(404, '所选文件或目录不存在、类型不符或不可访问')

export class LocalDocuments {
  readonly roots: string[]
  private readonly excluded: string[]

  constructor(configured: unknown, excluded: string[]) {
    if (!Array.isArray(configured) || !configured.every(absolute) || configured.length > 32) {
      throw new Error('LINGNET_DOCUMENT_ROOTS 须为绝对目录的 JSON 数组，最多 32 项')
    }
    this.excluded = excluded.flatMap(path => {
      const original = resolve(path)
      try { return [original, realpathSync(original)] } catch { return [original] }
    })
    this.roots = [...new Map(configured.map(value => {
      const path = resolve(value)
      if (this.blocked(path)) throw new Error('会话文件根不能位于私有目录')
      return [pathKey(path), path]
    })).values()]
  }

  private blocked(path: string) {
    return privatePath(path) || this.excluded.some(root => inside(root, path))
  }

  private async checked(value: unknown, kind?: SessionDocumentKind) {
    if (!absolute(value)) throw new ServiceError(400, '请输入完整路径')
    const path = resolve(value)
    const root = this.roots.filter(candidate => inside(candidate, path)).sort((left, right) => right.length - left.length)[0]
    if (!root || this.blocked(path)) throw missing()
    const actualRoot = await realpath(root).catch(() => undefined)
    const actual = await realpath(path).catch(() => undefined)
    if (!actualRoot || !actual || pathKey(actualRoot) !== pathKey(root) || pathKey(actual) !== pathKey(path) ||
      !inside(actualRoot, actual) || this.blocked(actual)) throw missing()
    const info = await lstat(actual, { bigint: true }).catch(() => undefined)
    const file = info?.isFile() && info.nlink === 1n
    const directory = info?.isDirectory()
    if (!info || !(kind === 'file' ? file : kind === 'directory' ? directory : file || directory)) throw missing()
    return { path: actual, root: actualRoot, info }
  }

  async document(value: unknown, kind: SessionDocumentKind): Promise<SessionDocument> {
    const { path } = await this.checked(value, kind)
    return { path, kind, name: basename(path) || path }
  }

  async browse(value: string, query: string): Promise<DocumentDirectoryPage> {
    const { path, root, info } = await this.checked(value, 'directory')
    const entries = await readdir(path, { withFileTypes: true }).catch(() => { throw missing() })
    const needle = query.toLowerCase()
    const ordered = entries.filter(entry => entry.name.toLowerCase().includes(needle) && !this.blocked(join(path, entry.name)))
      .sort((left, right) => Number(left.name.startsWith('.')) - Number(right.name.startsWith('.')) || left.name.localeCompare(right.name))
    const directories = []
    const files = []
    let truncated = false
    for (const entry of ordered) {
      if (!entry.isDirectory() && !entry.isFile()) continue
      const candidate = join(path, entry.name)
      if (entry.isDirectory() && directories.length <= 300) directories.push({ path: candidate, name: entry.name })
      if (entry.isFile() && files.length <= 300) {
        const stat = await lstat(candidate).catch(() => undefined)
        if (stat?.isFile() && stat.nlink === 1) files.push({ path: candidate, name: entry.name })
      }
      if (files.length > 300 || directories.length > 300) truncated = true
      if (files.length > 300 && directories.length > 300) break
    }
    const confirmed = await this.checked(path, 'directory')
    if (info.dev !== confirmed.info.dev || info.ino !== confirmed.info.ino) throw missing()
    const breadcrumbs = []
    for (let current = path; ; current = dirname(current)) {
      breadcrumbs.unshift({ path: current, name: basename(current) || current })
      if (pathKey(current) === pathKey(root)) break
    }
    return { path, parent: breadcrumbs.at(-2)?.path ?? null, breadcrumbs, directories: directories.slice(0, 300),
      files: files.slice(0, 300), truncated }
  }

  async open(value: string) {
    const { path, info } = await this.checked(value, 'file')
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch(() => { throw missing() })
    try {
      const opened = await handle.stat({ bigint: true })
      const { info: confirmed } = await this.checked(path, 'file')
      if (!opened.isFile() || opened.nlink !== 1n || info.dev !== opened.dev || info.ino !== opened.ino ||
        confirmed.dev !== opened.dev || confirmed.ino !== opened.ino || opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw missing()
      return { handle, size: Number(opened.size), name: basename(path),
        etag: `"${opened.dev.toString(16)}-${opened.ino.toString(16)}-${opened.size.toString(16)}-${opened.mtimeNs.toString(16)}"` }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  async peerSource(value: string) {
    const { path, info } = await this.checked(value)
    if (info.isFile()) return { ...await this.open(path), sourcePath: path }
    const archive = await buildPeerArchive(path, async file => (await this.open(file)).handle, async directory => {
      const checked = await this.checked(directory, 'directory')
      return (await readdir(checked.path, { withFileTypes: true })).filter(entry => !this.blocked(join(checked.path, entry.name)))
    })
    return { handle: archive.handle, size: archive.size, name: archive.name + '.zip', sourcePath: path }
  }
}

export class SessionDocuments {
  private readonly database: DatabaseSync

  constructor(database: DatabaseSync, readOnly = false) {
    this.database = database
    if (!readOnly) database.exec(`CREATE TABLE IF NOT EXISTS session_documents (
      session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE, owner TEXT NOT NULL,
      path TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('file','directory')), name TEXT NOT NULL,
      PRIMARY KEY(session, owner, path)
    )`)
  }
  static available(database: DatabaseSync) {
    return !!database.prepare("SELECT 1 FROM sqlite_master WHERE name='session_documents'").get()
  }
  count() {
    return Number(this.database.prepare('SELECT COUNT(*) AS count FROM session_documents').get()?.count ?? 0)
  }
  list(session: string, owner: string) {
    const rows = this.database.prepare('SELECT path,kind,name FROM session_documents WHERE session=? AND owner=? ORDER BY kind,name COLLATE NOCASE,path')
      .all(session, owner) as unknown as SessionDocument[]
    return rows.map(row => ({ ...row }))
  }
  save(session: string, owner: string, item: SessionDocument) {
    this.database.prepare(`INSERT INTO session_documents (session,owner,path,kind,name) VALUES (?,?,?,?,?)
      ON CONFLICT(session,owner,path) DO UPDATE SET kind=excluded.kind,name=excluded.name`).run(session, owner, item.path, item.kind, item.name)
    return item
  }
  remove(session: string, owner: string, path: string) {
    this.database.prepare('DELETE FROM session_documents WHERE session=? AND owner=? AND path=?').run(session, owner, path)
  }
  hasFile(session: string, owner: string, path: string) {
    return !!this.database.prepare("SELECT 1 FROM session_documents WHERE session=? AND owner=? AND path=? AND kind='file'")
      .get(session, owner, path)
  }
}
