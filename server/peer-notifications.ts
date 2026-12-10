import { hostCommand } from './host-command.ts'

export type PeerMessageNotification = (senderId: string, senderName: string, text: string) => void

export function peerNotifications(command: string | undefined, enabled: () => boolean) {
  const launch = hostCommand(command, '节点通知命令')
  if (!launch) return undefined
  let delivery = Promise.resolve()
  let pending = 0
  let closing = false
  return {
    show(sender: string, text: string, limit = 100) {
      if (closing || !enabled() || pending >= 64) return
      const title = Array.from('灵网 · ' + (sender || '其他设备')).slice(0, 80).join('')
      const body = Array.from(text).slice(0, limit).join('')
      pending++
      // Notification delivery is best-effort and never determines a network receipt.
      delivery = delivery.then(async () => {
        if (!closing && enabled()) await launch(JSON.stringify({ title, body }))
      }).catch(() => {}).finally(() => { pending-- })
    },
    close() { closing = true; return delivery },
  }
}
