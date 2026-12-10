const STORAGE_KEY = 'lingnet:last-route'
const WORKSPACE_HOME = '#sessions'

function validRoute(hash: string) {
  return hash === WORKSPACE_HOME || hash.startsWith(WORKSPACE_HOME + '/') ||
    hash === '#collection' || hash.startsWith('#collection/') ||
    hash === '#node' || hash.startsWith('#node/')
}

/** 记住最后停留的会话/收集视图；回到工作区首页时清空，避免下次又弹回旧会话。 */
export function rememberLastRoute(hash: string, storage: Storage = localStorage) {
  try {
    if (!hash || hash === WORKSPACE_HOME) storage.removeItem(STORAGE_KEY)
    else if (validRoute(hash) && hash.length <= 512) storage.setItem(STORAGE_KEY, hash)
  } catch { /* Private mode or a disabled storage must not block navigation. */ }
}

export function readLastRoute(storage: Storage = localStorage) {
  try {
    const saved = storage.getItem(STORAGE_KEY)
    return saved && saved.length <= 512 && validRoute(saved) ? saved : ''
  } catch {
    return ''
  }
}

/** 默认入口没有指定具体位置时，恢复上次停留的地址；显式深链接始终优先。 */
export function restoreLastRoute(hash: string, storage: Storage = localStorage) {
  if (hash && hash !== WORKSPACE_HOME) return hash
  return readLastRoute(storage) || hash || WORKSPACE_HOME
}
