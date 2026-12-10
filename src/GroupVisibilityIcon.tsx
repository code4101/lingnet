/** 「显示分组」用：文件夹里一只眼睛，和旁边的「新建分组」同属文件夹语义，眼睛表示只控制显隐。 */
export function GroupVisibilityIcon({ size = 16 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1.7 4.6c0-.55.45-1 1-1h2.9l1.2 1.4h6.3c.55 0 1 .45 1 1v6.4c0 .55-.45 1-1 1H2.7c-.55 0-1-.45-1-1V4.6Z" />
    <path d="M4.6 8.1c.5-.75 1.35-1.2 2.3-1.2s1.8.45 2.3 1.2c-.5.75-1.35 1.2-2.3 1.2s-1.8-.45-2.3-1.2Z" />
    <circle cx="6.9" cy="8.1" r=".75" fill="currentColor" stroke="none" />
  </svg>
}
