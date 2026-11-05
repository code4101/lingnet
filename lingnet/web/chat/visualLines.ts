/**
 * 输入框（XSender）的上下方向键按屏幕上折出来的行移动。
 *
 * XSender 自己接管了上下键：按一下就跳到这一段的开头/结尾，或上一段/下一段，长段落折成几行时没法逐行移动。
 * 这里在它之前（捕获阶段）先看一眼：光标不在这一段的首行（按上）或末行（按下）时，把按键截住不交给它，
 * 由浏览器原生按视觉行移动；已在首行/末行，照旧交给它跳到上一段/下一段。Shift 选择同理。
 */
export function keepVisualLineArrows(event: KeyboardEvent) {
  const up = event.key === 'ArrowUp'
  if ((!up && event.key !== 'ArrowDown') || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  const selection = window.getSelection()
  const node = selection?.focusNode
  if (!selection || !node || node.nodeType !== Node.TEXT_NODE) return
  const caret = document.createRange()
  caret.setStart(node, selection.focusOffset)
  caret.collapse(true)
  const at = caret.getClientRects()[0] ?? caret.getBoundingClientRect()
  const whole = document.createRange()
  whole.selectNodeContents(node)
  const lines = whole.getClientRects()
  if (!at.height || !lines.length) return
  const half = at.height / 2
  const inside = up ? at.top - lines[0]!.top > half : lines[lines.length - 1]!.bottom - at.bottom > half
  if (inside) event.stopPropagation() // 不 preventDefault：浏览器照常按视觉行移动光标
}
