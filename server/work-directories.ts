import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DirectoryPage } from '../src/domain.ts'

function directory(path: string) {
  if (!isAbsolute(path)) throw new Error('工作目录必须是绝对路径')
  const actual = realpathSync(path)
  if (!statSync(actual).isDirectory()) throw new Error('工作目录配置不是目录')
  return actual
}

function pathKey(path: string) {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function paths(raw: string | undefined, variable: string): string[] {
  const value: unknown = raw === undefined ? [] : JSON.parse(raw)
  if (!Array.isArray(value) || !value.every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error(`${variable} 必须是绝对路径的 JSON 数组`)
  }
  return value.map(path => resolve(path))
}

function contains(root: string, path: string) {
  const offset = relative(pathKey(root), pathKey(path))
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
}

/** Check existing ancestors as well as the lexical path, including targets that will be created. */
export function workspaceToolPath(cwd: string, value: string, allowRoot = false) {
  if (!value || /[\x00-\x1f]/.test(value)) return false
  let target = resolve(cwd, value)
  const local = relative(cwd, target)
  if ((!local && !allowRoot) || !contains(cwd, target) || (sep === '\\' && local.includes(':'))) return false
  try {
    while (relative(cwd, target)) {
      if (lstatSync(target, { throwIfNoEntry: false })) return contains(cwd, realpathSync(target))
      target = dirname(target)
    }
    return true
  } catch { return false }
}

function exactDirectory(path: string) {
  try {
    const actual = directory(path)
    if (pathKey(actual) === pathKey(path)) return actual
  } catch { return undefined }
}

export class WorkDirectoryUnavailable extends Error {
  constructor() { super('workspace routing: 固定工作目录暂不可用') }
}

export class WorkDirectories {
  readonly default: string
  readonly choices: readonly string[]
  readonly browseRoots: readonly string[]
  private readonly projectRoots: readonly string[]
  private readonly peerWorkdir?: string
  private projectScan?: Promise<string[]>

  constructor(root: string, settings: NodeJS.ProcessEnv) {
    const configuredDefault = settings.LINGNET_WORKDIR
    const fallback = resolve(configuredDefault || join(root, 'workspace'))
    const extras = paths(settings.LINGNET_WORKDIRS, 'LINGNET_WORKDIRS')
    const roots = paths(settings.LINGNET_WORKDIR_ROOTS, 'LINGNET_WORKDIR_ROOTS')
    if (!configuredDefault) mkdirSync(fallback, { recursive: true })
    try { this.default = directory(fallback) }
    catch (error) {
      if (!configuredDefault) throw error
      this.default = fallback
    }
    this.choices = [...new Map([...extras, this.default].map(path => [pathKey(path), path])).values()]
    this.browseRoots = [...new Map(roots.map(path => [pathKey(path), path])).values()]
    this.projectRoots = settings.LINGNET_PROJECT_ROOTS === undefined
      ? this.browseRoots : paths(settings.LINGNET_PROJECT_ROOTS, 'LINGNET_PROJECT_ROOTS')
    if (settings.LINGNET_PEER_WORKDIR) {
      if (!isAbsolute(settings.LINGNET_PEER_WORKDIR)) throw new Error('接待工作目录必须是绝对路径')
      this.peerWorkdir = resolve(settings.LINGNET_PEER_WORKDIR)
    }
  }

  resolveChoice(value: string) {
    if (!isAbsolute(value)) return undefined
    return this.choices.find(path => pathKey(path) === pathKey(value)) ?? this.browsable(value)?.path
  }

  private browsable(value: string) {
    if (!isAbsolute(value)) return undefined
    const path = resolve(value)
    const root = this.browseRoots.filter(candidate => contains(candidate, path))
      .sort((left, right) => right.length - left.length)[0]
    if (!root) return undefined
    const actualRoot = exactDirectory(root)
    if (!actualRoot) return undefined
    const actualPath = exactDirectory(path)
    if (!actualPath || (actualPath !== actualRoot && !actualPath.startsWith(actualRoot.endsWith(sep) ? actualRoot : actualRoot + sep))) return undefined
    return { path: actualPath, root: actualRoot }
  }

  async browse(value: string, query: string): Promise<DirectoryPage> {
    const selected = this.browsable(value)
    if (!selected) throw new WorkDirectoryUnavailable()
    const { path, root } = selected
    const needle = query.toLowerCase()
    let entries
    try { entries = await readdir(path, { withFileTypes: true }) }
    catch { throw new WorkDirectoryUnavailable() }
    if (!this.browsable(path)) throw new WorkDirectoryUnavailable()
    const directories = entries.filter(entry => entry.isDirectory() && entry.name.toLowerCase().includes(needle))
      .map(entry => ({ name: entry.name, path: join(path, entry.name) }))
      .sort((left, right) => Number(left.name.startsWith('.')) - Number(right.name.startsWith('.')) || left.name.localeCompare(right.name))
    const breadcrumbs = []
    for (let current = path; ; current = dirname(current)) {
      breadcrumbs.unshift({ name: basename(current) || current, path: current })
      if (pathKey(current) === pathKey(root)) break
    }
    return { path, parent: breadcrumbs.at(-2)?.path ?? null, breadcrumbs, directories: directories.slice(0, 300), truncated: directories.length > 300 }
  }

  projects(): Promise<string[]> {
    this.projectScan ??= this.discoverProjects().finally(() => { this.projectScan = undefined })
    return this.projectScan
  }

  private async discoverProjects() {
    const projects = new Map<string, string>()
    for (const root of new Set(this.projectRoots)) {
      const parent = this.browsable(root)?.path
      if (!parent) continue
      const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
      if (!this.browsable(parent)) continue
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const canonical = await realpath(join(parent, entry.name)).catch(() => undefined)
        const path = canonical && this.browsable(canonical)?.path
        if (!path || projects.has(pathKey(path))) continue
        const metadata = await lstat(join(path, '.git')).catch(() => undefined)
        if (metadata?.isDirectory() && this.browsable(path)) projects.set(pathKey(path), path)
      }
    }
    return [...projects.values()].sort((left, right) =>
      basename(left).localeCompare(basename(right), undefined, { sensitivity: 'base' }) ||
      left.localeCompare(right, undefined, { sensitivity: 'base' }))
  }

  forRun(pinned?: string, peerReception = false) {
    const peerPath = peerReception && this.peerWorkdir && pinned && isAbsolute(pinned) &&
      pathKey(this.peerWorkdir) === pathKey(pinned) ? this.peerWorkdir : undefined
    const selected = pinned === undefined ? this.default : peerPath ?? this.resolveChoice(pinned)
    if (!selected) throw new WorkDirectoryUnavailable()
    if (!exactDirectory(selected)) throw new WorkDirectoryUnavailable()
    return selected
  }
}
