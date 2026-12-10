import { randomUUID } from 'node:crypto'
import { peerNodeId } from './peer-identity.ts'

type Sender = { kind: 'device'; id: string; display_name: string }

export function peerSender(sender: Partial<Sender> | undefined, local: string): Sender {
  if (!sender || typeof sender.id !== 'string' || !peerNodeId.test(sender.id) || sender.id === local ||
    (sender.kind !== undefined && sender.kind !== 'device')) throw new Error('节点消息发送方无效')
  if (sender.display_name !== undefined && typeof sender.display_name !== 'string') throw new Error('发送方名称无效')
  const name = sender.display_name?.trim() || sender.id
  if (name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('发送方名称无效')
  return { kind: 'device', id: sender.id, display_name: name }
}

export function peerText(payload: unknown, local: string) {
  const record = payload as { id?: unknown; sender?: Partial<Sender>; kind?: unknown; text?: unknown } | undefined
  if (!record || (record.kind !== undefined && record.kind !== 'text') || typeof record.text !== 'string') {
    throw new Error('只接受节点文本消息')
  }
  const text = record.text.trim()
  if (!text || [...text].length > 20_000) throw new Error('节点消息为空或超出长度上限')
  const id = record.id === undefined || record.id === '' ? randomUUID() : record.id
  if (typeof id !== 'string' || !peerNodeId.test(id)) throw new Error('节点消息 ID 无效')
  return { id, sender: peerSender(record.sender, local), text, kind: 'text' as const }
}
