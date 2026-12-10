import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import type { Attachment, LegacyCheckpoint, SessionRef } from '../src/domain.ts'
import { keyOf } from '../src/domain.ts'
import { matchLegacyCodexPrompt, readLegacyCodexThreads, type LegacyOriginalInput, type LegacyResumeLineage } from './legacy-codex-evidence.ts'
import { matchLegacyClaudeEvidence, readLegacyClaudeThreads } from './legacy-claude-evidence.ts'
import { catalogObject as object } from './catalog-process.ts'
import { runtimeLabels } from './runtime-combination.ts'

export interface HostedCheckpointSource {
  target: SessionRef
  checkpoint: LegacyCheckpoint
  supplier: string | null
  attachments: Attachment[]
  nativeDocumentText?: string
  nativeImages?: NativeImageWitness[]
  queuedItem?: string
  userMessage?: { id: string; seq: number; replaceAttachments: boolean }
}
export type NativeImageWitness = { path: string; mime: string; size: number; sha256: string }
export interface HostedCheckpointProof {
  target: SessionRef
  runId: string
  nativeId: string
  home: string
  supplier: string | null
  final?: string
}

export async function readHostedCheckpointSelection(filename: string): Promise<SessionRef[]> {
  const stat = await lstat(filename)
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('旧版在途会话清单无效')
  const values = JSON.parse((await readFile(filename, 'utf8')).replace(/^\uFEFF/, ''))
  if (!Array.isArray(values) || values.length < 1 || values.length > 1000 || values.some(value =>
    !value || !['codex', 'claude-code'].includes(value.ai) || typeof value.id !== 'string' || !/^[\w-]{1,100}$/.test(value.id))) {
    throw new Error('旧版在途会话清单须含 Codex 或 Claude Code 会话编号')
  }
  const targets = values.map(({ ai, id }) => ({ ai, id })) as SessionRef[]
  if (new Set(targets.map(keyOf)).size !== targets.length) throw new Error('旧版在途会话清单包含重复编号')
  return targets
}

const restartHeader = /^【灵网自动续跑·第 ([1-9][0-9]*) 次】上一轮（([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}) 开始）/u
const restartInstruction = '执行到一半时，灵网或宿主重启（如改代码触发的热重载）把它意外中断了，' +
  '不是你主动停止。请先核对现场状态（文件改动、进程、租约、做到哪一步），再从中断处继续完成原任务；' +
  '原任务已经做完就说明结论。'

function matchRestartPrompt(prompt: string, attempt: number, earliest: number, latest: number) {
  const header = restartHeader.exec(prompt)
  if (!header || header[1] !== String(attempt) || prompt !== header[0] + restartInstruction) return false
  // The old outbox formats the interrupted run's registration time using the host's local clock.
  const local = header[2]!.replace(' ', 'T')
  const date = new Date(local + ':00')
  const timestamp = date.getTime()
  const minute = 60_000
  if (!(timestamp >= Math.floor(earliest / minute) * minute && timestamp <= Math.floor(latest / minute) * minute)) return false
  return new Date(timestamp - date.getTimezoneOffset() * minute).toISOString().slice(0, 16) === local
}

function matchesImageData(data: unknown, image: NativeImageWitness) {
  if (typeof data !== 'string' || data.length !== 4 * Math.ceil(image.size / 3)) return false
  const bytes = Buffer.from(data, 'base64')
  return bytes.length === image.size && bytes.toString('base64') === data &&
    createHash('sha256').update(bytes).digest('hex') === image.sha256
}

function originalMediaInput(prompt: string, images: readonly NativeImageWitness[], claude: boolean): LegacyOriginalInput {
  const blockCount = images.length + (claude && !prompt ? 0 : 1)
  return { prompt, matches: content => {
    if (!Array.isArray(content) || content.length !== blockCount) return false
    const blocks = content.map(object)
    const firstText = !claude && blocks[0]?.type === 'text'
    if (blockCount > images.length) {
      const text = firstText ? blocks.shift() : blocks.pop()
      if (text?.type !== 'text' || text.text !== prompt) return false
    }
    return blocks.every((block, index) => {
      const image = images[index]!
      if (claude) {
        const source = object(block.source)
        return block.type === 'image' && source.type === 'base64' && source.media_type === image.mime &&
          matchesImageData(source.data, image)
      }
      // Codex records local uploads as their paths even after encoding the image for the provider.
      if (block.type === 'localImage') return block.path === image.path
      const prefix = `data:${image.mime};base64,`
      return block.type === 'image' && typeof block.url === 'string' && block.url.startsWith(prefix) &&
        matchesImageData(block.url.slice(prefix.length), image)
    })
  } }
}

export function matchHostedCheckpointEvidence(checkpoint: LegacyCheckpoint, native: Buffer | Record<string, unknown>,
  nativeDocumentText?: string, nativeImages?: readonly NativeImageWitness[]) {
  const thread = checkpoint.nativeId
  if (!thread) return
  const input = { started_at: checkpoint.startedAt / 1000 }
  const prompt = nativeDocumentText ?? checkpoint.prompt
  const claude = Buffer.isBuffer(native)
  const original = nativeImages?.length ? originalMediaInput(prompt, nativeImages, claude) : undefined
  const matches = (text: string) => text === prompt
  // With no later input, the exact original prompt is sufficient. Every subsequent input must
  // be the next restart, naming a minute in which its predecessor could have been launched.
  const matchesLineage: LegacyResumeLineage = inputs => inputs.slice(1).every(({ prompt }, index) => {
    const previous = inputs[index]!.timestamp
    const earliest = inputs[index - 1]?.timestamp ?? Math.min(checkpoint.startedAt, previous)
    return matchRestartPrompt(prompt, index + 1, earliest, previous)
  })
  const proof = claude
    ? matchLegacyClaudeEvidence(input, undefined, thread, native, [], matches, matchesLineage, original)
    : matchLegacyCodexPrompt(input, thread, native, matches, ['exec', 'appServer', 'vscode'], matchesLineage, original)
  if (proof && (proof.final === undefined || Buffer.byteLength(proof.final) <= 2 * 1024 * 1024)) return proof
}

export async function proveHostedCheckpoints(source: string, destination: string, inputs: HostedCheckpointSource[], settings = process.env) {
  const results: HostedCheckpointProof[] = []
  const groups = new Map<string, HostedCheckpointSource[]>()
  for (const row of inputs) {
    const label = runtimeLabels[row.target.ai]
    const key = row.supplier ? label + '_SUPPLIER_' + row.supplier.toUpperCase() : label
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  for (const [key, rows] of groups) {
    const ai = rows[0]!.target.ai
    const label = runtimeLabels[ai]
    const homeSetting = settings[`LINGNET_${key}_HOME`]
    if (!homeSetting) throw new Error('在途会话需要已复制的原生记录目录')
    const home = await realpath(homeSetting)
    const env = { ...settings, [`LINGNET_${label}_HOME`]: home }
    const match = async (read: (id: string) => Promise<Buffer | Record<string, unknown>>) => {
      for (const { target, checkpoint, supplier, nativeDocumentText, nativeImages } of rows) {
        const thread = checkpoint.nativeId!
        const proof = matchHostedCheckpointEvidence(checkpoint, await read(thread), nativeDocumentText, nativeImages)
        if (!proof) {
          throw new Error('原生记录无法确认旧版在途请求：' + keyOf(target))
        }
        results.push({ target, runId: checkpoint.runId, nativeId: thread, home, supplier,
          ...(proof.final === undefined ? {} : { final: proof.final }) })
      }
    }
    if (ai === 'codex') await readLegacyCodexThreads(source, destination, env, match)
    else await readLegacyClaudeThreads(source, destination, env, match)
  }
  if (new Set(results.map(row => JSON.stringify([row.home, row.nativeId]))).size !== results.length) {
    throw new Error('多个旧版会话绑定到同一原生线程')
  }
  return results
}
