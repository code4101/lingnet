import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue'

/** 离底部不超过这么多像素算「在底部」：滚回底部就恢复跟随 */
const AT_BOTTOM = 8

/**
 * 消息列表跟随到底部（网页会话、终端会话共用）。
 * 按用户的动作判断要不要跟：往上滚（滚轮、触屏、拖滚动条、跳到某条提问）就停止跟随，
 * 滚回底部才恢复；内容变长不算用户动作，跟随中照样贴底。
 * 新内容到了只调 toBottom()，在真正滚的那一刻才看跟不跟；不要先判断再异步等，等的期间用户可能已经往上滚了。
 * toBottom(true) 只给用户自己的动作（打开会话、发消息）用。
 * 不按「离底部多远」临时判断：那样只往上滚一点、或边滚边来新内容时会被一次次拽回底部，来回抽动。
 */
export function useStickToBottom(scroller: Ref<HTMLElement | undefined | null>) {
  let pinned = true
  let lastTop = 0
  const distance = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight
  const scrollable = (el: HTMLElement) => el.scrollHeight > el.clientHeight + AT_BOTTOM

  function onScroll() {
    const el = scroller.value
    if (!el) return
    if (distance(el) <= AT_BOTTOM) pinned = true
    else if (el.scrollTop < lastTop) pinned = false // 往上滚了（内容变短被夹到底部时 distance 仍为 0，不会误判）
    lastTop = el.scrollTop
  }
  /** 滚轮往上：滚动事件到达之前就停止跟随，免得这期间来的新内容又把它拽下去 */
  function onWheel(event: WheelEvent) {
    const el = scroller.value
    if (el && event.deltaY < 0 && scrollable(el)) pinned = false
  }

  watch(scroller, (el, old) => {
    old?.removeEventListener('scroll', onScroll)
    old?.removeEventListener('wheel', onWheel)
    el?.addEventListener('scroll', onScroll, { passive: true })
    el?.addEventListener('wheel', onWheel, { passive: true })
    if (el) lastTop = el.scrollTop
  }, { immediate: true, flush: 'post' })
  onBeforeUnmount(() => {
    scroller.value?.removeEventListener('scroll', onScroll)
    scroller.value?.removeEventListener('wheel', onWheel)
  })

  /** 现在是否跟随到底部 */
  const following = () => pinned || !scroller.value || !scrollable(scroller.value)

  /** 跟随中就滚到底；force（发消息、打开会话）先恢复跟随再滚 */
  async function toBottom(force = false) {
    if (force) pinned = true
    if (!following()) return
    await nextTick()
    const el = scroller.value
    if (!el || (!force && !following())) return // 等渲染的这一下用户也可能往上滚了
    el.scrollTo({ top: el.scrollHeight })
    lastTop = el.scrollTop
  }

  /** 停在 top 这个位置并停止跟随（重新加载同一会话后回到原阅读位置） */
  async function hold(top: number) {
    await nextTick()
    const el = scroller.value
    if (!el) return
    el.scrollTop = top
    lastTop = el.scrollTop
    pinned = distance(el) <= AT_BOTTOM
  }

  return { following, toBottom, hold }
}
