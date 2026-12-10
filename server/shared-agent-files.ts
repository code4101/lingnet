import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { Harness } from '../src/domain.ts'

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const inspect = (path: string) => lstat(path).catch(error => { if (!missing(error)) throw error })
const folder = async (path: string) => (await stat(path).catch(error => { if (!missing(error)) throw error }))?.isDirectory()
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function directoryLink(source: string, target: string) {
  if (!(await folder(source)) || await inspect(target)) return
  await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir')
}

async function ownDirectory(path: string) {
  const existing = await inspect(path)
  if (existing) return existing.isDirectory() && !existing.isSymbolicLink()
  await mkdir(path, { recursive: true })
  return true
}

async function replaceFile(path: string, bytes: string | Buffer) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error }) }
}

async function copyInstructions(source: string, destination: string) {
  const marker = destination + '.lingnet-source'
  const target = await inspect(destination)
  const record = await inspect(marker)
  if ((target && !target.isFile()) || (record && !record.isFile())) return
  const own = record ? await readFile(marker, 'utf8') : undefined
  const existing = target ? digest(await readFile(destination)) : undefined
  // Preserve an independently configured runner file, including edits made after a previous copy.
  if (existing && !own?.split('\n').includes(existing)) return
  const original = await readFile(source).catch(error => { if (!missing(error)) throw error })
  if (!original) {
    if (existing) await unlink(destination)
    if (record) await unlink(marker)
    return
  }
  const observed = digest(original)
  if (observed !== existing) {
    // Both digests are recognized if the process stops between the two atomic writes.
    await replaceFile(marker, [existing, observed].filter(Boolean).join('\n'))
    await replaceFile(destination, original)
  }
  if (own !== observed) await replaceFile(marker, observed)
}

/** Keep account configuration and transcripts isolated while reading the ancestor's agent files. */
export class SharedAgentFiles {
  private readonly home: string
  private readonly active = new Map<string, Promise<void>>()

  constructor(home: string) {
    if (!isAbsolute(home)) throw new Error('共享的原运行器主目录须为绝对路径')
    this.home = home
  }

  prepare(ai: Harness, destination: string): Promise<void> {
    if (ai === 'dsh') return Promise.resolve()
    const previous = this.active.get(destination)
    if (previous) return previous
    const task = this.install(ai, destination).finally(() => this.active.delete(destination))
    this.active.set(destination, task)
    return task
  }

  settingsArguments(ai: 'codex' | 'claude-code', destination: string, raw: unknown, claudeOverrides?: object): string[] {
    const policy = raw as { disabledSkills?: unknown; skillOverrides?: unknown; memory?: Record<string, unknown> } | null
    if (!policy?.memory || typeof policy.memory !== 'object') throw new Error('原运行器的技能和记忆设置无效')
    if (ai === 'claude-code') {
      const overrides = policy.skillOverrides
      if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
        Object.values(overrides).some(value => typeof value !== 'string') || typeof policy.memory.autoMemoryEnabled !== 'boolean') {
        throw new Error('原 Claude Code 设置无效')
      }
      return ['--settings', JSON.stringify({ autoMemoryEnabled: policy.memory.autoMemoryEnabled, skillOverrides: overrides, ...claudeOverrides })]
    }
    const args: string[] = []
    for (const key of ['features.memories', 'memories.use_memories', 'memories.generate_memories']) {
      const value = policy.memory[key]
      if (typeof value !== 'boolean') throw new Error('原 Codex 的记忆开关无效')
      args.push('-c', `${key}=${value}`)
    }
    const disabled = policy.disabledSkills
    if (!Array.isArray(disabled) || !disabled.every(path => typeof path === 'string' && isAbsolute(path))) {
      throw new Error('原 Codex 的技能开关无效')
    }
    const origin = join(this.home, '.codex', 'skills')
    const paths = new Set<string>(disabled)
    for (const path of disabled) {
      const local = relative(origin, path)
      if (local && !isAbsolute(local) && !/^\.\.(?:[/\\]|$)/.test(local)) paths.add(join(destination, 'skills', local))
    }
    args.push('-c', 'skills.config=[' + [...paths].map(path => `{path=${JSON.stringify(path)},enabled=false}`).join(',') + ']')
    return args
  }

  private async install(ai: 'codex' | 'claude-code', destination: string) {
    const original = join(this.home, ai === 'codex' ? '.codex' : '.claude')
    if (!(await folder(original))) return
    if (await realpath(original) === await realpath(destination)) return
    const skillSource = join(original, 'skills')
    const skillTarget = join(destination, 'skills')
    if (await folder(skillSource) && await ownDirectory(skillTarget)) {
      const entries = await readdir(skillSource, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        await directoryLink(join(skillSource, entry.name), join(skillTarget, entry.name))
      }
    }
    if (ai === 'codex') {
      await copyInstructions(join(original, 'AGENTS.md'), join(destination, 'AGENTS.md'))
      await directoryLink(join(original, 'memories'), join(destination, 'memories'))
      return
    }
    await copyInstructions(join(original, 'CLAUDE.md'), join(destination, 'CLAUDE.md'))
    const projects = join(original, 'projects')
    const newProjects = join(destination, 'projects')
    if (!await folder(projects) || !await ownDirectory(newProjects)) return
    for (const entry of await readdir(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const memory = join(projects, entry.name, 'memory')
      const newProject = join(newProjects, entry.name)
      if (await folder(memory) && await ownDirectory(newProject)) await directoryLink(memory, join(newProject, 'memory'))
    }
  }
}
