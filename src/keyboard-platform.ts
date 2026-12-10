/** 快捷键取决于浏览器所在设备，不取决于会话运行节点的操作系统（与一代 keyboardPlatform.ts 一致）。 */
export function modifierLabel(client: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } }): '⌘' | 'Ctrl' {
  const platform = client.userAgentData?.platform || client.platform || client.userAgent || ''
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘' : 'Ctrl'
}
export const shortcutModifier = modifierLabel(typeof navigator === 'undefined' ? {} : navigator)
