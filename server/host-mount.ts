export function hostMount(value: string | undefined) {
  if (!value || value === '/') return ''
  if (value.length > 160 || !/^(?:\/[a-zA-Z0-9_-]+)+$/.test(value)) {
    throw new Error('LINGNET_MOUNT_PATH 须为不带末尾斜杠的同源路径')
  }
  return value
}

export function mountedPath(pathname: string, mount: string) {
  if (!mount) return pathname
  return pathname.startsWith(mount + '/') ? pathname.slice(mount.length) : undefined
}
