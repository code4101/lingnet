<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { errorMessage, formatTime, useApi, type Combo, type ComboCheck, type ComboResource, type ComboRule, type CombosView, type Harness } from './api'

/** AI 搭配：行是供应商和它名下的 API 资源，列是本机的 harness；点格子禁用 / 解禁这个搭配。 */
const api = useApi()
const view = ref<CombosView>()
const loading = ref(false)
const trying = ref(new Set<string>())
const form = reactive({ harness: '', resource: '', model: '', saving: false })
const ruleForm = reactive({ provider: '', resource: '', harness: '', model: '', note: '' })

const PROTOCOL: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini' }

async function load() {
  loading.value = true
  try { view.value = await api.combos() } catch (error) { ElMessage.error(errorMessage(error)) } finally { loading.value = false }
}
onMounted(load)

const harnesses = computed(() => view.value?.harnesses ?? [])
const resources = computed(() => view.value?.resources ?? [])
const providers = computed(() => {
  const map = new Map<string, { id: string; label: string; items: ComboResource[] }>()
  for (const r of resources.value) {
    if (!map.has(r.provider)) map.set(r.provider, { id: r.provider, label: r.provider_label, items: [] })
    map.get(r.provider)!.items.push(r)
  }
  return [...map.values()]
})
const allRules = computed(() => [
  ...(view.value?.rules.shared ?? []).map(r => ({ ...r, scope: view.value?.rules.local_is_shared ? 'local' : 'shared' })),
  ...(view.value?.rules.local ?? []).map(r => ({ ...r, scope: 'local' })),
])
const editable = (rule: ComboRule) => allRules.value.some(r => r.id === rule.id && r.scope === 'local')
const scopeLabel = (scope: string) => scope === 'shared' || view.value?.rules.local_is_shared ? '全网' : '本机'

const cell = (r: ComboResource, h: Harness): ComboCheck => view.value?.cells[`${r.id}|${h.id}`] ?? { status: 'no-protocol' }
const comboCount = (r: ComboResource, h: Harness) => (view.value?.combos ?? []).filter(c => c.resource === r.id && c.harness === h.id).length
/** 供应商整行的规则：只限定供应商和 harness 的那条。 */
const providerRule = (pid: string, h: Harness) => allRules.value.find(r => r.provider === pid && r.harness === h.id && !r.resource && !r.model)
const exactRule = (r: ComboResource, h: Harness) => allRules.value.find(x => x.resource === r.id && x.harness === h.id && !x.model && !x.provider)

function cellTitle(c: ComboCheck, h: Harness) {
  if (c.status === 'ok') return `可用，走 ${PROTOCOL[c.protocol!] ?? c.protocol} 协议。点一下禁用`
  if (c.status === 'blocked') return `黑名单${c.rule?.note ? `：${c.rule.note}` : ''}`
  return `${h.label} 只说 ${h.protocols.map(p => PROTOCOL[p]).join('、')} 协议，这个资源没有`
}

async function askNote(what: string) {
  try {
    const { value } = await ElMessageBox.prompt(`禁用 ${what}。原因（可不写）`, '加入黑名单', { inputValue: '', confirmButtonText: '禁用' })
    return value ?? ''
  } catch { return null }
}

async function toggle(rule: ComboRule | undefined, create: Partial<ComboRule>, what: string) {
  try {
    if (rule) {
      if (!editable(rule)) return ElMessage.info(`这条是全网规则，到 ${view.value?.source} 的灵网改`)
      await api.deleteComboRule(rule.id)
    } else {
      const note = await askNote(what)
      if (note === null) return
      await api.addComboRule({ ...create, note })
    }
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

function clickCell(r: ComboResource, h: Harness) {
  const c = cell(r, h)
  if (c.status === 'no-protocol') return
  if (c.status === 'blocked') {
    const exact = exactRule(r, h)
    if (exact) return toggle(exact, {}, '')
    return ElMessage.info(`被规则禁用${c.rule?.note ? `：${c.rule.note}` : ''}，在下方黑名单里删`)
  }
  void toggle(undefined, { resource: r.id, harness: h.id }, `${r.label} + ${h.label}`)
}

async function addRule() {
  try {
    await api.addComboRule({ ...ruleForm })
    Object.assign(ruleForm, { provider: '', resource: '', harness: '', model: '', note: '' })
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

// ---------- 搭配 ----------

const usableResources = computed(() => resources.value.filter(r => form.harness && cell(r, harnesses.value.find(h => h.id === form.harness)!).status === 'ok'))
const models = computed(() => resources.value.find(r => r.id === form.resource)?.models ?? [])
function pickResource() {
  const r = resources.value.find(x => x.id === form.resource)
  form.model = r?.default_model && r.models.includes(r.default_model) ? r.default_model : (r?.models[0] ?? '')
}
async function saveCombo() {
  form.saving = true
  try {
    await api.saveCombo({ harness: form.harness, resource: form.resource, model: form.model })
    form.resource = ''; form.model = ''
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { form.saving = false }
}
async function removeCombo(c: Combo) {
  try { await api.deleteCombo(c.id); await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}
async function tryCombo(c: Combo) {
  trying.value = new Set([...trying.value, c.id])
  try {
    const result = await api.tryCombo(c.id)
    if (result.ok) ElMessage.success(`${c.name} 能用，${result.seconds} 秒`)
    else ElMessage.error(`${c.name} 不能用：${result.detail.slice(0, 200)}`)
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally {
    const next = new Set(trying.value); next.delete(c.id); trying.value = next
  }
}
async function copyCommand(c: Combo) {
  try {
    await navigator.clipboard.writeText(`${view.value?.cli} combo run ${c.id}`)
    ElMessage.success('启动命令已复制')
  } catch { ElMessage.error('复制失败') }
}
/** 自己起了名的搭配才另写组成；默认名本身就是组成。 */
function comboDesc(c: Combo) {
  const parts = `${harnessLabel(c.harness)} + ${resourceLabel(c.resource)} + ${c.model}`
  return c.name === parts ? '' : parts
}
const harnessLabel = (id: string) => harnesses.value.find(h => h.id === id)?.label ?? id
const resourceLabel = (id: string) => resources.value.find(r => r.id === id)?.label ?? id
const providerLabel = (id: string) => providers.value.find(p => p.id === id)?.label ?? id
function ruleText(r: ComboRule) {
  return [r.provider && providerLabel(r.provider), r.resource && resourceLabel(r.resource), r.model && `模型 ${r.model}`]
    .filter(Boolean).join(' · ') || '任意资源'
}
</script>

<template>
  <div class="combos" v-loading="loading && !view">
    <p v-for="e in view?.errors ?? []" :key="e" class="error">{{ e }}</p>

    <section class="card">
      <header>
        <h3>搭配矩阵</h3>
        <span v-if="view?.source" class="muted">API 资源来自 {{ view.source }}，harness 是本机装的</span>
      </header>
      <div class="matrix" :style="{ gridTemplateColumns: `max-content repeat(${harnesses.length}, minmax(76px, max-content))` }">
        <div class="corner" />
        <div v-for="h in harnesses" :key="h.id" class="col" :class="{ absent: !h.installed }"
             :title="h.installed ? h.path : '本机没装'">
          <b>{{ h.label }}</b>
          <span class="muted">{{ h.installed ? (h.version || '已装') : '未装' }}</span>
          <span class="protocols">{{ h.protocols.map(p => PROTOCOL[p]).join(' / ') }}</span>
        </div>
        <template v-for="p in providers" :key="p.id">
          <div class="provider">{{ p.label }}</div>
          <button v-for="h in harnesses" :key="h.id" class="pcell" :class="{ blocked: providerRule(p.id, h) }"
                  :title="providerRule(p.id, h) ? `整个供应商禁用${providerRule(p.id, h)!.note ? '：' + providerRule(p.id, h)!.note : ''}，点一下解禁` : `点一下禁用 ${p.label} 全部资源 + ${h.label}`"
                  @click="toggle(providerRule(p.id, h), { provider: p.id, harness: h.id }, `${p.label} 全部资源 + ${h.label}`)">
            {{ providerRule(p.id, h) ? '整组禁用' : '' }}
          </button>
          <template v-for="r in p.items" :key="r.id">
            <div class="resource" :title="`${r.id}　Key ${r.key_hint}　${r.models.length} 个模型`">
              <span>{{ r.label }}</span>
              <span class="muted">{{ r.protocols.map(x => PROTOCOL[x]).join(' / ') }}</span>
            </div>
            <button v-for="h in harnesses" :key="h.id" class="cell" :class="[cell(r, h).status, { absent: !h.installed }]"
                    :title="cellTitle(cell(r, h), h)" @click="clickCell(r, h)">
              <template v-if="cell(r, h).status === 'ok'">✓<sup v-if="comboCount(r, h)">{{ comboCount(r, h) }}</sup></template>
              <template v-else-if="cell(r, h).status === 'blocked'">⊘</template>
              <template v-else>·</template>
            </button>
          </template>
        </template>
      </div>
    </section>

    <section class="card">
      <header><h3>搭配</h3><span class="muted">独立配置目录启动，不影响官方客户端的登录和会话</span></header>
      <div v-if="view?.combos.length" class="list">
        <div v-for="c in view.combos" :key="c.id" class="row">
          <span class="name">{{ c.name }}</span>
          <span class="muted">{{ comboDesc(c) }}</span>
          <span v-if="c.check.status !== 'ok'" class="bad">{{ c.check.status === 'blocked' ? '已被黑名单禁用' : '现在不可用' }}</span>
          <span v-else-if="c.last_try" :class="c.last_try.ok ? 'good' : 'bad'" :title="c.last_try.detail">
            {{ c.last_try.ok ? `实测能用 ${c.last_try.seconds} 秒` : '实测失败' }} · {{ formatTime(c.last_try.at) }}
          </span>
          <span v-else class="muted">没试跑过</span>
          <span class="ops">
            <el-button size="small" text :loading="trying.has(c.id)" :disabled="c.check.status !== 'ok'" @click="tryCombo(c)">试跑</el-button>
            <el-button size="small" text title="复制在终端里启动这个搭配的命令" @click="copyCommand(c)">复制启动命令</el-button>
            <el-button size="small" text type="danger" @click="removeCombo(c)">删除</el-button>
          </span>
        </div>
      </div>
      <div class="add">
        <el-select v-model="form.harness" placeholder="harness" size="small" class="w-h" @change="form.resource = ''; form.model = ''">
          <el-option v-for="h in harnesses" :key="h.id" :label="h.label" :value="h.id" :disabled="!h.installed" />
        </el-select>
        <el-select v-model="form.resource" placeholder="API 资源" size="small" class="w-r" :disabled="!form.harness" @change="pickResource">
          <el-option v-for="r in usableResources" :key="r.id" :label="r.label" :value="r.id" />
        </el-select>
        <el-select v-model="form.model" placeholder="模型" size="small" filterable allow-create class="w-m" :disabled="!form.resource">
          <el-option v-for="m in models" :key="m" :label="m" :value="m" />
        </el-select>
        <el-button size="small" type="primary" :disabled="!form.model" :loading="form.saving" @click="saveCombo">保存搭配</el-button>
      </div>
    </section>

    <section class="card">
      <header>
        <h3>黑名单</h3>
        <span class="muted">{{ view?.rules.local_is_shared ? '本机是资源宿主，这里的规则各设备共用' : `全网规则在 ${view?.source} 上改，本机规则只管这台设备` }}</span>
      </header>
      <div v-if="allRules.length" class="list">
        <div v-for="r in allRules" :key="r.id" class="row">
          <span class="scope" :class="r.scope">{{ scopeLabel(r.scope) }}</span>
          <span class="name">{{ ruleText(r) }} ✕ {{ r.harness ? harnessLabel(r.harness) : '任意 harness' }}</span>
          <span class="muted">{{ r.note }}</span>
          <span class="ops"><el-button v-if="r.scope === 'local'" size="small" text type="danger" @click="toggle(r, {}, '')">删除</el-button></span>
        </div>
      </div>
      <div class="add">
        <el-select v-model="ruleForm.provider" placeholder="供应商" size="small" clearable class="w-h">
          <el-option v-for="p in providers" :key="p.id" :label="p.label" :value="p.id" />
        </el-select>
        <el-select v-model="ruleForm.resource" placeholder="API 资源" size="small" clearable class="w-r">
          <el-option v-for="r in resources" :key="r.id" :label="r.label" :value="r.id" />
        </el-select>
        <el-input v-model="ruleForm.model" placeholder="模型，可写 qwen*" size="small" class="w-h" />
        <el-select v-model="ruleForm.harness" placeholder="harness" size="small" clearable class="w-h">
          <el-option v-for="h in harnesses" :key="h.id" :label="h.label" :value="h.id" />
        </el-select>
        <el-input v-model="ruleForm.note" placeholder="原因" size="small" class="w-r" />
        <el-button size="small" :disabled="!(ruleForm.provider || ruleForm.resource || ruleForm.model || ruleForm.harness)" @click="addRule">加入黑名单</el-button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.combos { display: flex; flex-direction: column; gap: 16px; width: fit-content; max-width: min(100%, 1100px); box-sizing: border-box; margin: 0; padding: 16px; overflow-y: auto; }
.card { box-sizing: border-box; background: #fff; border: 1px solid #ebeef5; border-radius: 10px; padding: 14px 18px; }
.card header { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.card h3 { margin: 0; font-size: 15px; }
.muted { color: #909399; font-size: 12px; }
.error { margin: 0; color: #f56c6c; font-size: 13px; }
.good { color: #67c23a; font-size: 12px; }
.bad { color: #f56c6c; font-size: 12px; }
.matrix { display: grid; align-items: stretch; overflow-x: auto; font-size: 13px; }
.matrix > * { border-bottom: 1px solid #f0f2f5; }
.col { display: flex; flex-direction: column; align-items: center; gap: 1px; padding: 4px 10px 8px; text-align: center; }
.col.absent { opacity: .45; }
.protocols { font-size: 11px; color: #a8abb2; }
.provider { padding: 8px 16px 4px 0; font-weight: 600; background: #fafbfc; }
.pcell { border: 0; border-bottom: 1px solid #f0f2f5; background: #fafbfc; font-size: 11px; color: #f56c6c; cursor: pointer; }
.pcell:hover { background: #fef0f0; }
.resource { display: flex; flex-direction: column; padding: 5px 16px 5px 14px; }
.cell { border: 0; border-bottom: 1px solid #f0f2f5; background: none; font-size: 14px; cursor: pointer; }
.cell.ok { color: #67c23a; }
.cell.ok:hover { background: #f0f9eb; }
.cell.blocked { color: #f56c6c; background: #fef6f6; }
.cell.no-protocol { color: #dcdfe6; cursor: default; }
.cell.absent { opacity: .45; }
.cell sup { font-size: 10px; color: #409eff; margin-left: 1px; }
.list { display: grid; grid-template-columns: max-content max-content minmax(0, 1fr) max-content; align-items: center; column-gap: 14px; margin-bottom: 10px; }
.row { display: contents; }
.row > * { padding: 5px 0; border-top: 1px solid #f0f2f5; font-size: 13px; white-space: nowrap; }
.row:first-child > * { border-top: 0; }
.ops { white-space: nowrap; }
.scope { font-size: 12px; color: #909399; }
.scope.shared { color: #409eff; }
.add { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.w-h { width: 130px; }
.w-r { width: 180px; }
.w-m { width: 220px; }
@media (max-width: 640px) {
  .combos { padding: 12px; }
  .list { display: block; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; padding: 6px 0; border-top: 1px solid #f0f2f5; }
  .row > * { padding: 0; border-top: 0; }
}
</style>
