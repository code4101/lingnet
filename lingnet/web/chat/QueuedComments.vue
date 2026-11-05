<script setup lang="ts">
/** 排队消息上的「评」：还没发出也能先写评论，发出去进了会话记录后自动存成那条提问的正式评论（网页会话、终端会话共用）。
 *  和消息下的评论同一套：标签 + 一段话，编辑框用 FeedbackEditor；点已有的就地修改，改成空即删除。
 *  很少用，不常驻：没写过评论时按钮缩成看不见的锚点，在排队条上右键（触屏长按）由外层调 show() 打开；写过的显示「评 N」。 */
import { ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type FeedbackInput, type OutboxItem, type QueuedComment } from '../api'
import FeedbackEditor from './FeedbackEditor.vue'

const props = defineProps<{ item: OutboxItem }>()
const emit = defineEmits<{ changed: [] }>()
const api = useApi()
const DEFAULT_TAG = '评论'
const open = ref(false)
/** 正在编辑哪条：'new' 新写一条，其余是评论 id */
const editing = ref('new')
const blank = (c?: QueuedComment): FeedbackInput => ({ rating: '', categories: [], comment: '', expected: '', remark: c?.remark ?? '', tag: c?.tag || DEFAULT_TAG })
const draft = ref<FeedbackInput>(blank())
const saving = ref(false)

function edit(c?: QueuedComment) {
  editing.value = c?.id ?? 'new'
  draft.value = blank(c)
}
async function save() {
  const remark = draft.value.remark.trim(), tag = draft.value.tag?.trim() || DEFAULT_TAG
  const { ai, session_id, id } = props.item
  if (saving.value || (editing.value === 'new' && !remark)) return
  saving.value = true
  try {
    if (editing.value === 'new') await api.commentQueued(ai, session_id, id, remark, tag)
    else await api.updateQueuedComment(ai, session_id, id, editing.value, remark, tag)
    edit()
    emit('changed')
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}
function show() { open.value = true }
defineExpose({ show })
async function remove(c: QueuedComment) {
  try {
    await api.deleteQueuedComment(props.item.ai, props.item.session_id, props.item.id, c.id)
    if (editing.value === c.id) edit()
    emit('changed')
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
</script>

<template>
  <el-popover v-model:visible="open" trigger="click" placement="top-end" :width="420" @show="edit()">
    <template #reference>
      <button type="button" class="comment-btn" :class="{ has: item.comments?.length, ghost: !item.comments?.length && !open }"
              title="评论这条：还没发出也能先写，发出去后自动挂到会话里这条提问上">评{{ item.comments?.length || '' }}</button>
    </template>
    <div class="box">
      <template v-for="c in item.comments" :key="c.id">
        <div v-if="editing !== c.id" class="line">
          <span class="summary" :title="c.remark" @click="edit(c)"><span class="tag">{{ c.tag || DEFAULT_TAG }}</span>{{ c.remark }}</span>
          <button type="button" class="del" title="删除这条评论" @click="remove(c)">✕</button>
        </div>
      </template>
      <FeedbackEditor v-model="draft" remark :saving="saving" @save="save" @close="editing === 'new' ? (open = false) : edit()" />
    </div>
  </el-popover>
</template>

<style scoped>
.comment-btn { flex: none; padding: 0 4px; border: 0; background: none; color: #909399; font: inherit; font-size: 12px; cursor: pointer; }
.comment-btn:hover, .comment-btn.has { color: #409eff; }
/* 没评论时不占位、看不见，只给弹层当锚点 */
.comment-btn.ghost { width: 0; padding: 0; overflow: hidden; opacity: 0; pointer-events: none; }
.box { display: flex; flex-direction: column; gap: 6px; }
.line { display: flex; align-items: center; gap: 4px; min-width: 0; }
.summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: #606266; cursor: pointer; }
.summary:hover { color: #303133; }
.tag { margin-right: 6px; color: #a8abb2; font-size: 11px; }
.tag::after { content: '·'; margin-left: 6px; }
.del { flex: none; visibility: hidden; padding: 0 4px; border: 0; background: none; color: #c0c4cc; font-size: 11px; cursor: pointer; }
.line:hover .del { visibility: visible; }
.del:hover { color: #f56c6c; }
</style>
