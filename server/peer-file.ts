import { peerSender } from './peer-text.ts'

export const transferId = /^[a-zA-Z0-9]{8,64}$/
export const transferChunkBytes = 8 * 1024 * 1024

export function peerFileName(value: string) {
  const base = value.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const safe = base.trim().replace(/[<>:"|?*\u0000-\u001f\u007f\ud800-\udfff]/gu, '_').replace(/^[ .]+|[ .]+$/g, '')
  return [...safe].slice(-200).join('') || 'file'
}

export function peerFile(payload: unknown, local: string) {
  const record = payload as { id?: unknown; sender?: Parameters<typeof peerSender>[0]; name?: unknown;
    size?: unknown; sha256?: unknown; text?: unknown } | undefined
  if (!record || typeof record.id !== 'string' || !transferId.test(record.id) || typeof record.name !== 'string' ||
    typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0) {
    throw new Error('节点文件元数据无效')
  }
  const { id, size, sha256 = '', text = '' } = record
  if (typeof sha256 !== 'string' || (sha256 && !/^[a-f0-9]{64}$/i.test(sha256))) throw new Error('文件校验值无效')
  if (typeof text !== 'string' || [...text].length > 20_000) throw new Error('文件附言超出长度上限')
  return { id, sender: peerSender(record.sender, local), name: peerFileName(record.name), size, sha256: sha256.toLowerCase(), text }
}
