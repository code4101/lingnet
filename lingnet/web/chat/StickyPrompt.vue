<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'

/** 同 Claude Code：屏幕里一条提问都看不到时，把当前这段对话的提问悬浮在消息区顶端；点一下跳回那条提问。
 *  放在消息区（scroller）的第一个子元素，高度为 0，不占版面。提问按 .user-bubble 认。 */
const props = defineProps<{ scroller?: HTMLElement }>()

const text = ref('')
/** 吸顶位置从消息区内边距内侧算起，横条按内边距往外抵消，才能贴紧顶端、左右撑满。 */
const inset = ref({ top: '0px', left: '0px', right: '0px' })
let target: HTMLElement | null = null
let frame = 0

function update() {
  frame = 0
  const el = props.scroller
  if (!el) { text.value = ''; return }
  const top = el.getBoundingClientRect().top
  const style = getComputedStyle(el)
  inset.value = { top: `-${style.paddingTop}`, left: `-${style.paddingLeft}`, right: `-${style.paddingRight}` }
  // 屏幕里能看到任何一条提问就不悬浮；都看不到时，悬浮已滚出上沿的最后一条（当前这段对话的提问）。
  const bottom = el.getBoundingClientRect().bottom
  let hit: HTMLElement | null = null
  let visible = false
  for (const bubble of el.querySelectorAll<HTMLElement>('.user-bubble')) {
    const rect = bubble.getBoundingClientRect()
    if (rect.bottom > top + 4 && rect.top < bottom) { visible = true; break }
    if (rect.top < top) hit = bubble
    else break
  }
  target = visible ? null : hit
  text.value = target ? (target.querySelector('.user-text')?.textContent ?? target.textContent ?? '').trim() : ''
}
function schedule() { if (!frame) frame = requestAnimationFrame(update) }

function jump() {
  const el = props.scroller
  if (!el || !target) return
  el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 12 })
}

let observer: MutationObserver | undefined
watch(() => props.scroller, (el, old) => {
  old?.removeEventListener('scroll', schedule)
  observer?.disconnect()
  if (!el) return
  el.addEventListener('scroll', schedule, { passive: true })
  // 加载更早消息、切换会话时内容变了，重新判断。
  observer = new MutationObserver(schedule)
  observer.observe(el, { childList: true, subtree: true })
  schedule()
}, { immediate: true })
onBeforeUnmount(() => {
  props.scroller?.removeEventListener('scroll', schedule)
  observer?.disconnect()
  cancelAnimationFrame(frame)
})
</script>

<template>
  <div class="sticky-prompt">
    <button v-if="text" type="button" class="bar" :style="inset" title="跳到这条提问" @click="jump">
      <span class="mark">❯</span><span class="text">{{ text }}</span>
    </button>
  </div>
</template>

<style scoped>
/* 高度 0 的吸顶锚点：横条绝对定位挂在它下面，出现、消失都不推动消息 */
.sticky-prompt { position: sticky; top: 0; height: 0; z-index: 5; margin-bottom: -10px; }
.bar { position: absolute; display: flex; gap: 8px; align-items: flex-start; padding: 6px 16px; border: 0; border-bottom: 1px solid #ebeef5; background: rgba(244, 244, 245, .96); backdrop-filter: blur(4px); color: #303133; font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
.bar:hover { background: #ebedf0; }
.mark { flex: none; color: #909399; }
.text { flex: 1; min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; word-break: break-word; }
</style>
