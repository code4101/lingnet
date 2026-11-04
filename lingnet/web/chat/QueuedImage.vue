<script setup lang="ts">
import { computed, ref } from 'vue'
import { useApi, type OutboxAttachment } from '../api'
import { localImageUrl } from './localFiles'

/** 排队消息的一个附件小标签；是图片的悬停预览（触屏点一下；这时才取图）。 */
const props = defineProps<{ attachment: OutboxAttachment }>()
const api = useApi()
const canHover = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches
const isImage = computed(() => props.attachment.kind === 'image' || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(props.attachment.name))
const url = ref('')
function load() {
  if (!url.value) localImageUrl(api, props.attachment.path).then(u => { url.value = u }).catch(() => {})
}
</script>

<template>
  <el-popover
    v-if="isImage" :trigger="canHover ? 'hover' : 'click'" placement="top" width="auto"
    :show-after="150" :persistent="false" :popper-style="{ padding: '3px' }" @before-enter="load"
  >
    <template #reference><span class="queued-file" @mouseenter="load">{{ attachment.name }}</span></template>
    <img v-if="url" :src="url" alt="" class="peek" />
    <span v-else class="loading">加载中…</span>
  </el-popover>
  <span v-else class="queued-file" :title="attachment.name">{{ attachment.name }}</span>
</template>

<style scoped>
.queued-file { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-radius: 4px; background: #f2f3f5; color: #606266; font-size: 12px; line-height: 20px; }
.peek { display: block; max-width: min(480px, 70vw); max-height: 360px; border-radius: 3px; }
.loading { display: block; padding: 6px 10px; color: #909399; font-size: 12px; }
</style>
