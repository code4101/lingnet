/** The published same-origin mount uses the host account and session renewal. */
export function isHostPath(path: string) {
  return path.startsWith('/lingnet/') || path.startsWith('/api/lingnet2/')
}
