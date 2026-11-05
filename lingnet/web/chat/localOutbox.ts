/** 灵网重启期间发的消息先存在浏览器里（localStorage，各标签页共用），页面上照样排在队列里，灵网回来后按顺序补发。
 *  - 已有会话的：补发进发件箱（带同一个编号，重复发也只入库一次）。
 *  - 新对话的：还没有会话 id，补发时开一轮新的本机对话。
 *  灵网在重启（不接新的一轮，或整个连不上）才存；别的错误照旧提示。 */
import { ref } from 'vue'
import type { Attachment } from '../api'

const KEY = 'lingnet:local-outbox'
/** 新对话的补发会真的开一轮，只能一个页面发：认领后这么久内别的页面不发 */
const CLAIM_MS = 30_000

export interface LocalItem {
  id: string
  ai: string
  /** null：新对话 */
  session_id: string | null
  text: string
  attachments: Attachment[]
  steer: boolean
  options: Record<string, string>
  created_at: number
  claimed_at?: number
}

function read(): LocalItem[] {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]') as LocalItem[] } catch { return [] }
}
function write(items: LocalItem[]) {
  localItems.value = items
  try { localStorage.setItem(KEY, JSON.stringify(items)) } catch { /* 存不进浏览器：只留在这个页面里 */ }
}

export const localItems = ref<LocalItem[]>(read())
try { window.addEventListener('storage', event => { if (event.key === KEY) localItems.value = read() }) } catch { /* 无窗口 */ }

export const stash = (item: Omit<LocalItem, 'created_at'>) => write([...read(), { ...item, created_at: Date.now() / 1000, claimed_at: Date.now() }])
export const drop = (id: string) => write(read().filter(item => item.id !== id))
export const sameSession = (item: LocalItem, ai: string, sessionId: string | null) => item.ai === ai && item.session_id === sessionId

/** 认领一条新对话的补发：发起它的页面（own）每次补发都续上认领；别的页面只在它关掉 CLAIM_MS 以后才接手 */
export function claim(id: string, own: boolean): boolean {
  const items = read(), item = items.find(i => i.id === id)
  if (!item || (!own && item.claimed_at && Date.now() - item.claimed_at < CLAIM_MS)) return false
  item.claimed_at = Date.now()
  write(items)
  return true
}

/** 灵网在重启：明说正在更新（409），或连不上（没有响应、网关 5xx） */
export function isRestarting(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { detail?: unknown } } } | null)?.response
  if (!response) return true
  const detail = typeof response.data?.detail === 'string' ? response.data.detail : ''
  if (response.status === 409) return detail.includes('灵网正在更新')
  return [500, 502, 503, 504].includes(response.status ?? 0) && !detail
}
