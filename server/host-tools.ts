import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import type { Viewer } from '../src/domain.ts'

/** 宿主在运行原生运行时之前需要的事实：本机管理员、技能/记忆开关和灵网工具入口。 */
export interface NativeOwner {
  id: string
}

export function sameNativeOwner(viewer: Viewer | undefined, id: string) {
  return !!viewer?.superuser && viewer.id === id
}

const home = (value: string) => value === '~' ? homedir() : value.startsWith('~/') || value.startsWith('~\\')
  ? join(homedir(), value.slice(2)) : value

export const normalizedSkillPath = (path: string) => {
  const absolute = resolve(home(path.trim()))
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function scalar(value: string) {
  const text = value.trim()
  if (text === 'true') return true
  if (text === 'false') return false
  const quoted = /^"(.*)"$/.exec(text)
  return quoted ? quoted[1] : undefined
}

/** 只解析运行器开关用到的 TOML 结构：表名、布尔值和 [[skills.config]] 段。 */
export function codexRuntimeConfig(text: string) {
  const values = new Map<string, boolean>()
  const skills: { path: string; enabled?: boolean }[] = []
  let table = ''
  let skill: { path: string; enabled?: boolean } | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      table = line.slice(2, -2).trim()
      skill = table === 'skills.config' ? { path: '' } : undefined
      if (skill) skills.push(skill)
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      table = line.slice(1, -1).trim()
      skill = undefined
      continue
    }
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    const [, key, rest] = match as unknown as [string, string, string]
    const value = scalar(rest)
    if (skill) {
      if (key === 'path' && typeof value === 'string') skill.path = value
      if (key === 'enabled' && typeof value === 'boolean') skill.enabled = value
      continue
    }
    if (typeof value === 'boolean') values.set(table ? `${table}.${key}` : key, value)
  }
  return { values, skills }
}

function flag(values: Map<string, boolean>, key: string, fallback: boolean) {
  const value = values.get(key)
  return typeof value === 'boolean' ? value : fallback
}

async function readText(path: string) {
  try { return await readFile(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error }
}

async function claudePolicy(agentHome: string) {
  let settings: unknown
  try { settings = JSON.parse(await readText(join(agentHome, '.claude', 'settings.json'))) }
  catch { settings = undefined }
  const data = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {}
  const overrides = data.skillOverrides && typeof data.skillOverrides === 'object' && !Array.isArray(data.skillOverrides)
    ? data.skillOverrides as Record<string, unknown> : {}
  const skillOverrides = Object.fromEntries(Object.entries(overrides).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string'))
  return { skillOverrides, memory: { autoMemoryEnabled: typeof data.autoMemoryEnabled === 'boolean' ? data.autoMemoryEnabled : true } }
}

async function codexPolicy(agentHome: string) {
  const { values, skills } = codexRuntimeConfig(await readText(join(agentHome, '.codex', 'config.toml')))
  return {
    disabledSkills: [...new Set(skills.filter(skill => skill.path && skill.enabled === false).map(skill => normalizedSkillPath(skill.path)))].sort(),
    memory: {
      'features.memories': flag(values, 'features.memories', false),
      'memories.use_memories': flag(values, 'memories.use_memories', true),
      'memories.generate_memories': flag(values, 'memories.generate_memories', true),
    },
  }
}

/** 与技能/记忆页写下的原生配置保持一致，供第二个运行器按同一开关启动。 */
export async function runtimeSettings(agentHome: string, ai: 'codex' | 'claude-code') {
  if (!isAbsolute(agentHome)) throw new Error('原运行器共享目录须为绝对路径')
  return ai === 'codex' ? codexPolicy(agentHome) : claudePolicy(agentHome)
}

export function toolConfig(root: string, node: { nodeId: string; name: string }, localRef?: string) {
  const server = join(dirname(fileURLToPath(import.meta.url)), 'mcp.ts')
  const env: Record<string, string> = {
    LINGNET_DATA_DIR: root,
    LINGNET_NODE_ID: node.nodeId,
    LINGNET_NODE_NAME: node.name,
  }
  for (const name of ['LINGNET_PEER_INBOX_DIR', 'LINGNET_PEER_NOTIFY_COMMAND'] as const) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  if (localRef) env.LINGNET_LOCAL_REF = localRef
  return { command: process.execPath, args: [server, '--workspace', root], env }
}
