<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { errorMessage, formatTime, useApi, type ComboApp, type ComboOption, type ComboResource, type CombosView, type Harness } from './api'
import { openKey, publicKey, sealKey } from './keywire'

/** AI 搭配：行是模型（按家族分组），列是本机的 harness；每格是这个模型在这个 harness 下按顺序用的供应，留空即不提供；
 *  每列有一格高亮，是这个 harness 默认用的模型。供应 = CodeYun 上的 API Key，或 harness 自带的官方账号。 */
const api = useApi()
const view = ref<CombosView>()
const loading = ref(false)
const trying = ref(new Set<string>())
const adding = ref('')
const dragging = ref<{ cell: string; index: number }>()

const PROTOCOL: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini' }

async function load() {
  loading.value = true
  try { view.value = await api.combos() } catch (error) { ElMessage.error(errorMessage(error)) } finally { loading.value = false }
}
onMounted(load)

// ---------- 拖动排行列：顺序存在 combos.json 的 layout，没排过的按原顺序跟在后面 ----------
function ordered<T>(name: string, items: T[], idOf: (x: T) => string): T[] {
  const order = view.value?.layout?.[name] ?? []
  const rank = (x: T) => { const i = order.indexOf(idOf(x)); return i < 0 ? order.length : i }
  return items.map((x, i) => [x, i] as const).sort(([a, i], [b, j]) => rank(a) - rank(b) || i - j).map(([x]) => x)
}
const moving = ref<{ name: string; id: string }>()
const overId = ref('')
function dragStart(event: DragEvent, name: string, id: string) {
  moving.value = { name, id }
  event.dataTransfer?.setData('text/plain', id)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
const dragOver = (name: string, id: string) => { if (moving.value?.name === name) overId.value = id }
/** 拖到 target 上：放到它前面；ids 是这一组当前的显示顺序。 */
async function dropAt(name: string, target: string, ids: string[]) {
  const from = moving.value
  moving.value = undefined
  overId.value = ''
  if (!from || from.name !== name || from.id === target || !ids.includes(target) || !ids.includes(from.id)) return
  const next = ids.filter(id => id !== from.id)
  next.splice(next.indexOf(target) + (ids.indexOf(from.id) < ids.indexOf(target) ? 1 : 0), 0, from.id)
  if (name === 'providers' || name === 'channels') return reorderChannels(name, next)
  const rest = (view.value?.layout?.[name] ?? []).filter(id => !next.includes(id))
  const order = [...next, ...rest]
  if (view.value) view.value.layout = { ...view.value.layout, [name]: order }
  try { await api.setComboLayout(name, order) } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 供应拖完：按新顺序排出全部供应 id，写回资源宿主再取回 */
async function reorderChannels(name: string, next: string[]) {
  const tree = resourceTree.value
  const groups = name === 'providers' ? next.map(id => tree.find(p => p.id === id)!) : tree
  const ids = groups.flatMap(p => name === 'channels' && p.items.some(r => next.includes(r.id)) ? next : p.items.map(r => r.id))
  // 先在页面上排好（写回资源宿主要几秒，等它回来才动看着像拖不动），再写回、取回
  if (view.value) {
    const rank = new Map(ids.map((id, i) => [id, i]))
    view.value.resources = [...view.value.resources].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9))
  }
  try { await api.reorderChannels(ids) } catch (error) { ElMessage.error(errorMessage(error)) }
  await load()
}

// 本机没装的 harness 不显示
const harnesses = computed(() => ordered('harnesses', (view.value?.harnesses ?? []).filter(h => h.installed), h => h.id))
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
/** harness 不是 Claude Code 时，Claude 家族排到最后 */
function groupByFamily(models: string[], harness = '') {
  const map = new Map<string, string[]>()
  for (const m of [...models].sort()) {
    const f = familyOf(m)
    if (!map.has(f)) map.set(f, [])
    map.get(f)!.push(m)
  }
  const last = (f: string) => harness && harness !== 'claude-code' && f === 'Claude' ? 1 : 0
  return [...map.entries()].sort(([a], [b]) => last(a) - last(b) || a.localeCompare(b)).map(([family, items]) => ({ family, items }))
}
const FAMILY = '@'
const isFamily = (key: string) => key.startsWith(FAMILY)
/** 每个家族一组：先是家族行（键 @家族，全族共用），再是单配的模型行。 */
const rows = computed(() => {
  const groups = groupByFamily(Object.keys(view.value?.routes ?? {}).filter(k => !isFamily(k)))
  for (const f of view.value?.families ?? []) {
    if (!groups.some(g => g.family === f)) groups.push({ family: f, items: [] })
  }
  const rank = (f: string) => { const i = familyOrder.value.indexOf(f); return i < 0 ? 1e9 : i }
  return ordered('rows', groups.sort((a, b) => rank(a.family) - rank(b.family) || a.family.localeCompare(b.family)), g => FAMILY + g.family)
    .map(g => ({ ...g, items: ordered('rows', g.items, m => m) }))
})
/** 可加的：没显示的家族（整族一行），以及要单配的具体模型。 */
const addable = computed(() => groupByFamily((view.value?.models ?? []).filter(m => !view.value?.routes[m]))
  .map(g => ({ ...g, whole: !view.value?.families.includes(g.family) })))
const providers = computed(() => [...new Map(resources.value.map(r => [r.provider, r.provider_label])).entries()])

const cellOf = (model: string, h: Harness) => view.value?.routes[model]?.cells[h.id] ?? []
/** 模型那格空着时沿用的家族供应（只留提供这个模型的）。 */
const inheritedOf = (model: string, h: Harness) => isFamily(model) || cellOf(model, h).length ? []
  : (view.value?.routes[FAMILY + familyOf(model)]?.cells[h.id] ?? []).filter(id => optionsOf(model, h).some(o => o.resource === id))
const shownOf = (model: string, h: Harness) => cellOf(model, h).length ? cellOf(model, h) : inheritedOf(model, h)
/** 这个 harness 配了供应的模型，可选作默认。 */
const servedBy = (h: Harness) => view.value?.served[h.id] ?? []
const optionsOf = (model: string, h: Harness): ComboOption[] => view.value?.options[model]?.[h.id] ?? []
/** 编辑框里的顺序：已选的按格子顺序在前，其余按下面供应表从上到下。 */
const editorRows = (model: string, h: Harness) => {
  const chosen = cellOf(model, h)
  const opts = optionsOf(model, h)
  const supply = resourceTree.value.flatMap(p => p.items.map(r => r.id))
  const rank = (id: string) => { const i = supply.indexOf(id); return i < 0 ? supply.length : i }
  return [...chosen.map(id => opts.find(o => o.resource === id) ?? { resource: id, status: 'missing' as const }),
    ...opts.filter(o => !chosen.includes(o.resource)).sort((a, b) => rank(a.resource) - rank(b.resource))]
}
const isAccount = (id: string) => id.startsWith('account:')
function channelLabel(id: string, _h: Harness) {
  return resources.value.find(r => r.id === id)?.label ?? id
}
function optionNote(o: ComboOption, h: Harness) {
  if (o.status === 'no-protocol') return `${h.label} 只说 ${h.protocols.map(p => PROTOCOL[p]).join('、')}`
  if (o.status === 'missing') return '供应已不存在'
  if (isAccount(o.resource)) return '官方登录，用日常配置'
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

const addOpen = ref(false)
const openFam = ref('')
/** 搜索时平铺：能加的整族和单个模型。 */
const searched = computed(() => {
  const q = adding.value.trim().toLowerCase()
  return addable.value.flatMap(g => [...(g.whole ? [FAMILY + g.family] : []), ...g.items]).filter(m => m.toLowerCase().includes(q))
})
function pick(model: string) {
  addOpen.value = false
  openFam.value = ''
  void addRow(model)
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

// ---------- 模型家族：一张清单拖动排优先级、勾选显示哪些；搭配表的家族行、供应表每行的家族都按它 ----------
const familyCount = computed(() => {
  const count = new Map<string, number>()
  for (const m of view.value?.models ?? []) count.set(familyOf(m), (count.get(familyOf(m)) ?? 0) + 1)
  return count
})
/** 没拖过的按模型数从多到少 */
const familyOrder = computed(() => ordered('families', [...view.value?.all_families ?? []].sort((x, y) =>
  (familyCount.value.get(y) ?? 0) - (familyCount.value.get(x) ?? 0) || x.localeCompare(y)), f => f))
/** 配过的家族行（或单配模型）照显示，不能在清单里取消 */
const configuredFamily = (f: string) => Object.keys(view.value?.routes ?? {}).some(k => isFamily(k) ? k.slice(1) === f : familyOf(k) === f)
/** 家族清单一处弹出：搭配表头的按钮、供应行的「其他」都点开它 */
const famAnchor = ref<HTMLElement>()
const famOpen = ref(false)
function openFamilies(event: MouseEvent) {
  const el = event.currentTarget as HTMLElement
  famOpen.value = !(famOpen.value && famAnchor.value === el)
  famAnchor.value = el
}
function closeFamilies(event: PointerEvent) {
  const t = event.target as Element | null
  if (famOpen.value && !t?.closest('.fam-pop') && !famAnchor.value?.contains(t)) famOpen.value = false
}
onMounted(() => document.addEventListener('pointerdown', closeFamilies))
onBeforeUnmount(() => document.removeEventListener('pointerdown', closeFamilies))
/** 「其他」里各家族和模型数 */
function otherTitle(items: string[]) {
  const by = new Map<string, number>()
  for (const m of items) by.set(familyOf(m), (by.get(familyOf(m)) ?? 0) + 1)
  return [...by.entries()].sort(([, a], [, b]) => b - a).map(([f, n]) => `${f} ${n}`).join('\n') + '\n\n点开勾选要单独显示的家族、拖动排顺序'
}
async function toggleFamily(f: string, on: boolean) {
  const shown = view.value?.shown_families ?? []
  try {
    await api.setComboFamilies(on ? [...shown, f] : shown.filter(x => x !== f))
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
// 供应的顺序以 CodeYun「AI 配置」页为准（接口已按它返回），拖动后写回那边
// 同一供应商的几个渠道共用一份额度（如 hahamodel）时，额度只在供应商行显示一次
const resourceTree = computed(() => providers.value.map(([id, label]) => {
  const items = resources.value.filter(r => r.provider === id)
  const first = items[0]?.balance
  const shared = items.length > 1 && first && items.every(r => r.balance?.text === first.text && r.balance?.url === first.url) ? first : undefined
  return { id, label, items, balance: shared }
}))

// ---------- 改供应：经资源宿主（CodeYun）保存，再取回本机显示 ----------
const KINDS: Record<string, string> = { openai_compatible: 'OpenAI 兼容', anthropic: 'Anthropic', gemini: 'Gemini', ollama: 'Ollama' }
const editing = ref<{ id: string; label: string; base_url: string; kind: string; models: string; default_model: string; key: string
  disabled: boolean; sibling: string }>()
const saving = ref(false)
/** 编辑框里的表单，只在 editing 有值时渲染 */
const form = computed(() => editing.value!)
function editChannel(r?: ComboResource) {
  editing.value = r
    ? { id: r.id, label: r.label, base_url: r.base_url, kind: r.kind, models: r.models.join('\n'), default_model: r.default_model, key: '',
        disabled: !!r.disabled, sibling: '' }
    : { id: '', label: '', base_url: '', kind: 'openai_compatible', models: '', default_model: '', key: '', disabled: false, sibling: '' }
}
/** 给同一服务商再加一把 Key（如 hahamodel 按模型分组的几把）：名字是 Key 的名字，模型是它能调的 */
function addSiblingKey() {
  const e = editing.value
  if (!e?.id) return
  editing.value = { id: '', label: '', base_url: e.base_url, kind: e.kind, models: '', default_model: '', key: '', disabled: false, sibling: e.id }
}
const siblingReason = computed(() => resources.value.find(r => r.id === editing.value?.id)?.disabled_reason ?? '')
const siblingOf = computed(() => resources.value.find(r => r.id === editing.value?.sibling))
/** 停用即时生效；启用可能产生费用，要用户本人确认 */
async function toggleDisabled(on: boolean) {
  const e = editing.value
  if (!e?.id) return
  if (!on) {
    try {
      await ElMessageBox.confirm('启用后各设备会开始取用它，可能产生费用。确认是你本人同意启用？', `启用 ${e.label}`, { confirmButtonText: '启用' })
    } catch { return }
  }
  try {
    await api.saveChannel(e.id, { disabled: on })
    e.disabled = on
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
const syncing = ref(false)
async function syncModels() {
  const e = editing.value
  if (!e?.id) return
  syncing.value = true
  try {
    const row = await api.syncChannelModels(e.id)
    await load()
    const fresh = resources.value.find(r => r.id === e.id)
    if (fresh && editing.value === e) e.models = fresh.models.join('\n')
    ElMessage.success(row.saved ? `模型清单已更新：${row.before} → ${row.after} 个` : `没有变化，共 ${row.after ?? row.before} 个`)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { syncing.value = false }
}
async function saveChannel() {
  const e = editing.value
  if (!e) return
  saving.value = true
  try {
    const key_box = e.key ? await sealKey(await api.openKeywire(await publicKey()), e.key) : undefined
    const models = [...new Set(e.models.split(/[\s,，]+/).filter(Boolean))]
    await api.saveChannel(e.id, e.sibling ? { sibling: e.sibling, label: e.label.trim(), models, key_box } : {
      label: e.label.trim(), base_url: e.base_url.trim(), kind: e.kind, default_model: e.default_model.trim(), models, key_box,
    })
    editing.value = undefined
    ElMessage.success('已保存到资源宿主')
    await load()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}
async function deleteChannel() {
  const e = editing.value
  if (!e?.id) return
  try { await ElMessageBox.confirm(`删除供应 ${e.label}？各设备都会失去它`, '删除', { confirmButtonText: '删除' }) } catch { return }
  try { await api.deleteChannel(e.id); editing.value = undefined; await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}
// Key 只显示掩码；双击取明文复制（后端按本页一次性公钥加密，页面解开）
async function copyKey(r: ComboResource) {
  try {
    await navigator.clipboard.writeText(await openKey((await api.channelKey(r.id, await publicKey())).parts))
    ElMessage.success(`已复制 ${r.label} 的 Key`)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

const collapsed = ref(new Set<string>())
function toggleProvider(id: string) {
  const next = new Set(collapsed.value)
  next.has(id) ? next.delete(id) : next.add(id)
  collapsed.value = next
}
/** 供应这一行有哪些家族：按优先级排，没勾选显示的合成「其他」 */
const OTHER = '其他'
function familiesOf(models: string[]) {
  const shown = view.value?.families ?? []
  const by = new Map<string, string[]>()
  for (const m of models) {
    const f = shown.includes(familyOf(m)) ? familyOf(m) : OTHER
    by.set(f, [...by.get(f) ?? [], m])
  }
  const rank = (f: string) => f === OTHER ? 1e9 : familyOrder.value.indexOf(f)
  return [...by.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([family, items]) => ({ family, items }))
}
// ---------- 应用：本机各个用 AI 的地方，逐级 harness → 模型 → 供应，没改的级取默认；家族不单列，模型下拉按家族分组 ----------
const APP_LEVELS = ['harness', 'model', 'resource'] as const
type AppLevel = typeof APP_LEVELS[number]
const harnessLabel = (id: string) => harnesses.value.find(h => h.id === id)?.label ?? id
function appText(level: AppLevel, value: string) {
  if (level === 'harness') return harnessLabel(value)
  if (level === 'resource') return resources.value.find(r => r.id === value)?.label ?? value
  return value
}
/** 灵网自己的应用在前，宿主业务按宿主给的分组 */
const appGroups = computed(() => {
  const groups = new Map<string, ComboApp[]>()
  for (const a of view.value?.apps ?? []) {
    const g = a.host ? a.group || (view.value?.source ?? '宿主') : '灵网'
    groups.set(g, [...groups.get(g) ?? [], a])
  }
  return [...groups.entries()].map(([group, items]) => ({ group, items }))
})
const appOptions = (a: ComboApp, l: AppLevel) => (l === 'model' ? a.options.models ?? a.options.model : a.options[l]) ?? []
/** 改某一级：它下面的级清空，重新取默认 */
async function setApp(app: ComboApp, level: AppLevel, value: string) {
  const chosen: Record<string, string> = {}
  for (const l of APP_LEVELS) {
    if (l === level) { if (value) chosen[l] = value; break }
    if (app.chosen[l]) chosen[l] = app.chosen[l]!
  }
  try { await api.setComboApp(app.id, chosen); await load() } catch (error) { ElMessage.error(errorMessage(error)) }
}
// 组里多个供应时去掉重复的供应商名前缀
const resColumns = 4
function shortLabel(label: string, provider: string) {
  const rest = label.replace(new RegExp(`^${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[·:/-]?\\s*`, 'i'), '')
  return rest || label
}
</script>

<template>
  <div class="combos" v-loading="loading && !view">
    <p v-for="e in view?.errors ?? []" :key="e" class="error">{{ e }}</p>

    <section class="card">
      <!-- 一行一个用 AI 的地方；淡色是默认，深色是改过的（说明在页面「?」里） -->
      <div class="apps">
        <h3 class="apps-title">应用</h3>
        <div class="res-head">Harness</div>
        <div class="res-head">模型</div>
        <div class="res-head">供应</div>
        <template v-for="g in appGroups" :key="g.group">
          <div v-if="appGroups.length > 1" class="app-group">{{ g.group }}</div>
          <template v-for="a in g.items" :key="a.id">
          <div class="app-name" :title="a.note">{{ a.label }}</div>
          <div v-for="l in APP_LEVELS" :key="l" class="app-cell">
            <span v-if="a.local && l !== 'harness'" class="pick fixed">{{ l === 'model' ? (a.model || '本机默认') : '本机配置' }}</span>
            <el-dropdown v-else-if="appOptions(a, l).length > 1 || (a.chosen[l] && !(a.host && l === 'harness'))" trigger="click" max-height="360px" @command="(v: string) => setApp(a, l, v)">
              <span class="pick" :class="{ chosen: a.chosen[l] }">{{ a[l] ? appText(l, a[l]) : '—' }}<span class="caret">▾</span></span>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item v-if="a.chosen[l]" command="" class="muted">恢复默认</el-dropdown-item>
                  <template v-if="l === 'model'">
                    <template v-for="(g, i) in groupByFamily(appOptions(a, l), a.harness)" :key="g.family">
                      <div class="menu-family" :class="{ divided: i > 0 || a.chosen[l] }">{{ g.family }}</div>
                      <el-dropdown-item v-for="o in g.items" :key="o" :command="o" :class="{ picked: o === a[l] }">{{ o }}</el-dropdown-item>
                    </template>
                  </template>
                  <el-dropdown-item v-for="o in appOptions(a, l)" v-else :key="o" :command="o" :class="{ picked: o === a[l] }">{{ appText(l, o) }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <span v-else class="pick fixed">{{ a[l] ? appText(l, a[l]) : '—' }}</span>
          </div>
          <div v-if="a.error" class="app-error bad">{{ a.error }}</div>
          </template>
        </template>
      </div>
    </section>

    <section class="card">
      <header>
        <h3>搭配</h3>
        <span class="muted">格子里是按顺序用的供应，留空即不提供</span>
        <button class="add-btn" @click="openFamilies">模型家族 {{ view?.families.length ?? 0 }}/{{ view?.all_families.length ?? 0 }}</button>
      </header>
      <div class="matrix" :style="{ gridTemplateColumns: `max-content repeat(${harnesses.length}, minmax(130px, max-content))` }">
        <div class="corner" />
        <div v-for="h in harnesses" :key="h.id" class="col drag" :class="{ over: overId === h.id }" draggable="true"
             @dragstart="dragStart($event, 'harnesses', h.id)" @dragover.prevent="dragOver('harnesses', h.id)"
             @drop="dropAt('harnesses', h.id, harnesses.map(x => x.id))" :title="[h.path, h.protocols.map(p => PROTOCOL[p]).join(' / ')].filter(Boolean).join('\n')">
          <b>{{ h.label }}</b>
          <span v-if="h.group !== 'api'" class="muted">{{ h.version || '已装' }}</span>
        </div>
        <div class="model-row default-head" title="调用时没指定模型就用它">默认模型</div>
        <div v-for="h in harnesses" :key="h.id" class="default-cell">
          <el-dropdown v-if="servedBy(h).length" trigger="click" @command="(m: string) => makeDefault(m, h)">
            <span class="default">{{ view?.defaults[h.id] }} ▾</span>
            <template #dropdown>
              <el-dropdown-menu>
                <template v-for="(g, i) in groupByFamily(servedBy(h), h.id)" :key="g.family">
                  <div class="menu-family" :class="{ divided: i > 0 }">{{ g.family }}</div>
                  <el-dropdown-item v-for="m in g.items" :key="m" :command="m" :class="{ picked: m === view?.defaults[h.id] }">{{ m }}</el-dropdown-item>
                </template>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
        <template v-for="g in rows" :key="g.family">
          <template v-for="m in [FAMILY + g.family, ...g.items]" :key="m">
          <div class="model-row drag" :class="[isFamily(m) ? 'family' : 'single', { over: overId === m }]" draggable="true"
               @dragstart="dragStart($event, 'rows', m)" @dragover.prevent="dragOver('rows', m)"
               @drop="dropAt('rows', m, isFamily(m) ? rows.map(x => FAMILY + x.family) : g.items)" :title="isFamily(m) ? `${g.family} 全族共用；族里模型没单配的格子沿用这一行` : ''">
            <span>{{ isFamily(m) ? g.family : m }}</span>
            <button v-if="!isFamily(m) || view?.routes[m]" class="x" :title="isFamily(m) ? '清空家族配置' : '去掉这一行'" @click="removeRow(m)">×</button>
          </div>
          <el-popover v-for="h in harnesses" :key="h.id" trigger="click" placement="bottom-start" width="auto">
            <template #reference>
              <div class="cell" :class="{ absent: !h.installed, empty: !shownOf(m, h).length, inherited: inheritedOf(m, h).length, family: isFamily(m), single: !isFamily(m) }">
                <ol v-if="shownOf(m, h).length">
                  <li v-for="id in shownOf(m, h)" :key="id">{{ channelLabel(id, h) }}</li>
                </ol>
                <span v-else-if="optionsOf(m, h).some(o => o.status === 'ok')" class="plus">+</span>
              </div>
            </template>
            <div class="editor">
              <div class="editor-head"><b>{{ isFamily(m) ? `${g.family} 全族` : m }}</b> · {{ h.label }}<span class="muted">勾选提供，拖动排顺序，排第一的先用{{ inheritedOf(m, h).length ? `；不勾就沿用 ${g.family} 家族` : '' }}</span></div>
              <p v-if="!editorRows(m, h).length" class="muted">没有供应提供这个模型</p>
              <div class="opts">
              <div v-for="(o, i) in editorRows(m, h)" :key="o.resource" class="opt"
                   :class="{ off: o.status !== 'ok' && !cellOf(m, h).includes(o.resource) }"
                   :draggable="cellOf(m, h).includes(o.resource)"
                   @dragstart="dragging = { cell: `${m}|${h.id}`, index: i }" @dragover.prevent @drop="dropOn(m, h, i)">
                <el-checkbox :model-value="cellOf(m, h).includes(o.resource)" :disabled="o.status !== 'ok' && !cellOf(m, h).includes(o.resource)"
                             @change="toggleChannel(m, h, o.resource)" />
                <span class="name"><span v-if="cellOf(m, h).includes(o.resource)" class="grip">{{ i + 1 }}. </span>{{ channelLabel(o.resource, h) }}</span>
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
          <!-- 一级只列家族（点了加整族），单配模型在家族右边的 › 里二级展开；输入可搜模型或直接填模型名 -->
          <el-popover v-model:visible="addOpen" trigger="click" placement="bottom-start" width="auto" :show-arrow="false" popper-class="adder-pop" @hide="openFam = ''">
            <template #reference><button class="add-btn">+ 家族或单配模型</button></template>
            <div class="adder" @mouseleave="openFam = ''">
              <input v-model="adding" class="adder-search" placeholder="搜索或输入模型名" @keydown.enter="adding.trim() && pick(adding.trim())">
              <template v-if="adding.trim()">
                <button v-for="m in searched" :key="m" class="adder-item" @click="pick(m)">{{ isFamily(m) ? `${m.slice(1)} 全族` : m }}</button>
                <button v-if="!searched.includes(adding.trim())" class="adder-item muted" @click="pick(adding.trim())">单配 {{ adding.trim() }}</button>
              </template>
              <div v-for="g in addable" v-else :key="g.family" class="fam" @mouseenter="openFam = g.family">
                <button class="adder-item" :disabled="!g.whole" :title="g.whole ? '' : '已配'" @click="pick(FAMILY + g.family)">{{ g.family }}</button>
                <button v-if="g.items.length" class="fam-more" :class="{ on: openFam === g.family }" @click="openFam = openFam === g.family ? '' : g.family">›</button>
                <div v-if="openFam === g.family && g.items.length" class="sub">
                  <button v-for="m in g.items" :key="m" class="adder-item" @click="pick(m)">{{ m }}</button>
                </div>
              </div>
            </div>
          </el-popover>
        </div>
      </div>
    </section>

    <section class="card">
      <header>
        <h3>供应</h3>
        <span class="muted">{{ view?.source ? `在 ${view.source} 统一保存，各设备改了即同步` : '本机管理' }}</span>
      </header>
      <div class="res" :style="{ gridTemplateColumns: `repeat(${resColumns}, max-content)` }">
        <template v-for="p in resourceTree" :key="p.id">
          <div v-if="p.items.length > 1" class="res-provider drag" :class="{ over: overId === p.id }" :style="{ gridColumn: `span ${p.balance ? 2 : resColumns}` }"
               draggable="true" @dragstart="dragStart($event, 'providers', p.id)" @dragover.prevent="dragOver('providers', p.id)"
               @drop="dropAt('providers', p.id, resourceTree.map(x => x.id))" @click="toggleProvider(p.id)">
            <span class="stick"><span class="caret-icon">{{ collapsed.has(p.id) ? '▸' : '▾' }}</span>{{ p.label }} <span class="muted">{{ p.items.length }}</span></span>
          </div>
          <template v-if="p.items.length > 1 && p.balance">
            <div class="res-provider res-bal" :class="{ low: p.balance.low }" :title="`${formatTime(p.balance.observed_at)} 采集`">
              <a v-if="p.balance.url" :href="p.balance.url" target="_blank" rel="noopener noreferrer">{{ p.balance.text }}</a>
              <template v-else>{{ p.balance.text }}</template>
            </div>
            <div class="res-provider" />
          </template>
          <template v-if="p.items.length === 1 || !collapsed.has(p.id)">
            <!-- 只有一个供应：供应商就是这一行，拖它即排供应商 -->
            <template v-for="r in p.items" :key="r.id">
              <div class="res-name drag" :class="{ solo: p.items.length === 1, over: overId === (p.items.length === 1 ? p.id : r.id) }" :title="r.id"
                   draggable="true"
                   @dragstart="p.items.length === 1 ? dragStart($event, 'providers', p.id) : dragStart($event, 'channels', r.id)"
                   @dragover.prevent="p.items.length === 1 ? dragOver('providers', p.id) : dragOver('channels', r.id)"
                   @drop="p.items.length === 1 ? dropAt('providers', p.id, resourceTree.map(x => x.id)) : dropAt('channels', r.id, p.items.map(x => x.id))">
                <span v-if="r.kind === 'account'" :title="`本机登录的官方账号，没有 Key；给 ${r.patterns?.join('、')}`">{{ shortLabel(r.label, p.label) }}</span>
                <span v-else class="link" :class="{ disabled: r.disabled }" :title="r.disabled ? `已停用${r.disabled_reason ? '：' + r.disabled_reason : ''}` : ''"
                      @click="editChannel(r)">{{ p.items.length === 1 ? p.label : shortLabel(r.label, p.label) }}<span v-if="r.disabled" class="off-tag">停用</span></span>
              </div>
              <div v-if="r.kind === 'account'" class="res-key" />
              <div v-else class="res-key muted" title="双击复制 Key" @dblclick="copyKey(r)">•••</div>
              <div v-if="p.balance" />
              <div v-else class="res-bal" :class="{ low: r.balance?.low }" :title="r.balance ? `${formatTime(r.balance.observed_at)} 采集` : ''">
                <a v-if="r.balance?.url" :href="r.balance.url" target="_blank" rel="noopener noreferrer">{{ r.balance.text }}</a>
                <template v-else>{{ r.balance?.text }}</template>
              </div>
              <div class="res-fams">
                <span v-for="g in familiesOf(r.models)" :key="g.family" class="fam-tag" :class="{ other: g.family === OTHER }"
                      :title="g.family === OTHER ? otherTitle(g.items) : g.items.join('\n')" @click="g.family === OTHER && openFamilies($event)">
                  {{ g.family }} <span class="muted">{{ g.items.length }}</span>
                </span>
              </div>
            </template>
          </template>
        </template>
        <div v-if="view?.editable" class="res-add" :style="{ gridColumn: `span ${resColumns}` }">
          <button class="add-btn" @click="editChannel()">+ 新增</button>
        </div>
      </div>
    </section>

    <el-popover :visible="famOpen" virtual-triggering :virtual-ref="famAnchor" placement="bottom-start" width="auto"
                :show-arrow="false" popper-class="fam-pop">
          <!-- 拖动排优先级，勾选的才单独显示 -->
          <div class="fam-list">
            <div v-for="f in familyOrder" :key="f" class="fam-opt drag" :class="{ over: overId === f }" draggable="true"
                 @dragstart="dragStart($event, 'families', f)" @dragover.prevent="dragOver('families', f)" @drop="dropAt('families', f, familyOrder)">
              <span class="grip">⋮⋮</span>
              <el-checkbox :model-value="view?.families.includes(f)"
                           :disabled="configuredFamily(f)" :title="configuredFamily(f) ? '已配置，去掉这个家族的行后才能隐藏' : ''"
                           @change="(on: unknown) => toggleFamily(f, !!on)">
                {{ f }} <span class="muted">{{ familyCount.get(f) || '' }}</span>
              </el-checkbox>
            </div>
          </div>
    </el-popover>

    <el-dialog :model-value="!!editing" :title="editing?.id ? editing.label : editing?.sibling ? `${siblingOf?.provider_label ?? ''} 新 Key` : '新供应'"
               width="min(520px, 92vw)" @close="editing = undefined">
      <el-form v-if="editing" label-width="72px" size="small" class="ch-form">
        <el-form-item :label="form.sibling ? 'Key 名' : '名称'"><el-input v-model="form.label" :placeholder="form.sibling ? '如 claude、gpt' : ''" /></el-form-item>
        <template v-if="!form.sibling">
          <el-form-item label="地址"><el-input v-model="form.base_url" placeholder="https://…/v1" /></el-form-item>
          <el-form-item label="协议">
            <el-select v-model="form.kind"><el-option v-for="(t, k) in KINDS" :key="k" :label="t" :value="k" /></el-select>
          </el-form-item>
        </template>
        <el-form-item label="Key">
          <el-input v-model="form.key" type="password" show-password autocomplete="new-password"
                    :placeholder="form.id ? '不填即不改' : 'sk-…'" />
        </el-form-item>
        <el-form-item>
          <template #label>
            <span class="model-label">模型<button v-if="form.id && !form.disabled" class="link-btn" :disabled="syncing" title="问这个供应的模型列表接口，取全量写回"
                                                  @click.prevent="syncModels">{{ syncing ? '取中…' : '从接口取' }}</button></span>
          </template>
          <el-input v-model="form.models" type="textarea" :autosize="{ minRows: 3, maxRows: 10 }" placeholder="一行一个；留空保存后自动从接口取" />
        </el-form-item>
        <el-form-item v-if="!form.sibling" label="默认模型"><el-input v-model="form.default_model" /></el-form-item>
        <el-form-item v-if="form.id" label="启用">
          <el-switch :model-value="!form.disabled" @change="(on: string | number | boolean) => toggleDisabled(!on)" />
          <span v-if="form.disabled && siblingReason" class="muted switch-note">{{ siblingReason }}</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button v-if="editing?.id" text type="danger" class="ch-del" @click="deleteChannel">删除</el-button>
        <el-button v-if="editing?.id && !editing.disabled" text class="ch-del" @click="addSiblingKey">加一把 Key</el-button>
        <el-button @click="editing = undefined">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!view?.editable" @click="saveChannel">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.combos { display: flex; flex-direction: column; gap: 16px; width: fit-content; max-width: 100%; box-sizing: border-box; margin: 0; padding: 16px; overflow-y: auto; }
.res { display: grid; column-gap: 20px; font-size: 13px; overflow-x: auto; }
/* 列多时两张表都左右滚动，第一列（家族/模型、供应名）钉在左边 */
.card { min-width: 0; max-width: 100%; }
.corner, .model-row, .res-head.first, .res-name { position: sticky; left: 0; z-index: 1; background: #fff; }
/* 跨整行的供应商行、添加按钮：内容钉在左边 */
.stick, .add-row > .add-btn, .add-row > :deep(.add-btn), .res-add > .add-btn { position: sticky; left: 0; }
.stick { display: inline-block; }
.apps { display: grid; grid-template-columns: repeat(4, max-content); column-gap: 28px; align-items: end; font-size: 13px; overflow-x: auto; }
.apps-title { margin: 0; padding: 0 0 4px; border-bottom: 1px solid #ebeef5; font-size: 15px; position: sticky; left: 0; background: #fff; }
.apps > .res-head { color: #909399; font-weight: normal; font-size: 12px; }
.app-name, .app-cell { display: flex; align-items: center; min-height: 20px; padding: 6px 0; border-bottom: 1px solid #f2f3f5; white-space: nowrap; }
.app-name { position: sticky; left: 0; z-index: 1; background: #fff; }
.app-group { grid-column: 1 / -1; padding: 10px 0 2px; color: #909399; font-size: 12px; position: sticky; left: 0; }
.app-error { grid-column: 2 / -1; padding: 0 0 6px; }
/* 淡色是默认，深色是手改过的；能改的悬停变蓝 */
.pick { cursor: pointer; color: #909399; font-size: 13px; }
.pick.chosen { color: #303133; }
.pick:hover { color: #409eff; }
.caret { margin-left: 3px; font-size: 10px; color: #c0c4cc; }
.pick.fixed { cursor: default; color: #909399; }
.fam-list { display: flex; flex-direction: column; max-height: 360px; overflow-y: auto; }
.fam-list :deep(.el-checkbox) { margin-right: 0; height: 24px; }
.fam-list :deep(.el-checkbox__label) { font-weight: normal; font-size: 13px; }
.res-head { padding: 4px 0; color: #303133; font-weight: 600; border-bottom: 1px solid #ebeef5; }
.res-provider { padding: 4px 0; font-weight: 600; cursor: pointer; border-bottom: 1px solid #f2f3f5; }
.caret-icon { display: inline-block; width: 14px; color: #a8abb2; font-weight: normal; }
.res-name { padding: 4px 0 4px 28px; }
.res-name.solo { padding-left: 14px; font-weight: 600; }
.res-head.num { text-align: right; }
/* 行列都能拖动排序；拖到的位置上方/左侧出一条蓝线 */
.drag { cursor: grab; }
.drag.over { box-shadow: inset 0 2px 0 #409eff; }
.col.drag.over, .res-head.drag.over { box-shadow: inset 2px 0 0 #409eff; }
.link { cursor: pointer; }
.link:hover { color: #409eff; }
.link.disabled { color: #c0c4cc; }
.off-tag { margin-left: 6px; padding: 0 4px; border: 1px solid #e4e7ed; border-radius: 3px; color: #909399; font-size: 11px; font-weight: normal; }
.model-label { display: inline-flex; align-items: baseline; gap: 4px; }
.link-btn { border: 0; background: none; padding: 0; color: #409eff; font: inherit; font-size: 12px; cursor: pointer; }
.link-btn:disabled { color: #c0c4cc; cursor: default; }
.switch-note { margin-left: 10px; }
.res-key { cursor: copy; user-select: none; }
.res-add { padding-top: 8px; }
.ch-form :deep(.el-select) { width: 160px; }
.ch-del { float: left; }
.res-key { padding: 4px 0; }
.res-bal { padding: 4px 0; white-space: nowrap; color: #606266; font-variant-numeric: tabular-nums; }
.res-bal a { color: inherit; text-decoration: none; }
.res-bal a:hover { color: #409eff; }
.res-bal.low { color: #e6a23c; }
.res-provider.res-bal, .res-provider:empty { cursor: default; }
.res-fams { display: flex; flex-wrap: wrap; gap: 2px 14px; padding: 4px 0; }
.fam-tag { white-space: nowrap; cursor: default; }
.fam-tag.other { color: #909399; cursor: pointer; }
.fam-tag.other:hover { color: #409eff; }
.fam-opt { display: flex; align-items: center; gap: 6px; }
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
/* 家族行是常规条目；单配某个模型的行是特例：缩进、小字、浅底 */
.model-row.single { padding-left: 26px; font-size: 12px; color: #606266; }
.model-row.single, .cell.single { background: #fafbfc; }
.model-row.default-head { padding-left: 12px; }
.model-row.family { font-weight: 600; }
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
.opts { display: grid; grid-template-columns: repeat(5, max-content); justify-content: start; column-gap: 8px; }
/* el-checkbox 自带右外边距 30px，这里贴着序号和名字 */
.opt :deep(.el-checkbox) { margin-right: 0; height: auto; }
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
.add-btn { border: 1px dashed #dcdfe6; border-radius: 4px; background: none; color: #909399; font: inherit; font-size: 12px; padding: 4px 10px; cursor: pointer; }
.add-btn:hover { color: #409eff; border-color: #409eff; }
.adder { display: flex; flex-direction: column; min-width: 160px; font-size: 13px; }
.adder-search { margin-bottom: 4px; padding: 4px 6px; border: 1px solid #dcdfe6; border-radius: 3px; font: inherit; outline: none; }
.adder-search:focus { border-color: #409eff; }
.adder-item { display: block; width: 100%; padding: 5px 8px; border: 0; background: none; font: inherit; text-align: left; white-space: nowrap; cursor: pointer; color: #303133; }
.adder-item:hover:not(:disabled) { background: #f5f7fa; color: #409eff; }
.adder-item:disabled { color: #c0c4cc; cursor: default; }
.adder-item.muted { color: #909399; }
.fam { position: relative; display: flex; align-items: center; }
.fam-more { flex: none; width: 24px; align-self: stretch; border: 0; background: none; color: #909399; cursor: pointer; font-size: 14px; }
.fam-more.on, .fam-more:hover { color: #409eff; background: #f5f7fa; }
.sub { position: absolute; left: 100%; top: -5px; z-index: 1; margin-left: 4px; padding: 4px 0; max-height: 320px; overflow-y: auto; background: #fff; border: 1px solid #e4e7ed; border-radius: 4px; box-shadow: 0 2px 12px rgba(0, 0, 0, .1); }
@media (max-width: 640px) {
  .combos { padding: 12px; }
  .list { display: block; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; padding: 6px 0; border-top: 1px solid #f0f2f5; }
  .row > * { padding: 0; border-top: 0; }
}
</style>
