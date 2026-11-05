<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { formatStamp } from './time'

/** 提问概览轴（同 VS Code 滚动条上的标记）：消息区右边贴着滚动条一条竖轴，整段对话按比例折算到轴上，
 *  每条提问在它的位置画一段、长短按气泡高度折算；当前读到的那条加深。悬停看提问和回复开头，点一下跳过去。
 *  和 StickyPrompt 一样按 .user-bubble 认提问；竖轴挂在页面最外层、按消息区的位置固定在它右缘，盖在滚动条上面，不占版面。
 *  触屏没有悬停：点一段直接跳过去，同时把这条提问的预览亮一会儿；热区加宽好点中。 */
const props = defineProps<{ scroller?: HTMLElement }>()

/** stamp：提问的时间（气泡上的 data-ts，格式同消息旁的时间） */
type Mark = { el: HTMLElement; prompt: string; stamp: string; top: number; height: number }
const marks = ref<Mark[]>([])
const current = ref(-1)
const hover = ref(-1)
/** 悬停那段的纵向位置和回复开头（悬停时现取，回复还在出字也是最新的） */
const peek = ref({ top: 0, reply: '' })
/** 竖轴：钉在消息区可见范围的右缘（紧挨滚动条），高度同可见区域 */
const box = ref({ top: '0px', left: '0px', height: '0px', display: 'none' })
/** 每段至少这么高，热区至少这么高 */
const MIN_BAR = 2
const MIN_HIT = 8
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
  const rect = el.getBoundingClientRect()
  const track = el.clientHeight
  // 挂在页面最外层、按消息区的位置固定：浏览器总把滚动条画在消息区内容之上，放在消息区里就会被滚动条盖住
  box.value = { top: `${rect.top + el.clientTop}px`, left: `${rect.left + el.clientLeft + el.clientWidth - 8}px`, height: `${track}px`,
    display: rect.width && track ? '' : 'none' }
  // 整段对话（scrollHeight）按比例折算到轴上
  const scale = track / Math.max(el.scrollHeight, 1)
  const old = marks.value
  marks.value = bubbles.map((b, i) => {
    const r = b.getBoundingClientRect()
    const top = (r.top - rect.top + el.scrollTop) * scale
    return {
      el: b, prompt: old[i]?.el === b ? old[i]!.prompt : clip((b.querySelector('.user-text') ?? b).textContent ?? '', 200),
      stamp: Number(b.dataset.ts) ? formatStamp(Number(b.dataset.ts)) : '',
      top, height: Math.max(MIN_BAR, r.height * scale),
    }
  })
  // 当前：上沿过了可见区域三分之一的最后一条
  const line = rect.top + track / 3
  let at = -1
  bubbles.forEach((b, i) => { if (b.getBoundingClientRect().top <= line) at = i })
  current.value = at < 0 && bubbles.length ? 0 : at
}
function schedule() { if (!frame) frame = requestAnimationFrame(update) }

/** 热区：段本身太短时上下补到 MIN_HIT，居中对齐那一段 */
const hit = (m: Mark) => {
  const h = Math.max(MIN_HIT, m.height)
  return { top: `${m.top + m.height / 2 - h / 2}px`, height: `${h}px` }
}

function enter(i: number) {
  const m = marks.value[i]
  hover.value = i
  peek.value = { top: m ? m.top + m.height / 2 : 0, reply: props.scroller && m ? replyOf(m.el, props.scroller) : '' }
}
let peekTimer = 0
/** 触屏点击：先亮预览再跳，预览 1.5 秒后收起 */
function tap(i: number, event: PointerEvent) {
  if (event.pointerType === 'mouse') return
  enter(i)
  clearTimeout(peekTimer)
  peekTimer = window.setTimeout(() => { if (hover.value === i) hover.value = -1 }, 1500)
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
  observer.observe(el, { childList: true, subtree: true, characterData: true })
  resize = new ResizeObserver(schedule)
  resize.observe(el)
  schedule()
}, { immediate: true })
// 竖轴按页面坐标固定：窗口变了（侧栏收起、缩放）跟着挪
window.addEventListener('resize', schedule)
onBeforeUnmount(() => {
  window.removeEventListener('resize', schedule)
  props.scroller?.removeEventListener('scroll', schedule)
  observer?.disconnect()
  resize?.disconnect()
  cancelAnimationFrame(frame)
  clearTimeout(peekTimer)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="marks.length > 1" class="rail" :style="box" @mouseleave="hover = -1">
      <button
        v-for="(m, i) in marks" :key="i" type="button" class="mark" :class="{ on: i === current, hot: i === hover }"
        :style="hit(m)" :aria-label="m.prompt" @mouseenter="enter(i)" @focus="enter(i)" @pointerup="tap(i, $event)" @click="jump(i)"
      ><i :style="{ height: `${m.height}px` }" /></button>
      <div v-if="marks[hover]" class="peek" :style="{ top: `${peek.top}px` }">
        <div class="q"><span v-if="marks[hover]!.stamp" class="t">{{ marks[hover]!.stamp }}</span>{{ marks[hover]!.prompt }}</div>
        <div v-if="peek.reply" class="a">{{ peek.reply }}</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 竖轴本身不挡点击，只有标记能点 */
/* 固定在消息区右缘、盖在滚动条上面（弹窗、下拉的层级更高，不会被它挡住） */
.rail { position: fixed; z-index: 20; width: 8px; pointer-events: none; }
.mark { position: absolute; left: 0; width: 8px; padding: 0; border: 0; background: none; cursor: pointer; display: flex; align-items: center; pointer-events: auto; }
.mark i { display: block; width: 100%; min-height: 2px; background: #b3d4fc; border-radius: 1px; transition: background .12s; }
.mark.hot i { background: #79bbff; }
.mark.on i { background: #409eff; }
.peek { position: absolute; right: 16px; transform: translateY(-50%); width: min(360px, 60vw); padding: 8px 12px; background: #fff; border: 1px solid #e4e7ed; border-radius: 10px; box-shadow: 0 4px 16px rgba(0, 0, 0, .08); pointer-events: none; font-size: 13px; line-height: 20px; }
.t { margin-right: 6px; color: #909399; font-weight: 400; font-variant-numeric: tabular-nums; }
.q { color: #303133; font-weight: 600; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.a { margin-top: 4px; color: #909399; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
/* 触屏：热区加宽到 16px（段本身仍 6px 贴右缘），预览放到轴左边不挡手指 */
@media (hover: none) {
  .rail { width: 16px; }
  .mark { width: 16px; justify-content: flex-end; }
  .mark i { width: 6px; }
  .peek { right: 22px; width: min(300px, 70vw); }
}
</style>
