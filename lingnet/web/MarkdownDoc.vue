<script setup lang="ts">
import { Comment, computed, ref, useSlots, watch } from 'vue'
import { MarkdownRenderer } from 'x-markdown-vue'
import { fixCjkEmphasis } from './chat/cjkEmphasis'
import 'x-markdown-vue/style'
import './chat/markdown.css'

/** 一份 Markdown：渲染查看，可编辑时双击正文改源码，⌘S 保存、Esc 退出。开头的 --- 元信息不进渲染（标题处已显示）。
 *  save 由使用方实现（带上打开时的修改时间防覆盖），抛错就留在编辑状态。 */
const props = defineProps<{
  text: string | null
  editable: boolean
  save: (text: string) => Promise<void>
}>()

const slots = useSlots()
/** 工具栏插槽可能整段 v-if 掉，只剩注释节点；没内容就不占一行。 */
const hasToolbar = () => !!slots.toolbar?.().some(node => node.type !== Comment)

const editing = ref(false)
const draft = ref('')
const saving = ref(false)
const dirty = computed(() => editing.value && draft.value !== props.text)
const body = computed(() => (props.text ?? '').replace(/^---\n[\s\S]*?\n---\n?/, ''))

watch(() => props.text, () => { if (!dirty.value) editing.value = false })

function start() {
  if (!props.editable || props.text === null || editing.value) return
  draft.value = props.text ?? ''
  editing.value = true
}

async function submit() {
  if (!dirty.value || saving.value) return
  saving.value = true
  try {
    await props.save(draft.value)
    editing.value = false
  } catch { /* 使用方已提示 */ } finally { saving.value = false }
}

function onKey(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 's') {
    event.preventDefault()
    void submit()
  } else if (event.key === 'Escape' && !dirty.value) {
    editing.value = false
  }
}

/** 切走前确认：有没保存的修改就问一句。 */
function confirmLeave() {
  if (!dirty.value || window.confirm('有没保存的修改，放弃吗？')) {
    editing.value = false
    return true
  }
  return false
}
defineExpose({ confirmLeave, dirty })
</script>

<template>
  <div class="doc">
    <div v-if="editing || hasToolbar()" class="toolbar">
      <slot name="toolbar" />
      <span class="spacer" />
      <template v-if="editing">
        <el-button size="small" @click="editing = false">取消</el-button>
        <el-button size="small" type="primary" :loading="saving" :disabled="!dirty" @click="submit">保存</el-button>
      </template>
    </div>
    <textarea v-if="editing" v-model="draft" class="editor" spellcheck="false" @keydown="onKey" />
    <div
      v-else-if="text !== null" class="markdown" :class="{ editable }"
      :title="editable ? '双击编辑，⌘S 保存' : ''" @dblclick="start"
    ><MarkdownRenderer class="x-md-renderer lingnet-markdown" :markdown="fixCjkEmphasis(body)" /></div>
  </div>
</template>

<style scoped>
.doc { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.toolbar { flex: none; display: flex; align-items: center; gap: 6px; margin: 10px 0 8px; padding-bottom: 8px; border-bottom: 1px solid #ebeef5; }
.spacer { flex: 1; }
.markdown { flex: 1; overflow-y: auto; font-size: 14px; margin-top: 10px; padding-top: 8px; border-top: 1px solid #ebeef5; }
.toolbar + .markdown { margin-top: 0; padding-top: 0; border-top: 0; }
.editor { flex: 1; min-height: 0; width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #dcdfe6; border-radius: 6px; resize: none; outline: none; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; color: #303133; }
.editor:focus { border-color: #409eff; }
</style>
