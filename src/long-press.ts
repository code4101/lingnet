/** Forward a stationary touch to the same context menu as a mouse right-click. */
export function createLongPress(delay = 550) {
  let timer = 0
  let start: { x: number; y: number; target: EventTarget | null } | undefined
  let fired: { at: number; target: Element } | undefined
  let suppressedClick: typeof fired
  function cancel() { clearTimeout(timer); start = undefined }
  function touchStart(event: TouchEvent) {
    cancel()
    fired = undefined
    if (event.touches.length !== 1) return
    const touch = event.touches[0]!
    start = { x: touch.clientX, y: touch.clientY, target: event.target }
    timer = window.setTimeout(() => {
      const at = start
      start = undefined
      if (!(at?.target instanceof Element)) return
      fired = { at: Date.now(), target: at.target }
      at.target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2 }))
    }, delay)
  }
  function touchMove(event: TouchEvent) {
    const touch = event.touches[0]
    if (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) cancel()
  }
  function nativeContextMenu() {
    if (start?.target instanceof Element) fired = { at: Date.now(), target: start.target }
    cancel()
  }
  /** Use with a non-passive DOM listener when the menu may open underneath the held finger. */
  function preventClickOnRelease(event: TouchEvent) {
    if (event.cancelable && fired && event.target instanceof Node && fired.target.contains(event.target)) event.preventDefault()
  }
  type Activation = Pick<MouseEvent, 'target' | 'preventDefault' | 'stopPropagation'>
  function suppress(event: Activation, press: typeof fired) {
    if (!press || Date.now() - press.at >= 1000 || !(event.target instanceof Node) || !press.target.contains(event.target)) return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  function click(event: Activation) {
    suppressedClick = suppress(event, fired) ? fired : undefined
    fired = undefined
  }
  function doubleClick(event: Activation) {
    // Chromium can emit a double click immediately after two long presses.
    suppress(event, suppressedClick)
    suppressedClick = undefined
  }
  return { touchStart, touchMove, nativeContextMenu, preventClickOnRelease, cancel, click, doubleClick }
}
