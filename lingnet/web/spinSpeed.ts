import { ref } from 'vue'

/** 会话转圈的转速：多少个 token 转一圈（按最近一分钟平均吐 token 速度换算，每圈 0.3～4 秒）。按浏览器记住，侧栏和会话下拉共用。 */
const KEY = 'lingnet:sessions:spin-tokens'
export const SPIN_TOKENS_DEFAULT = 20
function read() {
  try { return Number(localStorage.getItem(KEY)) || SPIN_TOKENS_DEFAULT } catch { return SPIN_TOKENS_DEFAULT }
}
export const spinTokens = ref(read())
export function setSpinTokens(value: number) {
  spinTokens.value = Math.max(1, Math.round(value) || SPIN_TOKENS_DEFAULT)
  try { localStorage.setItem(KEY, String(spinTokens.value)) } catch { /* 隐私模式 */ }
}
