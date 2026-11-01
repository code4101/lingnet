<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { errorMessage, formatTime, useApi, type NodeConfig, type NodeView, type Peer } from './api'

const api = useApi()

const view = ref<NodeView>()
const form = reactive<Partial<NodeConfig>>({})
const peers = ref<Peer[]>([])
const saving = ref(false), showToken = ref(false), showMore = ref(false), checking = ref<string>('')
const dialog = reactive({ open: false, editing: '', url: '', token: '', name: '', saving: false })
const pasteDialog = reactive({ open: false, text: '', saving: false })

const PERMISSION_LABELS: Record<string, string> = {
  bypassPermissions: '跳过所有审批（主体可直接办事）', acceptEdits: '自动接受编辑', default: '逐项审批（远程请求相当于只读）', plan: '只做计划',
}
const AI_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', cc: 'Claude Code', codex: 'Codex' }
const STATUS: Record<string, { label: string; type: 'success' | 'warning' | 'danger' | 'info' }> = {
  available: { label: '在线', type: 'success' }, degraded: { label: '降级', type: 'warning' },
  disabled: { label: '未开启接待', type: 'info' }, error: { label: '连不上', type: 'danger' }, unknown: { label: '未检查', type: 'info' },
}
const status = (value: string) => STATUS[value] ?? { label: value, type: 'info' as const }
const aiLabel = (value?: string) => (value && AI_LABELS[value]) || value || '-'
// 表单区在组件插槽里，模板的 v-if 收窄不到，单独取出。
const roles = computed(() => view.value?.roles ?? [])
const runtimes = computed(() => view.value?.runtimes ?? [])
const runtime = computed(() => view.value?.runtime)
const endpoint = computed(() => view.value?.endpoint ?? '')
const service = computed(() => view.value?.service)
const token = computed(() => view.value?.config.token ?? '')
const dirty = computed(() => !!view.value && Object.entries(form).some(([key, value]) => view.value!.config[key as keyof NodeConfig] !== value))

function fill(next: NodeView) {
  view.value = next
  const { node_id: _id, token: _token, enabled: _enabled, terminal_mode: _terminalMode, ...editable } = next.config
  Object.assign(form, editable)
}

async function load() {
  try {
    const [node, list] = await Promise.all([api.getNode(), api.listPeers()])
    fill(node)
    peers.value = list
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function save(changes: Partial<NodeConfig> = form) {
  saving.value = true
  try {
    fill(await api.updateNode(changes))
    ElMessage.success('已保存')
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}

async function toggleEnabled(enabled: boolean) {
  if (enabled && view.value?.config.permission_mode === 'bypassPermissions') {
    try {
      await ElMessageBox.confirm('当前权限为“跳过所有审批”：持有本节点令牌的设备可以让本机 AI 直接读写文件、执行命令。确认开启接待？', '开启接待', { type: 'warning' })
    } catch { return }
  }
  await save({ enabled })
}

async function regenerate() {
  try {
    await ElMessageBox.confirm('重新生成后旧令牌立即失效，已连接本机的设备需要重新导入本机配置。', '重新生成令牌', { type: 'warning' })
  } catch { return }
  try { fill(await api.regenerateToken()); ElMessage.success('已生成新令牌') } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function restartService() {
  try {
    const info = await api.restartService()
    ElMessage.success(info.running_turns || info.running_chats ? '已请求重启：等在跑的任务结束后自动重启' : '正在重启，稍后刷新')
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function copy(text: string, what: string) {
  try { await navigator.clipboard.writeText(text); ElMessage.success(`已复制${what}`) } catch { ElMessage.error('复制失败，请手动选择') }
}

/** 复制本机配置：本机地址与令牌打成 JSON 放进剪贴板，到另一台设备上“导入配置”。 */
async function copyConfig() {
  try {
    await copy(JSON.stringify(await api.exportConfig(), null, 2), '本机配置（含令牌，只发给自己的设备），到另一台设备上点「添加设备」')
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 导入配置：直接读剪贴板；浏览器不允许读或内容不对时，弹出输入框手动粘贴。 */
async function importConfig() {
  let text = ''
  try { text = (await navigator.clipboard.readText()).trim() } catch { /* 未授权读剪贴板 */ }
  if (!looksLikeConfig(text)) {
    Object.assign(pasteDialog, { open: true, text: '' })
    return
  }
  await submitImport(text)
}

function looksLikeConfig(text: string) {
  if (/^https?:\/\/\S+#\S+$/.test(text)) return true
  try { const value = JSON.parse(text); return !!value?.url && !!value?.token } catch { return false }
}

async function submitImport(text: string) {
  pasteDialog.saving = true
  try {
    const peer = await api.importConfig(text)
    pasteDialog.open = false
    peers.value = await api.listPeers()
    if (peer.status === 'error') ElMessage.warning(`已导入「${peer.name}」，但暂时连不上：${peer.error}`)
    else ElMessage.success(`已导入并连接「${peer.name}」`)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { pasteDialog.saving = false }
}

function openEdit(peer: Peer) {
  Object.assign(dialog, { open: true, editing: peer.id, url: peer.url, token: peer.token, name: peer.name })
}

/** 地址栏也接受连接串（<地址>#<令牌>），粘贴时自动拆开。 */
function onUrlInput(value: string) {
  const [url = '', secret] = value.split('#')
  dialog.url = url.trim()
  if (secret?.trim()) dialog.token = secret.trim()
}

async function submitPeer() {
  dialog.saving = true
  try {
    const payload = { url: dialog.url, token: dialog.token, name: dialog.name }
    const peer = await api.updatePeer(dialog.editing, payload)
    dialog.open = false
    peers.value = await api.listPeers()
    if (peer.status === 'error') ElMessage.warning(`已保存，但暂时连不上：${peer.error}`)
    else ElMessage.success(`已连接 ${peer.name}`)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { dialog.saving = false }
}

async function check(peer: Peer) {
  checking.value = peer.id
  try {
    const updated = await api.checkPeer(peer.id)
    peers.value = peers.value.map(p => p.id === peer.id ? updated : p)
    if (updated.status === 'error') ElMessage.error(updated.error || '连不上')
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { checking.value = '' }
}

async function remove(peer: Peer) {
  try { await ElMessageBox.confirm(`断开与「${peer.name}」的连接？只删除本机保存的地址和令牌。`, '断开设备', { type: 'warning' }) } catch { return }
  try { await api.deletePeer(peer.id); peers.value = peers.value.filter(p => p.id !== peer.id) } catch (error) { ElMessage.error(errorMessage(error)) }
}

onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <div v-if="view" class="node-panel">
    <section class="card">
      <header>
        <h3>本机</h3>
        <span class="state static" :class="status(view.status).type"><span class="dot" />{{ status(view.status).label }}</span>
        <span class="muted">{{ view.display_name }} · {{ view.platform.os }} {{ view.platform.arch }}</span>
        <span class="spacer" />
        <span class="muted">接待其他设备</span>
        <el-switch :model-value="view.config.enabled" :loading="saving" @update:model-value="(v: string | number | boolean) => toggleEnabled(!!v)" />
      </header>

      <div class="fields">
        <label>地址</label>
        <div class="value">
          <el-input v-model="form.public_url" placeholder="本机的公网根地址，如 https://data.example.com" class="url" />
          <span v-if="endpoint" class="muted">对方填 {{ endpoint }}</span>
        </div>

        <label>令牌</label>
        <div class="value">
          <code class="secret">{{ showToken ? token : '•'.repeat(24) }}</code>
          <el-button size="small" text @click="showToken = !showToken">{{ showToken ? '隐藏' : '显示' }}</el-button>
          <el-button size="small" text type="danger" @click="regenerate">重新生成</el-button>
        </div>

        <template v-if="service">
          <label>服务</label>
          <div class="value">
            <span class="muted" :title="`进程 ${service.pid}`">启动于 {{ formatTime(service.started_at) }}</span>
            <el-tag v-if="service.restart_pending" size="small" type="warning">等待空闲后重启</el-tag>
            <el-button size="small" text @click="restartService">空闲后重启</el-button>
          </div>
        </template>

        <label>AI</label>
        <div class="value">
          <el-select v-model="form.runtime" class="ai">
            <el-option v-for="rt in runtimes" :key="rt.id" :value="rt.id" :label="rt.label" />
          </el-select>
          <span class="muted" :class="{ bad: !runtime?.available }">{{ runtime?.available ? runtime.executable : '本机未找到' }}</span>
          <span class="muted">终端：{{ view.config.terminal_mode === 'iterm2' ? 'iTerm2 版' : '普通版' }}</span>
        </div>
      </div>

      <button class="more" title="名称、权限、工作目录、职责等，一般用默认值" @click="showMore = !showMore">{{ showMore ? '▾' : '▸' }} 更多设置</button>
      <el-form v-if="showMore" label-width="96px" class="form">
        <div class="grid">
          <el-form-item label="节点名称"><el-input v-model="form.display_name" :placeholder="view?.display_name" /></el-form-item>
          <el-form-item label="角色">
            <el-select v-model="form.role">
              <el-option v-for="role in roles" :key="role.id" :value="role.id" :label="role.label" />
            </el-select>
          </el-form-item>
          <el-form-item label="权限模式">
            <el-select v-model="form.permission_mode">
              <el-option v-for="mode in runtime?.permission_modes ?? []" :key="mode" :value="mode" :label="PERMISSION_LABELS[mode] ?? mode" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型"><el-input v-model="form.model" placeholder="留空用默认模型" /></el-form-item>
          <el-form-item label="工作目录"><el-input v-model="form.cwd" /></el-form-item>
          <el-form-item label="无输出判卡死">
            <el-input-number v-model="form.timeout_seconds" :min="60" :max="7200" :step="60" />
            <span class="hint">秒（一直有输出就一直跑）</span>
          </el-form-item>
        </div>
        <el-form-item label="设备职责"><el-input v-model="form.device_role" placeholder="这台设备是做什么的" /></el-form-item>
        <el-form-item label="本机上下文"><el-input v-model="form.local_context" type="textarea" :autosize="{ minRows: 1 }" placeholder="仓库位置、数据目录、常驻服务等，主体办事时参考" /></el-form-item>
        <el-form-item label="负责事项"><el-input v-model="form.responsibilities" type="textarea" :autosize="{ minRows: 1 }" /></el-form-item>
        <el-form-item label="角色补充"><el-input v-model="form.role_notes" type="textarea" :autosize="{ minRows: 1 }" placeholder="对这个主体的额外要求（口吻、边界、习惯）" /></el-form-item>
        <el-form-item label="收件目录"><el-input v-model="form.inbox_dir" placeholder="其他设备发来、从对方取回的文件存这里" /></el-form-item>
        <el-form-item label="文件共享">
          <el-switch v-model="form.share_files" /><span class="hint">允许已连接的设备从本机取文件（凭本机令牌）</span>
        </el-form-item>
        <el-form-item label="远程操作">
          <el-switch v-model="form.remote_control" /><span class="hint">允许已连接的设备删除本机文件（移进回收站，可恢复）、运行命令</span>
        </el-form-item>
        <el-form-item label="通知">
          <el-switch v-model="form.notify" /><span class="hint">其他设备的请求处理完、发来消息或文件时发系统通知</span>
        </el-form-item>
      </el-form>

      <div v-if="dirty" class="save">
        <el-button type="primary" :loading="saving" @click="save()">保存</el-button>
      </div>
    </section>

    <section class="card">
      <header>
        <h3>已连接的设备</h3>
        <el-button type="primary" size="small" title="把另一台设备「复制本机配置」得到的内容导入进来" @click="importConfig">添加设备</el-button>
        <el-button size="small" title="复制本机地址和令牌，到另一台设备上「添加设备」" @click="copyConfig">复制本机配置</el-button>
      </header>
      <div v-if="peers.length" class="peers">
        <div v-for="peer in peers" :key="peer.id" class="peer">
          <button
            class="state" :class="status(peer.status).type" :disabled="checking === peer.id"
            :title="`${peer.error || (peer.checked_at ? `检查于 ${formatTime(peer.checked_at)}` : '未检查')}\n点一下重新检查`"
            @click="check(peer)"
          ><span class="dot" />{{ checking === peer.id ? '检查中' : status(peer.status).label }}</button>
          <strong class="name">{{ peer.name }}</strong>
          <span class="muted">{{ aiLabel(peer.manifest?.configured_provider) }}</span>
          <span class="muted url" :title="peer.url">{{ peer.url }}</span>
          <span class="ops">
            <el-button size="small" link @click="openEdit(peer)">编辑</el-button>
            <el-button size="small" link type="danger" @click="remove(peer)">断开</el-button>
          </span>
        </div>
      </div>
      <p v-else class="muted">还没有连接其他设备。在另一台设备的灵网里点「复制本机配置」，回到这里点「添加设备」。</p>
    </section>

    <el-dialog v-model="pasteDialog.open" title="添加设备" width="520px">
      <p class="muted">粘贴另一台设备「复制本机配置」得到的内容，也可以写成 <code>地址#令牌</code>：</p>
      <el-input v-model="pasteDialog.text" type="textarea" :autosize="{ minRows: 6, maxRows: 14 }" placeholder='{"lingnet": 1, "url": "…", "token": "…"}' />
      <template #footer>
        <el-button @click="pasteDialog.open = false">取消</el-button>
        <el-button type="primary" :loading="pasteDialog.saving" :disabled="!pasteDialog.text.trim()" @click="submitImport(pasteDialog.text)">添加并检查连通</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="dialog.open" title="编辑设备" width="480px">
      <el-form label-width="56px">
        <el-form-item label="地址">
          <el-input :model-value="dialog.url" placeholder="https://对方地址/api/lingnet" @update:model-value="onUrlInput" />
        </el-form-item>
        <el-form-item label="令牌"><el-input v-model="dialog.token" type="password" show-password /></el-form-item>
        <el-form-item label="名称"><el-input v-model="dialog.name" placeholder="可不填，默认用对方的名称" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog.open = false">取消</el-button>
        <el-button type="primary" :loading="dialog.saving" :disabled="!dialog.url || !dialog.token" @click="submitPeer">保存并检查连通</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.node-panel { display: flex; flex-direction: column; gap: 16px; max-width: 960px; margin: 0; padding: 16px; }
.card { background: #fff; border: 1px solid #ebeef5; border-radius: 10px; padding: 14px 18px; }
.card header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.card h3 { margin: 0; font-size: 15px; }
.spacer { flex: 1; }
.peers { display: grid; grid-template-columns: max-content max-content max-content minmax(0, max-content) max-content; align-items: center; column-gap: 14px; }
.peer { display: contents; }
.peer > * { padding: 6px 0; border-top: 1px solid #f0f2f5; }
.peer:first-child > * { border-top: 0; }
.name { font-size: 13px; }
.url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ops { display: flex; gap: 2px; white-space: nowrap; }
.state { display: inline-flex; align-items: center; gap: 5px; border: 0; background: none; font: inherit; font-size: 12px; cursor: pointer; color: #909399; }
.state:not(.static):hover { text-decoration: underline; }
.state.static { cursor: default; }
.state .dot { width: 7px; height: 7px; border-radius: 50%; background: #c0c4cc; }
.state.success { color: #67c23a; } .state.success .dot { background: #67c23a; }
.state.warning { color: #e6a23c; } .state.warning .dot { background: #e6a23c; }
.state.danger { color: #f56c6c; } .state.danger .dot { background: #f56c6c; }
.muted { color: #909399; font-size: 12px; }
.bad { color: #f56c6c; }
.fields { display: grid; grid-template-columns: 48px 1fr; align-items: center; gap: 10px 12px; }
.fields label { color: #606266; font-size: 13px; }
.value { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.url { max-width: 420px; }
.ai { width: 180px; }
.secret { font: 12px ui-monospace, Menlo, monospace; background: #f7f9fc; border: 1px solid #e4e7ed; border-radius: 4px; padding: 2px 6px; word-break: break-all; }
.more { margin-top: 14px; border: 0; background: transparent; padding: 0; cursor: pointer; font: inherit; font-size: 13px; color: #606266; }
.more:hover { color: #409eff; }
.form { margin-top: 12px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); column-gap: 16px; }
.hint { margin-left: 8px; color: #909399; font-size: 12px; }
.save { margin-top: 12px; }
</style>
