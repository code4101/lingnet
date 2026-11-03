import { inject, provide, ref, watch, type InjectionKey, type Ref } from 'vue'

import type { FeedbackAi, FeedbackCategory, FeedbackInput, FeedbackRecord } from '../api'
import { useApi } from '../api'

/** 一个消息流（本机对话的某个会话、某个终端会话）的人工反馈：按消息 id 分组，一条消息可以有多条（每条评论一条）。 */
export interface FeedbackContext {
  /** 消息 id → 这条消息的全部反馈，先写的在前 */
  records: Ref<Map<string, FeedbackRecord[]>>
  categories: Ref<FeedbackCategory[]>
  /** 不带 id 新增一条，带 id 改那一条（改成全空即删除） */
  save: (mid: string, input: FeedbackInput, id?: string) => Promise<void>
  remove: (mid: string, id: string) => Promise<void>
  addCategory: (label: string) => Promise<FeedbackCategory>
  /** 这个会话里收藏了的消息 id */
  starred: Ref<Set<string>>
  toggleStar: (mid: string) => Promise<void>
}

export const FEEDBACK_KEY: InjectionKey<FeedbackContext> = Symbol('lingnet-feedback')

/** 类别是全机共用的词表，各消息流共享一份。 */
const sharedCategories = ref<FeedbackCategory[]>([])
let categoriesLoad: Promise<void> | undefined

export function provideFeedback(ai: FeedbackAi, sessionId: Readonly<Ref<string | null | undefined>>): FeedbackContext {
  const api = useApi()
  const records = ref(new Map<string, FeedbackRecord[]>())
  const starred = ref(new Set<string>())
  const shared = useCategories()

  watch(sessionId, async id => {
    records.value = new Map()
    starred.value = new Set()
    if (!id) return
    api.starred(ai, id).then(ids => { if (sessionId.value === id) starred.value = new Set(ids) })
      .catch(error => console.warn('读取收藏失败', error))
    try {
      const page = await api.feedbackList({ ai, session_id: id }, 500)
      if (sessionId.value !== id) return
      const grouped = new Map<string, FeedbackRecord[]>()
      for (const r of [...page.items].sort((a, b) => a.created_at - b.created_at)) {
        grouped.set(r.message_id, [...(grouped.get(r.message_id) ?? []), r])
      }
      records.value = grouped
    } catch (error) { console.warn('读取反馈失败', error) }
  }, { immediate: true })

  /** 改这条消息的那组反馈：fn 拿到旧列表返回新列表 */
  function update(mid: string, fn: (list: FeedbackRecord[]) => FeedbackRecord[]) {
    const next = new Map(records.value)
    const list = fn(next.get(mid) ?? [])
    if (list.length) next.set(mid, list)
    else next.delete(mid)
    records.value = next
  }

  const context: FeedbackContext = {
    records,
    categories: sharedCategories,
    async save(mid, input, recordId) {
      const id = sessionId.value
      if (!id) return
      const saved = await api.saveFeedback(ai, id, mid, input, recordId)
      if (sessionId.value !== id) return
      update(mid, list => {
        const rest = list.filter(r => r.id !== recordId)
        if (!saved) return rest
        return recordId ? list.map(r => r.id === recordId ? saved : r) : [...rest, saved]
      })
    },
    async remove(mid, recordId) {
      await api.deleteFeedback(recordId)
      update(mid, list => list.filter(r => r.id !== recordId))
    },
    addCategory: shared.add,
    starred,
    async toggleStar(mid) {
      const id = sessionId.value
      if (!id) return
      const on = starred.value.has(mid)
      if (on) await api.unstar(ai, id, mid)
      else await api.star(ai, id, mid)
      if (sessionId.value !== id) return
      const next = new Set(starred.value)
      if (on) next.delete(mid)
      else next.add(mid)
      starred.value = next
    },
  }
  provide(FEEDBACK_KEY, context)
  return context
}

export const useFeedback = () => inject(FEEDBACK_KEY, null)

/** 共享的类别词表（评论收藏页改了类别后直接写回）。 */
export function useCategories() {
  const api = useApi()
  categoriesLoad ??= api.feedbackCategories().then(list => { sharedCategories.value = list })
    .catch(error => { categoriesLoad = undefined; console.warn('读取反馈类别失败', error) })
  return {
    categories: sharedCategories,
    async reload() { sharedCategories.value = await api.feedbackCategories() },
    async add(label: string) {
      const created = await api.addFeedbackCategory(label)
      sharedCategories.value = [...sharedCategories.value.filter(c => c.key !== created.key), created]
      return created
    },
  }
}
