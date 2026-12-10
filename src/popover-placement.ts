const margin = 6

/** 所有按钮下拉共用同一套定位：优先贴在触发按钮上方，放不下才翻到下方，并夹在视口内。 */
export function placePopup(anchor: HTMLElement, box: HTMLElement, end = false) {
  const rect = anchor.getBoundingClientRect()
  const width = box.offsetWidth
  const height = box.offsetHeight
  // 触发按钮在视口右半边时右对齐，左半边时左对齐，弹层不会横向跑离按钮。
  const alignRight = end || rect.right > window.innerWidth / 2
  const left = Math.min(Math.max(margin, alignRight ? rect.right - width : rect.left),
    Math.max(margin, window.innerWidth - width - margin))
  const above = rect.top - margin - height
  const below = rect.bottom + margin
  const top = above >= margin ? above
    : below + height <= window.innerHeight - margin ? below
      : Math.max(margin, window.innerHeight - margin - height)
  box.style.left = `${left}px`
  box.style.top = `${top}px`
}
