<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, type FeedbackInput } from '../api'
import { useCategories } from './feedback'

/** 反馈的类别、评论、期望做法；消息下的评论框和评论收藏页共用。都不必填。 */
const draft = defineModel<FeedbackInput>({ required: true })
defineProps<{ saving?: boolean }>()
const emit = defineEmits<{ save: []; close: [] }>()
const { categories, add } = useCategories()

const choices = computed(() => categories.value.filter(c => !c.archived || draft.value.categories.includes(c.key)))
const adding = ref(false), newLabel = ref('')
const labelInput = ref<HTMLInputElement>()

function toggle(key: string) {
  const list = draft.value.categories
  draft.value = { ...draft.value, categories: list.includes(key) ? list.filter(k => k !== key) : [...list, key] }
}
async function startAdding() {
  adding.value = true
  newLabel.value = ''
  await nextTick()
  labelInput.value?.focus()
}
async function addCategory() {
  const label = newLabel.value.trim()
  if (!adding.value) return
  adding.value = false
  if (!label) return
  try {
    const created = await add(label)
    if (!draft.value.categories.includes(created.key)) draft.value = { ...draft.value, categories: [...draft.value.categories, created.key] }
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
</script>

<template>
  <div class="feedback-editor">
    <div class="chips">
      <button
        v-for="c in choices" :key="c.key" class="chip" :class="{ picked: draft.categories.includes(c.key) }"
        :title="c.description" @click="toggle(c.key)"
      >{{ c.label }}</button>
      <input
        v-if="adding" ref="labelInput" v-model="newLabel" class="chip-input" maxlength="40" placeholder="新类别，回车添加"
        @keydown.enter.prevent="addCategory" @keydown.esc="adding = false" @blur="addCategory"
      />
      <button v-else class="chip add" title="新类别" @click="startAdding">＋</button>
    </div>
    <el-input v-model="draft.comment" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" placeholder="哪里不好" />
    <el-input v-model="draft.expected" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" placeholder="应该怎么做" />
    <div class="actions">
      <el-button size="small" text @click="emit('close')">收起</el-button>
      <el-button size="small" type="primary" :loading="saving" @click="emit('save')">保存</el-button>
    </div>
  </div>
</template>

<style scoped>
.feedback-editor { display: flex; flex-direction: column; gap: 6px; width: min(560px, 100%); padding: 8px; border: 1px solid #ebeef5; border-radius: 8px; background: #fafbfc; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.chip { padding: 1px 8px; border: 1px solid #dcdfe6; border-radius: 10px; background: #fff; color: #606266; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.chip:hover { border-color: #c0c4cc; }
.chip.picked { border-color: #f56c6c; background: #fef0f0; color: #f56c6c; }
.chip.add { color: #909399; }
.chip-input { width: 140px; padding: 1px 8px; border: 1px solid #409eff; border-radius: 10px; font: inherit; font-size: 12px; line-height: 18px; outline: none; }
.actions { display: flex; justify-content: flex-end; }
</style>
