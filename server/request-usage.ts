import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ContextUsage } from '../src/domain.ts'

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

interface ModelRegistry { [provider: string]: { models?: Record<string, { limit?: { context?: unknown } }> } }

let registry: { path: string; modified: number; size: number; value?: ModelRegistry } | undefined

function opencodeRegistry(): ModelRegistry | undefined {
  const path = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'opencode', 'models.json')
  let modified = 0, size = 0
  try {
    const stat = statSync(path)
    modified = stat.mtimeMs; size = stat.size
  } catch { return }
  if (registry?.path === path && registry.modified === modified && registry.size === size) return registry.value
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as ModelRegistry
    registry = { path, modified, size, value: value && typeof value === 'object' ? value : undefined }
  } catch {
    registry = { path, modified, size }
  }
  return registry.value
}

function registryWindow(models: Record<string, { limit?: { context?: unknown } }> | undefined, model: string) {
  const context = models?.[model]?.limit?.context
  return typeof context === 'number' && Number.isSafeInteger(context) && context > 0 ? context : undefined
}

/** 原生 CLI 没有报告容量时，从供应自己的模型目录补上上下文窗口。 */
export function catalogContextWindow(model: string | undefined, provider?: string): number | undefined {
  if (!model) return
  // 网关可能带 vendor 前缀或 [1m] 之类的标记，目录里只存基础型号。
  const name = model.replace(/\[[^\]]*\]$/, '')
  const short = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name
  const value = opencodeRegistry()
  if (!value) return
  if (provider) {
    const models = value[provider]?.models
    const hit = registryWindow(models, name) ?? registryWindow(models, short)
    if (hit) return hit
  }
  const found = new Set<number>()
  for (const entry of Object.values(value)) {
    const hit = registryWindow(entry?.models, name) ?? registryWindow(entry?.models, short)
    if (hit) found.add(hit)
  }
  // 多个供应给出不同容量时不能替用户挑一个，保持未知直到有报告。
  if (found.size === 1) return [...found][0]
}

/** One request's usage and capacity must come from the same model request. */
export function requestContextUsage(input: unknown, output: unknown, window: unknown): ContextUsage | undefined {
  const prompt = tokenCount(input)
  if (prompt === undefined) return
  const used = prompt + (tokenCount(output) ?? 0)
  if (!Number.isSafeInteger(used) || used <= 0) return
  const size = tokenCount(window)
  return size ? { used, size } : { used }
}
