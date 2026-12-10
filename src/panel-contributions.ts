/**
 * 合并面板贡献。装配表对「当前不可用」的工具返回 undefined/false，
 * 这些条目不能写进结果，否则会覆盖别处已经装配的同名面板。
 */
export function overlayPanels<Key extends string, Panel>(
  base: Partial<Record<Key, Panel>>,
  contributions: Partial<Record<Key, Panel>>,
): Partial<Record<Key, Panel>> {
  const merged = { ...base }
  for (const key of Object.keys(contributions) as Key[]) {
    const panel = contributions[key]
    if (panel !== undefined && panel !== false) merged[key] = panel
  }
  return merged
}
