<script setup lang="ts">
import { onMounted, ref } from 'vue'

import { useApi } from '../api'

/** 评论标签输入框：下拉选用过的标签（按次数排），也能直接输入新的；多个标签用逗号隔开。
 *  消息下的评论框和评论收藏页的修改共用。 */
const tag = defineModel<string>({ required: true })
const emit = defineEmits<{ esc: [] }>()
const api = useApi()
const DEFAULT_TAG = '评论'
const options = ref<string[]>([DEFAULT_TAG])
onMounted(() => { api.feedbackTags().then(found => { options.value = found }).catch(() => {}) })

// 联想只针对最后一个逗号后面那段，选中后接在前面已输入的标签后面；已填过的不再提示。
// 那段只匹配到它自己或什么都没匹配到时列出全部，免得下拉只剩一项。
function suggest(query: string, done: (items: { value: string }[]) => void) {
  const cut = Math.max(query.lastIndexOf(','), query.lastIndexOf('，'), query.lastIndexOf('、'))
  const prefix = cut >= 0 ? query.slice(0, cut + 1) : ''
  const q = query.slice(cut + 1).trim()
  const used = new Set(prefix.split(/[,，、]/).map(t => t.trim()).filter(Boolean))
  const pool = options.value.filter(t => !used.has(t))
  const hits = pool.filter(t => !q || t.includes(q))
  done((hits.length > 1 || (hits.length === 1 && hits[0] !== q) ? hits : pool).map(t => ({ value: prefix + t })))
}
</script>

<template>
  <div class="tag-input"><el-autocomplete
    v-model="tag" size="small" :fetch-suggestions="suggest" :trigger-on-focus="true"
    placeholder="标签" maxlength="40" title="分类标签：下拉选用过的（按次数排），也可以直接输入新的；多个标签用逗号隔开"
    @keydown.esc="emit('esc')"
  ><template #suffix><span class="caret">⌄</span></template></el-autocomplete></div>
</template>

<style scoped>
.tag-input { width: 180px; }
.caret { color: #a8abb2; font-size: 12px; line-height: 1; pointer-events: none; }
</style>
