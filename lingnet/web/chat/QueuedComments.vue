<script setup lang="ts">
/** 排队消息上的「评」：还没发出也能先写评论，发出去进了会话记录后自动存成那条提问的正式评论（网页会话、终端会话共用）。 */
import { ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type OutboxItem } from '../api'

const props = defineProps<{ item: OutboxItem }>()
const emit = defineEmits<{ changed: [] }>()
const api = useApi()
const open = ref(false)
const draft = ref('')
const saving = ref(false)

async function save() {
  const remark = draft.value.trim()
  if (!remark || saving.value) return
  saving.value = true
  try {
    await api.commentQueued(props.item.ai, props.item.session_id, props.item.id, remark)
    draft.value = ''
    emit('changed')
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}
async function remove(id: string) {
  try {
    await api.deleteQueuedComment(props.item.ai, props.item.session_id, props.item.id, id)
    emit('changed')
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save() }
}
</script>

<template>
  <el-popover v-model:visible="open" trigger="click" placement="top-end" :width="320">
    <template #reference>
      <button type="button" class="comment-btn" :class="{ has: item.comments?.length }"
              title="评论这条：还没发出也能先写，发出去后自动挂到会话里这条提问上">评{{ item.comments?.length || '' }}</button>
    </template>
    <div class="box">
      <div v-for="c in item.comments" :key="c.id" class="c">
        <span class="text">{{ c.remark }}</span>
        <button type="button" class="del" title="删除这条评论" @click="remove(c.id)">✕</button>
      </div>
      <textarea v-model="draft" class="input" rows="3" placeholder="写评论（⌘ 回车保存）" @keydown="onKey" />
      <div class="foot">
        <span class="hint">发出去后自动挂到这条提问上</span>
        <button type="button" class="ok" :disabled="!draft.trim() || saving" @click="save">保存</button>
      </div>
    </div>
  </el-popover>
</template>

<style scoped>
.comment-btn { flex: none; padding: 0 4px; border: 0; background: none; color: #909399; font: inherit; font-size: 12px; cursor: pointer; }
.comment-btn:hover, .comment-btn.has { color: #409eff; }
.box { display: flex; flex-direction: column; gap: 6px; }
.c { display: flex; align-items: flex-start; gap: 6px; padding: 4px 6px; border-radius: 6px; background: #f5f7fa; font-size: 13px; color: #303133; }
.text { flex: 1; min-width: 0; white-space: pre-wrap; word-break: break-word; }
.del { flex: none; border: 0; background: none; color: #a8abb2; cursor: pointer; }
.del:hover { color: #f56c6c; }
.input { width: 100%; box-sizing: border-box; padding: 6px 8px; border: 1px solid #dcdfe6; border-radius: 6px; font: inherit; font-size: 13px; resize: vertical; outline: none; }
.input:focus { border-color: #409eff; }
.foot { display: flex; align-items: center; justify-content: space-between; }
.hint { color: #909399; font-size: 12px; }
.ok { padding: 2px 12px; border: 0; border-radius: 6px; background: #409eff; color: #fff; font-size: 12px; cursor: pointer; }
.ok:disabled { background: #a0cfff; cursor: default; }
</style>
