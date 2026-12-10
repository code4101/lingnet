/** 小尺寸下用整数像素填充，避免描边落在半像素上造成左右粗细不一致。 */
export function PauseIcon({ size = 12 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="currentColor">
    <rect x="3" y="1" width="2" height="10" rx="1" />
    <rect x="7" y="1" width="2" height="10" rx="1" />
  </svg>
}
