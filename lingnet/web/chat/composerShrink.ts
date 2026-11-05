import { onBeforeUnmount, onMounted } from 'vue'

/** 一项可截短的控件：selector 在底栏里找它，min 是截到最窄的宽度（px） */
export interface ShrinkPart { selector: string; min: number }

/**
 * 输入框底栏宽度不够时，按给定顺序逐项截短（前一项截到最窄还不够，才轮到下一项），被截的显示省略号、悬停看全称。
 * 所有项都截到最窄仍放不下，就不截了，让底栏换行（手机）。
 * 做法：每次先去掉截短、量出各项原本要多宽，再按顺序给 max-width；底栏宽度或里面的文字变了就重算。
 */
export function usePriorityShrink(row: () => HTMLElement | null | undefined, parts: ShrinkPart[]) {
  let frame = 0

  function layout() {
    frame = 0
    const el = row()
    if (!el) return
    const items = parts.map(p => ({ el: el.querySelector<HTMLElement>(p.selector), min: p.min }))
      .filter((p): p is Item => !!p.el)
    items.forEach(p => { p.el.style.maxWidth = '' })
    const style = getComputedStyle(el)
    const available = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    if (fit(el, available, items)) return
    // 一行放不下就换行：撑满剩余空间的那组（模型、强度）到下一行独占一行，组里照同样顺序截短
    const group = ([...el.children] as HTMLElement[]).find(kid => parseFloat(getComputedStyle(kid).flexGrow) > 0)
    if (group) fit(group, available, items.filter(p => group.contains(p.el)))
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(layout) }

  let resize: ResizeObserver | undefined
  let mutation: MutationObserver | undefined
  let tries = 0
  function attach() {
    const el = row()
    if (!el) { if (++tries < 50) setTimeout(attach, 100); return }
    resize = new ResizeObserver(schedule)
    resize.observe(el)
    // 换了模型、目录、权限等，文字长短变了也要重算（只看文字和节点，不看 style，免得自己触发自己）
    mutation = new MutationObserver(schedule)
    mutation.observe(el, { subtree: true, childList: true, characterData: true })
    schedule()
  }
  onMounted(attach)
  onBeforeUnmount(() => { resize?.disconnect(); mutation?.disconnect(); if (frame) cancelAnimationFrame(frame) })
}

interface Item { el: HTMLElement; min: number }

/** 在 available 宽度里按顺序截短 items 让 container 一行放下；全截到最窄也放不下就不截，返回 false */
function fit(container: HTMLElement, available: number, items: Item[]): boolean {
  // 各项原本要的宽度：被自身 CSS 截住的部分（overflow hidden）也算上
  const hidden = items.map(p => Math.max(0, p.el.scrollWidth - p.el.clientWidth))
  const natural = items.map((p, i) => p.el.getBoundingClientRect().width + hidden[i]!)
  let over = Math.ceil(contentWidth(container) + hidden.reduce((a, b) => a + b, 0) - available) + 2 // 小数取整留余量，差一两像素也会折行
  if (over <= 0) return true
  if (over > items.reduce((n, p, i) => n + Math.max(0, natural[i]! - p.min), 0)) return false
  items.forEach((p, i) => {
    if (over <= 0) return
    const take = Math.min(over, Math.max(0, natural[i]! - p.min))
    if (take > 0) p.el.style.maxWidth = `${Math.floor(natural[i]! - take)}px`
    over -= take
  })
  return true
}

/** 一行里各项内容实际要的宽度：撑满剩余空间的分组按它里面各项的宽度算，不按被拉宽后的宽度 */
function contentWidth(el: HTMLElement): number {
  const kids = [...el.children] as HTMLElement[]
  const gap = parseFloat(getComputedStyle(el).columnGap) || 0
  const sum = kids.reduce((n, kid) => {
    const style = getComputedStyle(kid)
    const grows = parseFloat(style.flexGrow) > 0 && style.display === 'flex'
    const margin = grows ? 0 : (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0)
    return n + margin + (grows ? contentWidth(kid) : kid.getBoundingClientRect().width)
  }, 0)
  return sum + gap * Math.max(0, kids.length - 1)
}
