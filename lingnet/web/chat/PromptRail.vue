<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'

/** 同 Codex：消息区左边一列短横线，一条提问一道；悬停看提问和回复开头，点一下跳过去；当前读到的那条加深加长。
 *  和 StickyPrompt 一样按 .user-bubble 认提问，放在消息区（scroller）里，高度为 0、钉在可见区域，不占版面。 */
const props = defineProps<{ scroller?: HTMLElement }>()

type Mark = { el: HTMLElement; prompt: string }
const marks = ref<Mark[]>([])
const current = ref(-1)
const hover = ref(-1)
/** 悬停那道的纵向位置和回复开头（悬停时现取，回复还在出字也是最新的） */
const peek = ref({ top: 0, reply: '' })
/** 横线区随可见高度：钉在消息区左侧内边距里，上下居中 */
const box = ref({ top: '0px', left: '0px', height: '0px' })
let frame = 0

const clip = (s: string, n: number) => (s = s.replace(/\s+/g, ' ').trim()).length > n ? `${s.slice(0, n)}…` : s
/** 提问所在的那一块（消息区的直接子元素），回复取它后面到下一条提问之前的正文 */
function replyOf(bubble: HTMLElement, el: HTMLElement) {
  let block: HTMLElement | null = bubble
  while (block && block.parentElement !== el) block = block.parentElement
  let text = ''
  for (let next = block?.nextElementSibling as HTMLElement | null; next && text.length < 200; next = next.nextElementSibling as HTMLElement | null) {
    if (next.querySelector('.user-bubble')) break
    for (const md of next.querySelectorAll<HTMLElement>('.lingnet-markdown')) text += ` ${md.textContent ?? ''}`
  }
  return clip(text, 160)
}

function update() {
  frame = 0
  const el = props.scroller
  if (!el) { marks.value = []; return }
  const bubbles = [...el.querySelectorAll<HTMLElement>('.user-bubble')]
  if (bubbles.length !== marks.value.length || bubbles.some((b, i) => marks.value[i]?.el !== b)) {
    marks.value = bubbles.map(b => ({ el: b, prompt: clip((b.querySelector('.user-text') ?? b).textContent ?? '', 200)}))
  }
  const rect = el.getBoundingClientRect()
  const style = getComputedStyle(el)
  box.value = { top: `-${style.paddingTop}`, left: `-${style.paddingLeft}`, height: `${el.clientHeight}px` }
  // 当前：上沿过了可见区域三分之一的最后一条
  const line = rect.top + el.clientHeight / 3
  let at = -1
  bubbles.forEach((b, i) => { if (b.getBoundingClientRect().top <= line) at = i })
  current.value = at < 0 && bubbles.length ? 0 : at
}
function schedule() { if (!frame) frame = requestAnimationFrame(update) }

function enter(event: Event, i: number) {
  const tick = event.currentTarget as HTMLElement
  hover.value = i
  peek.value = { top: tick.offsetTop + tick.offsetHeight / 2, reply: props.scroller && marks.value[i] ? replyOf(marks.value[i]!.el, props.scroller) : '' }
}
function jump(i: number) {
  const el = props.scroller
  const target = marks.value[i]?.el
  if (!el || !target) return
  // 跳到整条消息（含附件）的上沿
  const msg = target.closest<HTMLElement>('.msg') ?? target
  el.scrollTo({ top: el.scrollTop + msg.getBoundingClientRect().top - el.getBoundingClientRect().top - 12, behavior: 'smooth' })
}

let observer: MutationObserver | undefined
let resize: ResizeObserver | undefined
watch(() => props.scroller, (el, old) => {
  old?.removeEventListener('scroll', schedule)
  observer?.disconnect()
  resize?.disconnect()
  if (!el) return
  el.addEventListener('scroll', schedule, { passive: true })
  observer = new MutationObserver(schedule)
  observer.observe(el, { childList: true, subtree: true })
  resize = new ResizeObserver(schedule)
  resize.observe(el)
  schedule()
}, { immediate: true })
onBeforeUnmount(() => {
  props.scroller?.removeEventListener('scroll', schedule)
  observer?.disconnect()
  resize?.disconnect()
  cancelAnimationFrame(frame)
})
</script>

<template>
  <div class="prompt-rail">
    <div v-if="marks.length > 1" class="rail" :style="box" @mouseleave="hover = -1">
      <div class="ticks">
        <button
          v-for="(m, i) in marks" :key="i" type="button" class="tick" :class="{ on: i === current, hot: i === hover }"
          :aria-label="m.prompt" @mouseenter="enter($event, i)" @focus="enter($event, i)" @click="jump(i)"
        ><i /></button>
      </div>
      <div v-if="marks[hover]" class="peek" :style="{ top: `${peek.top}px` }">
        <div class="q">{{ marks[hover]!.prompt }}</div>
        <div v-if="peek.reply" class="a">{{ peek.reply }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 高度 0 的吸顶锚点：横线区挂在它下面，随滚动钉在可见区域左侧 */
.prompt-rail { position: sticky; top: 0; height: 0; z-index: 4; margin-bottom: -10px; }
/* 画在消息区左侧让出的边栏里（宿主 .messages 在可悬停设备上 padding-left: 36px），不压正文 */
.rail { position: absolute; width: 24px; display: flex; align-items: center; }
.ticks { display: flex; flex-direction: column; max-height: 100%; overflow: hidden; }
/* 一道 10px 高的热区，里面是 1.5px 的短线；提问多时热区一起压扁 */
.tick { flex: 0 1 10px; min-height: 2px; width: 24px; padding: 0 0 0 8px; border: 0; background: none; cursor: pointer; display: flex; align-items: center; }
.tick i { display: block; width: 7px; height: 1.5px; background: #dcdfe6; border-radius: 1px; transition: width .12s, background .12s; }
.tick.hot i { width: 10px; background: #909399; }
.tick.on i { width: 11px; background: #303133; }
.peek { position: absolute; left: 28px; transform: translateY(-50%); width: min(360px, 60vw); padding: 8px 12px; background: #fff; border: 1px solid #e4e7ed; border-radius: 10px; box-shadow: 0 4px 16px rgba(0, 0, 0, .08); pointer-events: none; font-size: 13px; line-height: 20px; }
.q { color: #303133; font-weight: 600; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.a { margin-top: 4px; color: #909399; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
/* 靠悬停预览，触屏不显示 */
@media (hover: none) { .prompt-rail { display: none; } }
</style>
