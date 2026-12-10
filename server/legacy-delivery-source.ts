import { createHash } from 'node:crypto'
import { keyOf, type SessionRef } from '../src/domain.ts'
import { readLegacyReceipt } from './legacy-outbox.ts'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import type { LegacyQueue, LegacyReceipt } from './legacy-reader.ts'
import { ServiceError } from './repository.ts'
import { legacySnapshotCommand, readLegacySnapshotCopyId } from './legacy-snapshot-command.ts'

export const legacyDeliverySessionLimit = 4096
export const legacyDeliverySelectionLimit = 1024 * 1024

export interface LegacyDeliveryRow {
  view: LegacyQueue
  receipts: LegacyReceipt[]
  manualName?: string | null
}

export type LegacyDeliverySource = (targets: readonly SessionRef[], node: string) => Promise<{
  sha256: string
  sessions: ReadonlyMap<string, LegacyDeliveryRow>
  copyId?: string
}>

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export async function readLegacyDeliveryStream(stream: ReadableStream<Uint8Array>, targets: readonly SessionRef[], node: string) {
  const hash = createHash('sha256')
  const sessions = new Map<string, LegacyDeliveryRow>()
  let started = false, ended = false, bytes = 0
  let copyId: string | undefined
  for await (const frame of taskExportRows(stream, '旧版投递快照')) {
    if (!object(frame) || ended) throw new ServiceError(409, '旧版投递快照帧顺序无效')
    let content = frame
    if (!started) {
      if (frame.type !== 'header' || frame.format !== 'lingnet-session-delivery-v1' || frame.node_id !== node) {
        throw new ServiceError(409, '投递快照与旧版在线节点身份不一致或格式不符')
      }
      const { copy_id: copy, ...header } = frame
      copyId = readLegacySnapshotCopyId(copy, '旧版投递快照')
      content = header
      started = true
    } else if (frame.type === 'end') {
      if (frame.sessions !== targets.length || sessions.size !== targets.length) throw new ServiceError(409, '旧版投递快照范围不完整')
      ended = true
    } else {
      const target = targets[sessions.size]
      if (frame.type !== 'session' || !target || frame.ai !== target.ai || frame.id !== target.id ||
        !object(frame.view) || frame.view.migration !== 3 || !Array.isArray(frame.view.items) ||
        frame.view.items.some(row => !object(row) || typeof row.state !== 'string') ||
        !object(frame.receipts) || !Array.isArray(frame.receipts.outbox) || !Array.isArray(frame.receipts.chat)) {
        throw new ServiceError(409, '旧版投递快照会话范围或格式无效')
      }
      const receipts: LegacyReceipt[] = []
      for (const source of ['outbox', 'chat'] as const) {
        let after = ''
        for (const row of frame.receipts[source] as unknown[]) {
          const receipt = readLegacyReceipt(source, row, after)
          receipts.push(receipt)
          after = receipt.id
        }
      }
      const name = frame.manual_name
      if (name !== undefined && name !== null && (typeof name !== 'string' || !name.length || [...name].length > 200)) {
        throw new ServiceError(409, '旧版投递快照会话名称无效')
      }
      sessions.set(keyOf(target), { view: frame.view as unknown as LegacyQueue, receipts,
        ...(name !== undefined ? { manualName: name } : {}) })
    }
    const serialized = JSON.stringify(content) + '\n'
    bytes += Buffer.byteLength(serialized)
    if (bytes > 256 * 1024 * 1024) throw new ServiceError(413, '旧版批量投递快照超出 256 MiB')
    hash.update(serialized)
  }
  if (!ended) throw new ServiceError(409, '旧版投递快照缺少完整的结束记录')
  return { sha256: hash.digest('hex'), sessions, ...(copyId ? { copyId } : {}) }
}

export function legacyDeliverySource(python: string, dataDir: string): LegacyDeliverySource {
  const run = legacySnapshotCommand(python, dataDir, 'export-session-delivery', '旧版投递快照')
  return (targets, node) => run(targets.map(({ ai, id }) => ({ ai, id })),
    stream => readLegacyDeliveryStream(stream, targets, node))
}
