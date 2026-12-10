import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { catalogObject as object } from './catalog-process.ts'
import { peerNodeId } from './peer-identity.ts'

export type EvidenceRow = Record<string, unknown>
export interface LegacyNativeEvidence { nativeId: string; final?: string; mergedTurns?: string[] }
export const evidenceRows = (value: unknown): EvidenceRow[] => Array.isArray(value) ? value.map(object) : []

export async function legacyNativeBindings(path: string) {
  const file = await lstat(path)
  if (!file.isFile() || file.size > 1024 * 1024) throw new Error('原生接管映射须为普通 JSON 文件')
  const rows = Object.entries(object(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))))
  if (!rows.length || rows.length > 1000 || rows.some(([turn, thread]) => !peerNodeId.test(turn) ||
    typeof thread !== 'string' || !/^[a-z0-9][\w-]{1,99}$/i.test(thread))) throw new Error('原生接管映射包含无效的轮次或线程编号')
  if (new Set(rows.map(([, thread]) => thread)).size !== rows.length) throw new Error('多个在途轮次绑定到同一原生线程')
  return new Map(rows as [string, string][])
}

export async function isolatedEvidenceHome(configured: string | undefined, source: string, destination: string) {
  if (!configured || !isAbsolute(configured)) throw new Error('原生接管核验需要明确配置隔离目录')
  const home = await realpath(configured)
  const archive = await realpath(source)
  const target = resolve(destination)
  const actualTarget = join(await realpath(dirname(target)), basename(target))
  const overlaps = (a: string, b: string) => [relative(a, b), relative(b, a)]
    .some(path => !path || (!isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path)))
  if (overlaps(home, archive) || overlaps(home, actualTarget)) throw new Error('原生隔离目录须与迁移数据分开')
  return home
}

function legacyRequesterLabel(row: EvidenceRow) {
  const requester = object(row.requester)
  const who = requester.display_name || requester.id || '其他设备'
  const labels: Record<string, string> = { diagnose: '排查', delegate: '委托修改', repair: '修复' }
  const label = labels[String(row.request_type)]
  return `${who}${label ? `（${label}）` : ''}`
}

export function legacyPeerMergePrompt(row: EvidenceRow) {
  return `${legacyRequesterLabel(row)}补充（并入正在做的这一轮）：\n\n${row.instruction}`
}

export function matchesLegacyPeerPrompt(text: string, row: EvidenceRow, resumed: boolean) {
  const context = object(row.context)
  const source = `${resumed ? '' : `灵网会话 ${row.session_id}，来自 `}${legacyRequesterLabel(row)}：`
  const restart = context._lingnet_resumes ? '（这一轮执行到一半时灵网服务重启被中断，现在自动续跑：先检查上次已经做过的改动、产物和登记，已完成的不要重复做，接着把剩下的做完。）\n' : ''
  const prefix = `${restart}${source}\n\n${row.instruction}`
  const entries = Object.entries(context).filter(([key]) => !['_lingnet', '_lingnet_resumes', 'request_id'].includes(key))
  if (!entries.length) return text === prefix
  const contextPrefix = prefix + '\n\n附带上下文：'
  if (!text.startsWith(contextPrefix)) return false
  try { return isDeepStrictEqual(JSON.parse(text.slice(contextPrefix.length)), Object.fromEntries(entries)) }
  catch { return false }
}
