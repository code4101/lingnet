/** 底栏按顺序压缩的控件；hideWith 指定隐藏时一起收起的分隔符或外壳。 */
export interface ComposerShrinkPart { selector: string; min: number; hideWith?: string }

/**
 * 底栏保持单行：宽度不够时按优先级逐项压到 min，仍放不下就整项隐藏，之后才轮到下一项。
 * 与一代灵网同一套思路；恢复宽度时重新量自然尺寸，自动还原全部项目。
 */
export function observeComposerShrink(el: HTMLElement, parts: readonly ComposerShrinkPart[]) {
  let frame = 0

  function layout() {
    frame = 0
    const items = parts.map(part => ({ ...part, el: el.querySelector<HTMLElement>(part.selector) }))
      .filter((part): part is ComposerShrinkPart & { el: HTMLElement } => !!part.el)
    const targets = new Set(items.flatMap(part => [part.el,
      ...el.querySelectorAll<HTMLElement>(part.hideWith || part.selector)]))
    targets.forEach(target => {
      target.style.removeProperty('max-width')
      target.style.removeProperty('display')
    })
    // 直接量滚动宽度：胶囊被挤窄时文字会裁掉，只有真正放不下才会撑出滚动宽度。
    const overflow = () => Math.max(0, el.scrollWidth - el.clientWidth)
    if (!overflow()) return
    for (const part of items) {
      if (!overflow()) break
      // 嵌套 flex 的间距和像素舍入会随收缩略变，多量几轮，别留几像素残差就直接隐藏。
      for (let pass = 0; pass < 4 && overflow() > 0; pass++) {
        const width = part.el.getBoundingClientRect().width
        if (width <= part.min) break
        part.el.style.maxWidth = `${Math.floor(Math.max(part.min, width - overflow()))}px`
      }
      if (overflow() > 0) {
        part.el.style.display = 'none'
        el.querySelectorAll<HTMLElement>(part.hideWith || part.selector)
          .forEach(target => { target.style.display = 'none' })
      }
    }
  }

  const schedule = () => { if (!frame) frame = requestAnimationFrame(layout) }
  const resize = new ResizeObserver(schedule)
  resize.observe(el)
  // 模型、目录、权限等文字长短变了也要重算；只看文字和节点，不看 style，避免自己触发自己。
  const mutation = new MutationObserver(schedule)
  mutation.observe(el, { subtree: true, childList: true, characterData: true })
  schedule()
  return () => {
    resize.disconnect()
    mutation.disconnect()
    if (frame) cancelAnimationFrame(frame)
  }
}
