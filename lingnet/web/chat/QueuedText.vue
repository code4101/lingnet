<script setup lang="ts">
import { computed, ref } from 'vue'
import { useApi, type OutboxAttachment } from '../api'
import { localImageUrl } from './localFiles'

/** 排队消息的正文：[Image #n] 对上附件里同标签的图片时，和已发出的消息一样标成蓝色、悬停预览（触屏点一下，图片这时才取）。 */
const props = defineProps<{ text: string; attachments: OutboxAttachment[] }>()
const api = useApi()
const canHover = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches

type Piece = { text: string } | { path: string; label: string }
const pieces = computed<Piece[]>(() => {
  const byTag = new Map(props.attachments.filter(a => a.tag && a.path).map(a => [a.tag!, a.path]))
  return props.text.split(/(\[Image #\d+\])/).flatMap((part): Piece[] => {
    const path = byTag.get(part)
    return path ? [{ path, label: part }] : part ? [{ text: part }] : []
  })
})
const urls = ref<Record<string, string>>({})
function load(path: string) {
  if (urls.value[path]) return
  localImageUrl(api, path).then(url => { urls.value = { ...urls.value, [path]: url } }).catch(() => {})
}
</script>

<template>
  <template v-for="(piece, n) in pieces" :key="n">
    <el-popover
      v-if="'path' in piece" :trigger="canHover ? 'hover' : 'click'" placement="top" width="auto"
      :show-after="150" :persistent="false" :popper-style="{ padding: '3px' }" @before-enter="load(piece.path)"
    >
      <template #reference><span class="image-tag" @mouseenter="load(piece.path)">{{ piece.label }}</span></template>
      <img v-if="urls[piece.path]" :src="urls[piece.path]" alt="" class="peek" />
      <span v-else class="loading">加载中…</span>
    </el-popover>
    <template v-else>{{ piece.text }}</template>
  </template>
</template>

<style scoped>
.image-tag { padding: 0 4px; margin: 0 1px; border-radius: 4px; color: #409eff; background: rgba(64, 158, 255, .1); }
.peek { display: block; max-width: min(480px, 70vw); max-height: 360px; border-radius: 3px; }
.loading { display: block; padding: 6px 10px; color: #909399; font-size: 12px; }
</style>
