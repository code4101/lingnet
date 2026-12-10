/** 离底部不超过这么多像素算「在底部」：滚回底部就恢复跟随。 */
const AT_BOTTOM = 8

export interface ScrollPosition {
  top: number
  bottom: boolean
}

/**
 * 对齐一代 `web/chat/scrollFollower.ts` 的消息滚动跟随。
 * 用户主动上滚后停止跟随；内容继续增长（Markdown、图片、执行记录）时保持贴底。
 */
export function createScrollFollower(afterRender: () => Promise<void>) {
  let scroller: HTMLElement | null = null
  let pinned = true
  let lastTop = 0
  let observer: ResizeObserver | undefined
  let frame = 0
  const distance = (element: HTMLElement) => element.scrollHeight - element.scrollTop - element.clientHeight
  const scrollable = (element: HTMLElement) => element.scrollHeight > element.clientHeight + AT_BOTTOM

  function stick() {
    const element = scroller
    if (!element) return
    element.scrollTop = element.scrollHeight
    lastTop = element.scrollTop
  }
  function scheduleStick() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (pinned) stick()
    })
  }
  function onScroll() {
    const element = scroller
    if (!element) return
    if (distance(element) <= AT_BOTTOM) pinned = true
    else if (element.scrollTop < lastTop) pinned = false
    lastTop = element.scrollTop
  }
  function onWheel(event: WheelEvent) {
    if (scroller && event.deltaY < 0 && scrollable(scroller)) pinned = false
  }
  function attach(element?: HTMLElement | null) {
    scroller?.removeEventListener('scroll', onScroll)
    scroller?.removeEventListener('wheel', onWheel)
    observer?.disconnect()
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    scroller = element ?? null
    if (!scroller) return
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('wheel', onWheel, { passive: true })
    lastTop = scroller.scrollTop
    const content = scroller.querySelector<HTMLElement>('.message-column')
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleStick)
      observer.observe(scroller)
      if (content) observer.observe(content)
    }
  }
  const following = () => pinned || !scroller || !scrollable(scroller)
  async function toBottom(force = false, isCurrent = () => true) {
    if (!isCurrent()) return
    if (force) pinned = true
    if (!following()) return
    await afterRender()
    // 等 DOM 更新时，用户可能刚往上翻了。
    if (!scroller || !isCurrent() || (!force && !following())) return
    stick()
  }
  function position(): ScrollPosition {
    if (!scroller) return { top: 0, bottom: true }
    return { top: scroller.scrollTop, bottom: distance(scroller) <= AT_BOTTOM }
  }
  function restore(top: number) {
    if (!scroller) return
    scroller.scrollTop = top
    lastTop = scroller.scrollTop
    pinned = distance(scroller) <= AT_BOTTOM
  }
  async function hold(top: number, isCurrent = () => true) {
    await afterRender()
    if (isCurrent()) restore(top)
  }
  function unpin() { pinned = false }
  return { attach, following, toBottom, hold, restore, position, unpin }
}

export type ScrollFollower = ReturnType<typeof createScrollFollower>
