import { notifyError } from '@adea-ai/app-ui/lib/notify'

let failing = false

/**
 * Runs a write of something the person changed on Home. Storage can be full or blocked: Home then
 * keeps the change until it closes, and says so once, until a write works again.
 */
export function storeHome(write: () => void): void {
  try {
    write()
    failing = false
  } catch {
    if (failing) return
    failing = true
    notifyError('Couldn’t save your Home changes', {
      key: 'home-storage',
      description: 'Storage on this device is full or blocked.',
    })
  }
}
