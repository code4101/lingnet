import { inject, provide, ref, watch, type InjectionKey, type Ref } from 'vue'

import type { FeedbackAi, FeedbackCategory, FeedbackInput, FeedbackRecord } from '../api'
import { useApi } from '../api'

/** 一个消息流（本机对话的某个会话、某个终端会话）的人工反馈：按消息 id 读写，消息组件注入后显示点赞点踩。 */
export interface FeedbackContext {
  records: Ref<Map<string, FeedbackRecord>>
  categories: Ref<FeedbackCategory[]>
  save: (mid: string, input: FeedbackInput) => Promise<void>
  addCategory: (label: string) => Promise<FeedbackCategory>
}

export const FEEDBACK_KEY: InjectionKey<FeedbackContext> = Symbol('lingnet-feedback')

/** 类别是全机共用的词表，各消息流共享一份。 */
const sharedCategories = ref<FeedbackCategory[]>([])
let categoriesLoad: Promise<void> | undefined

export function provideFeedback(ai: FeedbackAi, sessionId: Readonly<Ref<string | null | undefined>>): FeedbackContext {
  const api = useApi()
  const records = ref(new Map<string, FeedbackRecord>())
  const shared = useCategories()

  watch(sessionId, async id => {
    records.value = new Map()
    if (!id) return
    try {
      const page = await api.feedbackList({ ai, session_id: id }, 500)
      if (sessionId.value === id) records.value = new Map(page.items.map(r => [r.message_id, r]))
    } catch (error) { console.warn('读取反馈失败', error) }
  }, { immediate: true })

  const context: FeedbackContext = {
    records,
    categories: sharedCategories,
    async save(mid, input) {
      const id = sessionId.value
      if (!id) return
      const saved = await api.saveFeedback(ai, id, mid, input)
      if (sessionId.value !== id) return
      const next = new Map(records.value)
      if (saved) next.set(mid, saved)
      else next.delete(mid)
      records.value = next
    },
    addCategory: shared.add,
  }
  provide(FEEDBACK_KEY, context)
  return context
}

export const useFeedback = () => inject(FEEDBACK_KEY, null)

/** 共享的类别词表（反馈页改了类别后直接写回）。 */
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
