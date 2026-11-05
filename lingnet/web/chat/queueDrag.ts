import { ref, type Ref } from 'vue'
import type { OutboxItem } from '../api'

/** 还没发出的几条（排队、未能发送、不确定）可以拖动排序；正在发送、已发出的不动。 */
const MOVABLE = ['pending', 'failed', 'uncertain']

/**
 * 发件箱队列拖动调整顺序（网页会话、终端会话共用）。
 * 放下时先在本地换好位置，再把可动的几条的新顺序交给 save（后端照新顺序发送）。
 * 拖的不是队列里的条目（例如往输入框拖文件）时不拦，照常冒泡给外层。
 */
export function useQueueDrag(items: Ref<OutboxItem[]>, save: (ids: string[]) => Promise<unknown>) {
  const dragging = ref('')
  const over = ref('')
  const movable = (item: OutboxItem) => MOVABLE.includes(item.state)
  const index = (id: string) => items.value.findIndex(item => item.id === id)

  function start(event: DragEvent, item: OutboxItem) {
    if (!movable(item)) { event.preventDefault(); return }
    dragging.value = item.id
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', item.text)
    }
  }

  function enter(event: DragEvent, item: OutboxItem) {
    if (!dragging.value) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = movable(item) ? 'move' : 'none'
    over.value = movable(item) && item.id !== dragging.value ? item.id : ''
  }

  /** 放下位置的提示线：往上拖画在目标上沿，往下拖画在下沿 */
  function side(item: OutboxItem): '' | 'before' | 'after' {
    if (!dragging.value || over.value !== item.id) return ''
    return index(dragging.value) > index(item.id) ? 'before' : 'after'
  }

  function end() {
    dragging.value = ''
    over.value = ''
  }

  async function drop(event: DragEvent, item: OutboxItem) {
    const from = dragging.value
    if (!from) return
    event.preventDefault()
    event.stopPropagation()
    end()
    const i = index(from), j = index(item.id)
    if (i < 0 || j < 0 || i === j || !movable(item)) return
    const list = items.value.slice()
    const [moved] = list.splice(i, 1)
    list.splice(j, 0, moved!)
    items.value = list
    await save(list.filter(movable).map(entry => entry.id))
  }

  return { dragging, movable, side, start, enter, drop, end }
}
