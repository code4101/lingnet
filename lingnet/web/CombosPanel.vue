<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { errorMessage, formatTime, useApi, type ComboOption, type ComboRule, type CombosView, type Harness } from './api'

/** AI 搭配：行是模型（按家族分组），列是本机的 harness；每格是这个模型在这个 harness 下按顺序用的来源渠道，留空即不提供；
 *  每列有一格高亮，是这个 harness 默认用的模型。渠道 = CodeYun 上的 API Key，或 harness 自带的官方账号。 */
const api = useApi()
const view = ref<CombosView>()
const loading = ref(false)
const trying = ref(new Set<string>())
const adding = ref('')
const dragging = ref<{ cell: string; index: number }>()
const ruleForm = reactive({ provider: '', resource: '', harness: '', model: '', note: '' })

const PROTOCOL: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini' }
const ACCOUNT = 'account'

async function load() {
  loading.value = true
  try { view.value = await api.combos() } catch (error) { ElMessage.error(errorMessage(error)) } finally { loading.value = false }
}
onMounted(load)

// 本机没装的 harness 不显示
const harnesses = computed(() => (view.value?.harnesses ?? []).filter(h => h.installed))
const resources = computed(() => view.value?.resources ?? [])
/** 模型家族：按名字前缀归，认不出的取第一段。 */
const FAMILIES: [RegExp, string][] = [
  [/^claude/, 'Claude'], [/^(gpt|o\d|codex|chatgpt)/, 'GPT'], [/^(qwen|qwq)/, 'Qwen'], [/^(gemini|gemma)/, 'Gemini'],
  [/^deepseek/, 'DeepSeek'], [/^(glm|chatglm)/, 'GLM'], [/^(kimi|moonshot)/, 'Kimi'], [/^(minimax|abab)/, 'MiniMax'],
  [/^grok/, 'Grok'], [/^doubao/, '豆包'], [/^llama/, 'Llama'], [/^mistral/, 'Mistral'],
]
function familyOf(model: string) {
  const name = model.toLowerCase().split('/').pop() ?? ''
  const hit = FAMILIES.find(([re]) => re.test(name))
  if (hit) return hit[1]
  const head = name.split(/[-_:.\d]/)[0] || name
  return head.charAt(0).toUpperCase() + head.slice(1)
}
function groupByFamily(models: string[]) {
  const map = new Map<string, string[]>()
  for (const m of [...models].sort()) {
    const f = familyOf(m)
    if (!map.has(f)) map.set(f, [])
    map.get(f)!.push(m)
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([family, items]) => ({ family, items }))
}
const FAMILY = '@'
const isFamily = (key: string) => key.startsWith(FAMILY)
/** 每个家族一组：先是家族行（键 @家族，全族共用），再是单配的模型行。 */
const rows = computed(() => {
  const groups = groupByFamily(Object.keys(view.value?.routes ?? {}).filter(k => !isFamily(k)))
  for (const f of view.value?.families ?? []) {
    if (!groups.some(g => g.family === f)) groups.push({ family: f, items: [] })
  }
  return groups.sort((a, b) => a.family.localeCompare(b.family))
})
/** 可加的：没显示的家族（整族一行），以及要单配的具体模型。 */
const addable = computed(() => groupByFamily((view.value?.models ?? []).filter(m => !view.value?.routes[m]))
  .map(g => ({ ...g, whole: !view.value?.families.includes(g.family) })))
const providers = computed(() => [...new Map(resources.value.map(r => [r.provider, r.provider_label])).entries()])

const cellOf = (model: string, h: Harness) => view.value?.routes[model]?.cells[h.id] ?? []
/** 模型那格空着时沿用的家族渠道（只留提供这个模型的）。 */
const inheritedOf = (model: string, h: Harness) => isFamily(model) || cellOf(model, h).length ? []
  : (view.value?.routes[FAMILY + familyOf(model)]?.cells[h.id] ?? []).filter(id => optionsOf(model, h).some(o => o.resource === id))
const shownOf = (model: string, h: Harness) => cellOf(model, h).length ? cellOf(model, h) : inheritedOf(model, h)
/** 这个 harness 配了渠道的模型，可选作默认。 */
const servedBy = (h: Harness) => view.value?.served[h.id] ?? []
const optionsOf = (model: string, h: Harness): ComboOption[] => view.value?.options[model]?.[h.id] ?? []
/** 编辑框里的顺序：已选的按格子顺序在前，其余候选在后。 */
const editorRows = (model: string, h: Harness) => {
  const chosen = cellOf(model, h)
  const opts = optionsOf(model, h)
  return [...chosen.map(id => opts.find(o => o.resource === id) ?? { resource: id, status: 'missing' as const }),
    ...opts.filter(o => !chosen.includes(o.resource))]
}
function channelLabel(id: string, h: Harness) {
  if (id === ACCOUNT) return h.account?.label ?? '自带账号'
  return resources.value.find(r => r.id === id)?.label ?? id
}
function optionNote(o: ComboOption, h: Harness) {
  if (o.status === 'blocked') return `黑名单${o.rule?.note ? '：' + o.rule.note : ''}`
  if (o.status === 'no-protocol') return `${h.label} 只说 ${h.protocols.map(p => PROTOCOL[p]).join('、')}`
  if (o.status === 'missing') return '渠道已不存在'
  if (o.resource === ACCOUNT) return '官方登录，用日常配置'
  return ''
}
const tryKey = (model: string, h: Harness, id: string) => `${model}|${h.id}|${id}`
const lastTry = (model: string, h: Harness, id: string) => view.value?.tries[tryKey(model, h, id)]

async function saveRoute(model: string, cells: Record<string, string[]>) {
  const route = view.value?.routes[model] ?? { cells: {} }
  route.cells = Object.fromEntries(Object.entries(cells).filter(([, v]) => v.length))
  try { await api.saveRoute(model, route) } catch (error) { ElMessage.error(errorMessage(error)) }
  await load()
}
const setCell = (model: string, h: Harness, ids: string[]) => saveRoute(model, { ...view.value?.routes[model]?.cells, [h.id]: ids })
function toggleChannel(model: string, h: Harness, id: string) {
  const ids = cellOf(model, h)
  void setCell(model, h, ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id])
}
function dropOn(model: string, h: Harness, index: number) {
  const from = dragging.value
  dragging.value = undefined
  if (!from || from.cell !== `${model}|${h.id}` || from.index === index) return
  const ids = [...cellOf(model, h)]
  const [moved] = ids.splice(from.index, 1)
  if (moved) ids.splice(index, 0, moved)
  void setCell(model, h, ids)
}
function makeDefault(model: string, h: Harness) {
  if (view.value?.defaults[h.id] === model) return
  api.setComboDefault(h.id, model).then(load, error => ElMessage.error(errorMessage(error)))
}

async function addRow(model: string) {
  adding.value = ''
  if (!model) return
  try { await api.saveRoute(model, { cells: {} }); await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}
async function removeRow(model: string) {
  try {
    await ElMessageBox.confirm(isFamily(model) ? `清空 ${model.slice(1)} 家族行的配置？` : `去掉 ${model} 这一行？之后沿用家族配置`,
      '去掉', { confirmButtonText: '去掉' })
  } catch { return }
  try { await api.deleteRoute(model); await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function tryChannel(model: string, h: Harness, id: string) {
  const key = tryKey(model, h, id)
  trying.value = new Set([...trying.value, key])
  try {
    const result = await api.tryCombo(model, h.id, id)
    if (result.ok) ElMessage.success(`${h.label} + ${channelLabel(id, h)} 能用，${result.seconds} 秒`)
    else ElMessage.error(`不能用：${result.detail.slice(0, 200)}`)
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally {
    const next = new Set(trying.value); next.delete(key); trying.value = next
  }
}
async function copyCommand(model: string, h: Harness) {
  try {
    await navigator.clipboard.writeText(`${view.value?.cli} combo run ${model} --harness ${h.id}${h.group === 'api' ? ' -- <你的命令>' : ''}`)
    ElMessage.success('启动命令已复制')
  } catch { ElMessage.error('复制失败') }
}

// ---------- 黑名单 ----------

const allRules = computed(() => [
  ...(view.value?.rules.shared ?? []).map(r => ({ ...r, scope: view.value?.rules.local_is_shared ? 'local' : 'shared' })),
  ...(view.value?.rules.local ?? []).map(r => ({ ...r, scope: 'local' })),
])
const scopeLabel = (scope: string) => scope === 'shared' || view.value?.rules.local_is_shared ? '全网' : '本机'
async function addRule() {
  try {
    await api.addComboRule({ ...ruleForm })
    Object.assign(ruleForm, { provider: '', resource: '', harness: '', model: '', note: '' })
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
async function deleteRule(rule: ComboRule) {
  try { await api.deleteComboRule(rule.id); await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}
const harnessLabel = (id: string) => harnesses.value.find(h => h.id === id)?.label ?? id
const resourceLabel = (id: string) => resources.value.find(r => r.id === id)?.label ?? id
const providerLabel = (id: string) => providers.value.find(([p]) => p === id)?.[1] ?? id
function ruleText(r: ComboRule) {
  return [r.provider && providerLabel(r.provider), r.resource && resourceLabel(r.resource), r.model && `模型 ${r.model}`]
    .filter(Boolean).join(' · ') || '任意渠道'
}
</script>

<template>
  <div class="combos" v-loading="loading && !view">
    <p v-for="e in view?.errors ?? []" :key="e" class="error">{{ e }}</p>

    <section class="card">
      <header>
        <h3>搭配</h3>
        <span class="muted">格子里是按顺序用的来源渠道，留空即不提供</span>
      </header>
      <div class="matrix" :style="{ gridTemplateColumns: `max-content repeat(${harnesses.length}, minmax(130px, max-content))` }">
        <div class="corner" />
        <div v-for="h in harnesses" :key="h.id" class="col" :title="[h.path, h.protocols.map(p => PROTOCOL[p]).join(' / ')].filter(Boolean).join('\n')">
          <b>{{ h.label }}</b>
          <span v-if="h.group !== 'api'" class="muted">{{ h.version || '已装' }}</span>
        </div>
        <div class="model-row default-head" title="调用时没指定模型就用它">默认模型</div>
        <div v-for="h in harnesses" :key="h.id" class="default-cell">
          <el-dropdown v-if="servedBy(h).length" trigger="click" @command="(m: string) => makeDefault(m, h)">
            <span class="default">{{ view?.defaults[h.id] }} ▾</span>
            <template #dropdown>
              <el-dropdown-menu>
                <template v-for="(g, i) in groupByFamily(servedBy(h))" :key="g.family">
                  <div class="menu-family" :class="{ divided: i > 0 }">{{ g.family }}</div>
                  <el-dropdown-item v-for="m in g.items" :key="m" :command="m" :class="{ picked: m === view?.defaults[h.id] }">{{ m }}</el-dropdown-item>
                </template>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
        <template v-for="g in rows" :key="g.family">
          <template v-for="m in [FAMILY + g.family, ...g.items]" :key="m">
          <div class="model-row" :class="{ family: isFamily(m) }" :title="isFamily(m) ? `${g.family} 全族共用；族里模型没单配的格子沿用这一行` : ''">
            <span>{{ isFamily(m) ? g.family : m }}</span>
            <button v-if="!isFamily(m) || view?.routes[m]" class="x" :title="isFamily(m) ? '清空家族配置' : '去掉这一行'" @click="removeRow(m)">×</button>
          </div>
          <el-popover v-for="h in harnesses" :key="h.id" trigger="click" placement="bottom-start" width="auto">
            <template #reference>
              <div class="cell" :class="{ absent: !h.installed, empty: !shownOf(m, h).length, inherited: inheritedOf(m, h).length, family: isFamily(m) }">
                <ol v-if="shownOf(m, h).length">
                  <li v-for="id in shownOf(m, h)" :key="id">{{ channelLabel(id, h) }}</li>
                </ol>
                <span v-else-if="optionsOf(m, h).some(o => o.status === 'ok')" class="plus">+</span>
              </div>
            </template>
            <div class="editor">
              <div class="editor-head"><b>{{ isFamily(m) ? `${g.family} 全族` : m }}</b> · {{ h.label }}<span class="muted">勾选提供，拖动排顺序，排第一的先用{{ inheritedOf(m, h).length ? `；不勾就沿用 ${g.family} 家族` : '' }}</span></div>
              <p v-if="!editorRows(m, h).length" class="muted">没有渠道提供这个模型</p>
              <div class="opts">
              <div v-for="(o, i) in editorRows(m, h)" :key="o.resource" class="opt"
                   :class="{ off: o.status !== 'ok' && !cellOf(m, h).includes(o.resource) }"
                   :draggable="cellOf(m, h).includes(o.resource)"
                   @dragstart="dragging = { cell: `${m}|${h.id}`, index: i }" @dragover.prevent @drop="dropOn(m, h, i)">
                <el-checkbox :model-value="cellOf(m, h).includes(o.resource)" :disabled="o.status !== 'ok' && !cellOf(m, h).includes(o.resource)"
                             @change="toggleChannel(m, h, o.resource)" />
                <span class="grip">{{ cellOf(m, h).includes(o.resource) ? i + 1 : '' }}</span>
                <span class="name">{{ channelLabel(o.resource, h) }}</span>
                <span class="muted">{{ optionNote(o, h) }}</span>
                <span v-if="lastTry(m, h, o.resource)" :class="lastTry(m, h, o.resource)!.ok ? 'good' : 'bad'"
                      :title="lastTry(m, h, o.resource)!.detail">
                  {{ lastTry(m, h, o.resource)!.ok ? `能用 ${lastTry(m, h, o.resource)!.seconds}s` : '失败' }}
                  · {{ formatTime(lastTry(m, h, o.resource)!.at) }}
                </span>
                <span v-else />
                <el-button v-if="!isFamily(m) && cellOf(m, h).includes(o.resource)" size="small" text :disabled="!h.installed"
                           :loading="trying.has(tryKey(m, h, o.resource))" @click="tryChannel(m, h, o.resource)">试跑</el-button>
                <span v-else />
              </div>
              </div>
              <el-button v-if="!isFamily(m) && cellOf(m, h).length" size="small" text class="copy" @click="copyCommand(m, h)">复制启动命令</el-button>
            </div>
          </el-popover>
          </template>
        </template>
        <div class="add-row">
          <el-select v-model="adding" placeholder="+ 家族或单配模型" size="small" filterable allow-create class="w-m" @change="addRow">
            <el-option-group v-for="g in addable" :key="g.family" :label="g.family">
              <el-option v-if="g.whole" :label="`${g.family} 全族`" :value="FAMILY + g.family" />
              <el-option v-for="m in g.items" :key="m" :label="m" :value="m" />
            </el-option-group>
          </el-select>
        </div>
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
          <span class="ops"><el-button v-if="r.scope === 'local'" size="small" text type="danger" @click="deleteRule(r)">删除</el-button></span>
        </div>
      </div>
      <div class="add">
        <el-select v-model="ruleForm.provider" placeholder="供应商" size="small" clearable class="w-h">
          <el-option v-for="[id, label] in providers" :key="id" :label="label" :value="id" />
        </el-select>
        <el-select v-model="ruleForm.resource" placeholder="渠道" size="small" clearable class="w-r">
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
.col { display: flex; flex-direction: column; gap: 1px; padding: 4px 10px 8px; }
.col.absent { opacity: .45; }
.model-row:not(.family) { padding-left: 26px; }
.model-row.default-head { padding-left: 12px; }
.model-row.family, .cell.family { background: #fafbfc; font-weight: 600; border-top: 1px solid #ebeef5; }
.cell.family ol { font-weight: 400; }
.cell.inherited ol { color: #c0c4cc; }
.model-row { display: flex; align-items: center; gap: 4px; padding: 6px 16px 6px 12px; }
.x { visibility: hidden; border: 0; background: none; color: #c0c4cc; cursor: pointer; font-size: 14px; padding: 0 2px; }
.model-row:hover .x { visibility: visible; }
.x:hover { color: #f56c6c; }
.add-row { grid-column: 1 / -1; padding: 8px 0 0; border-bottom: 0 !important; }
.cell { position: relative; padding: 6px 22px 6px 10px; cursor: pointer; border-left: 1px solid #f5f6f8; }
.cell:hover { background: #f5f7fa; }
.cell.absent { opacity: .45; }
.cell ol { margin: 0; padding-left: 16px; font-size: 12px; line-height: 1.6; white-space: nowrap; }
.plus { color: #c0c4cc; }
/* 加号只在悬停到格子时出现；触屏没有悬停，照常显示 */
@media (hover: hover) { .cell .plus { visibility: hidden; } .cell:hover .plus { visibility: visible; } }
.default-cell { display: flex; align-items: center; padding: 6px 10px; border-left: 1px solid #f5f6f8; }
.default { font-size: 12px; color: #409eff; cursor: pointer; white-space: nowrap; }
:global(.el-dropdown-menu__item.picked) { color: #409eff; }
/* 默认模型下拉按家族分组，组名样式同 el-select 的分组标题 */
.menu-family { padding: 6px 16px 2px; color: #909399; font-size: 12px; line-height: 20px; }
.menu-family.divided { margin-top: 4px; border-top: 1px solid #ebeef5; padding-top: 8px; }
.editor { display: flex; flex-direction: column; gap: 2px; font-size: 13px; }
.editor-head { display: flex; gap: 8px; align-items: baseline; margin-bottom: 4px; }
.opts { display: grid; grid-template-columns: max-content 14px repeat(4, max-content); justify-content: start; column-gap: 8px; }
.opt { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; padding: 1px 0; }
.copy { align-self: flex-start; margin-top: 4px; }
.opt[draggable="true"] { cursor: grab; }
.opt.off { opacity: .5; }
.grip { color: #909399; font-size: 12px; }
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
