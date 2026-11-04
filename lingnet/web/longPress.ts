/** 触屏长按当右键：iOS Safari 长按不发 contextmenu，按住 550ms 不动就在按住的元素上补发一个，
 *  右键菜单（el-dropdown trigger="contextmenu"）、侧栏右键设置在手机上照样能用。
 *  安卓长按自己会发 contextmenu，看到原生的就不再补发。 */
export function useLongPress(delay = 550) {
  let timer = 0
  let start: { x: number; y: number; target: EventTarget | null } | undefined
  let native = false
  /** 刚补发过：松手带出的那次点击不算（不然菜单弹出的同时会点进会话） */
  let fired = 0
  const cancel = () => { clearTimeout(timer); start = undefined }
  function onTouchstart(event: TouchEvent) {
    cancel()
    if (event.touches.length !== 1) return
    const touch = event.touches[0]!
    native = false
    start = { x: touch.clientX, y: touch.clientY, target: event.target }
    timer = window.setTimeout(() => {
      const at = start
      start = undefined
      if (!at || native || !(at.target instanceof Element)) return
      fired = Date.now()
      at.target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2 }))
    }, delay)
  }
  function onTouchmove(event: TouchEvent) {
    const touch = event.touches[0]
    if (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) cancel()
  }
  function onContextmenu(event: MouseEvent) { if (event.isTrusted) native = true }
  function onClickCapture(event: MouseEvent) {
    if (fired && Date.now() - fired < 1000) { event.preventDefault(); event.stopPropagation() }
    fired = 0
  }
  return { onTouchstart, onTouchmove, onTouchend: cancel, onContextmenu, onClickCapture }
}
