// How this computer's Pi Roam is doing, in words, and followed until it runs.
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import { type Accessor, createEffect, createSignal } from 'solid-js'

/** What went wrong and what helps, for the codes a person can do something about. */
const REASONS: Readonly<Record<string, string>> = {
  offline: 'Couldn’t download Pi Roam. Connect to the internet and try again.',
  download_failed: 'Couldn’t download Pi Roam. Try again later.',
  verification_failed: 'The download was damaged, so nothing was installed. Try again.',
  disk_full: 'There isn’t enough free space. Free about 1 GB and try again.',
  in_use: 'Pi Roam’s files are in use. Restart ADEA and try again.',
  unsupported: 'Pi Roam isn’t available for this computer.',
  stop_unconfirmed: 'ADEA couldn’t confirm that every chat stopped. Try again.',
  place_gone:
    'The place that holds this workspace’s chats was archived or removed in Pi Roam. ADEA uses no other. Restore it there, then try again.',
  places_unreadable: 'ADEA couldn’t read which chats belong to this workspace.',
}
const OTHER_REASON = 'Pi Roam couldn’t start. Try again, or reinstall it.'

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000)

export function roamHostText(status: RoamHostStatus): string | undefined {
  const { state, code, phase, receivedBytes, totalBytes, waiting } = status
  if (state === 'failed') return REASONS[code ?? ''] ?? OTHER_REASON
  if (waiting)
    return 'ADEA downloads it when an agent is first needed: about 120 MB, which takes about 520 MB on disk.'
  if (state === 'starting') return 'The first start can take a few minutes. You can keep working.'
  if (state !== 'installing') return undefined
  if (phase === 'unpacking' && totalBytes)
    return `Downloaded. Unpacking: ${Math.floor((100 * (receivedBytes ?? 0)) / totalBytes)}%. This can take a few minutes. You can keep working.`
  if (phase === 'verifying') return 'Unpacked. Checking it now. You can keep working.'
  if (phase === 'downloading' && totalBytes)
    return `${megabytes(receivedBytes ?? 0)} of ${megabytes(totalBytes)} MB. You can keep working.`
  return undefined
}

/** Why nothing can be sent to it yet, while that is so. */
export function roamHostBlocked(status: RoamHostStatus | undefined): string | undefined {
  if (!status || status.state === 'ready') return undefined
  const now =
    status.state === 'installing'
      ? 'Pi Roam is being installed.'
      : status.state === 'starting'
        ? 'Pi Roam is starting.'
        : status.state === 'failed'
          ? 'Pi Roam isn’t running.'
          : 'Pi Roam isn’t running yet.'
  return [now, roamHostText(status)].filter(Boolean).join(' ')
}

/** Asks how it is doing until it runs. */
export function followRoamHost(
  host: Accessor<((action: RoamHostAction) => Promise<RoamHostStatus>) | undefined>
): Accessor<RoamHostStatus | undefined> {
  const [status, setStatus] = createSignal<RoamHostStatus>()
  createEffect(host, (ask) => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const now = await ask?.('status').catch(() => undefined)
      if (!current) return
      setStatus(now)
      if (ask && now?.state !== 'ready') timer = setTimeout(read, 2_000)
    }
    void read()
    return () => {
      current = false
      clearTimeout(timer)
    }
  })
  return status
}
