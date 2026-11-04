import { ref } from 'vue'

import type { Attachment } from './api'

/** 终端组发消息的排队（见 TerminalView）：放在模块里，切到别的会话、组件重建都不丢，没发出去的消息一直留着等重试。 */
export interface Pending {
  key: number; session: string; text: string; pictures: { tag: string; file: Attachment; preview: string }[]
  state: 'hold' | 'sending' | 'queued' | 'failed' | 'uncertain'; requestId: string; since: number
}
export const pending = ref<Pending[]>([])
let seq = 0
export const nextPendingKey = () => ++seq
