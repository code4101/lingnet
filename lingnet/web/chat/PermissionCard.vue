<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { MarkdownRenderer } from 'x-markdown-vue'
import { fixCjkEmphasis } from './cjkEmphasis'
import './markdown.css'

import type { PermissionAnswer, PermissionRequest } from '../api'
import { toolDetail, toolSummary } from './toolSummary'

interface Question { question: string; header?: string; multiSelect?: boolean; options?: { label: string; description?: string }[] }

const props = defineProps<{ request: PermissionRequest; busy?: boolean }>()
const emit = defineEmits<{ answer: [answer: PermissionAnswer] }>()

const questions = computed(() => props.request.tool_name === 'AskUserQuestion' && Array.isArray(props.request.input.questions)
  ? props.request.input.questions as Question[] : [])
const plan = computed(() => props.request.tool_name === 'ExitPlanMode' ? String(props.request.input.plan ?? '') : '')
const picks = reactive<Record<string, string[]>>({})
const others = reactive<Record<string, string>>({})
const reason = ref('')

function toggle(question: Question, label: string) {
  const current = picks[question.question] ?? []
  picks[question.question] = question.multiSelect
    ? (current.includes(label) ? current.filter(item => item !== label) : [...current, label])
    : [label]
}

const answered = computed(() => questions.value.every(q => (picks[q.question]?.length ?? 0) > 0 || others[q.question]?.trim()))

function submitAnswers() {
  const answers = Object.fromEntries(questions.value.map(q => [q.question, others[q.question]?.trim() || (picks[q.question] ?? []).join(', ')]))
  emit('answer', { allow: true, updated_input: { ...props.request.input, answers } })
}

function deny() {
  emit('answer', { allow: false, message: reason.value.trim() || '用户拒绝了该操作' })
}
</script>

<template>
  <div class="permission">
    <template v-if="questions.length">
      <div v-for="q in questions" :key="q.question" class="question">
        <div class="question-title"><el-tag v-if="q.header" size="small">{{ q.header }}</el-tag>{{ q.question }}</div>
        <div class="options">
          <button
            v-for="option in q.options ?? []" :key="option.label"
            class="option" :class="{ picked: picks[q.question]?.includes(option.label) }"
            @click="toggle(q, option.label)"
          >
            <strong>{{ option.label }}</strong>
            <small v-if="option.description">{{ option.description }}</small>
          </button>
        </div>
        <el-input v-model="others[q.question]" size="small" placeholder="其他（自行输入）" />
      </div>
      <div class="actions">
        <el-button size="small" :disabled="busy" @click="deny">跳过</el-button>
        <el-button size="small" type="primary" :disabled="busy || !answered" @click="submitAnswers">提交回答</el-button>
      </div>
    </template>
    <template v-else>
      <div class="title">
        <strong>{{ request.title || `Claude 想要使用 ${request.tool_name}` }}</strong>
        <span v-if="request.description" class="muted">{{ request.description }}</span>
        <span v-if="request.decision_reason" class="muted">{{ request.decision_reason }}</span>
      </div>
      <div v-if="plan" class="plan"><MarkdownRenderer class="x-md-renderer lingnet-markdown" :markdown="fixCjkEmphasis(plan)" /></div>
      <template v-else>
        <div class="summary">{{ toolSummary(request.tool_name, request.input) }}</div>
        <pre>{{ toolDetail(request.tool_name, request.input) }}</pre>
      </template>
      <div class="actions">
        <el-input v-model="reason" size="small" placeholder="拒绝理由（可选，会告诉 Claude）" class="reason" />
        <el-button size="small" type="danger" plain :disabled="busy" @click="deny">拒绝</el-button>
        <el-button size="small" type="primary" :disabled="busy" @click="emit('answer', { allow: true })">允许</el-button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.permission { border: 1px solid #f3d19e; background: #fdf6ec; border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.title { display: flex; flex-direction: column; gap: 2px; }
.muted { color: #909399; font-size: 12px; }
.summary { font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #606266; word-break: break-all; }
pre { margin: 0; max-height: 220px; overflow: auto; padding: 8px; border-radius: 6px; background: #fff; white-space: pre-wrap; word-break: break-all; font: 12px/1.5 ui-monospace, Menlo, monospace; }
.plan { max-height: 360px; overflow: auto; background: #fff; border-radius: 6px; padding: 4px 12px; }
.actions { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
.reason { max-width: 320px; }
.question { display: flex; flex-direction: column; gap: 6px; }
.question-title { display: flex; gap: 6px; align-items: center; font-weight: 600; }
.options { display: flex; flex-wrap: wrap; gap: 6px; }
.option { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 6px 10px; border: 1px solid #dcdfe6; border-radius: 6px; background: #fff; cursor: pointer; font: inherit; text-align: left; max-width: 320px; }
.option small { color: #909399; }
.option.picked { border-color: #409eff; background: #ecf5ff; }
</style>
