import { notify } from '@adea-ai/app-ui/lib/notify'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'

import { forgetRoamUsable } from './usable-once'

const HELP =
  'Pi Roam runs your own chats on this computer, with your own provider keys. The provider sees the paths of the folders a chat works in, which can include your account name on this computer. Turning it off stops every chat that is working and ends their terminals. Your chats stay on this computer. The first time, ADEA downloads about 120 MB, which takes about 520 MB on disk.'

const CHIPS: Readonly<
  Record<RoamHostStatus['state'], Readonly<{ label: string; tone: StatusTone }>>
> = {
  off: { label: 'Off', tone: 'neutral' },
  installing: { label: 'Installing', tone: 'pending' },
  starting: { label: 'Starting', tone: 'pending' },
  ready: { label: 'Running', tone: 'success' },
  stopping: { label: 'Stopping', tone: 'pending' },
  failed: { label: 'Not running', tone: 'warning' },
}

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

/** Nobody asked for it, so what it takes and how to say no are on the page itself. */
const BY_DEFAULT =
  'On by default for this computer’s own chats. ADEA downloads it once: about 120 MB, and about 520 MB on disk. Turn it off here if you don’t want it.'

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000)

/** Asked for, but this workspace's chats stay where they are. */
const ELSEWHERE =
  'This workspace is shared, so its chats don’t use Pi Roam yet. Chats in your personal workspace and in this computer’s own workspace do.'

export function roamHostText(status: RoamHostStatus): string | undefined {
  const { state, code, phase, receivedBytes, totalBytes } = status
  if (state === 'failed') return REASONS[code ?? ''] ?? OTHER_REASON
  if (state === 'starting') return 'The first start can take a few minutes. You can keep working.'
  if (state !== 'installing') return undefined
  if (phase === 'unpacking' || phase === 'verifying')
    return 'Downloaded. Unpacking can take a few minutes. You can keep working.'
  if (phase === 'downloading' && totalBytes)
    return `${megabytes(receivedBytes ?? 0)} of ${megabytes(totalBytes)} MB. You can keep working.`
  return undefined
}

/** Settings › Machines, "Pi Roam": the switch, how it is doing, and what to do when it failed. */
export function RoamHostSection(props: {
  /** The saved choice; undefined when there is none. */
  enabled: boolean | undefined
  /** Saves the choice; resolves once it is on disk, or with false when that failed. */
  onEnabledChange: (enabled: boolean) => Promise<unknown>
  host: (action: RoamHostAction) => Promise<RoamHostStatus>
}) {
  const [status, setStatus] = createSignal<RoamHostStatus>()
  const [busy, setBusy] = createSignal(false)
  /** No Roam here can answer for this workspace. */
  const [elsewhere, setElsewhere] = createSignal(false)
  const ask = async (action: RoamHostAction) => {
    try {
      const now = await props.host(action)
      // Turned off, or with new files, Roam shows again that it works before it takes over any chat.
      if (action === 'reinstall' || (action === 'apply' && !now.on)) forgetRoamUsable()
      setStatus(now)
      setElsewhere(false)
    } catch (error) {
      setElsewhere((error as { code?: unknown }).code === 'off')
      setStatus(undefined)
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  createEffect(
    () => {
      const now = status()
      return !now || now.state === (now.on ? 'ready' : 'off')
    },
    (settled) => {
      // Faster while something is under way; slowly otherwise, as Roam can also end by itself.
      timer = setInterval(() => void ask('status'), settled ? 10_000 : 1_000)
      return () => clearInterval(timer)
    }
  )
  onCleanup(() => clearInterval(timer))
  // To look at it here is a first need of it.
  void ask('begin')

  const enabled = () => props.enabled ?? status()?.byDefault ?? false
  const act = async (action: RoamHostAction, before?: () => Promise<unknown>) => {
    setBusy(true)
    try {
      const saved = await before?.()
      // Also when it failed: Roam follows what is on disk, whichever choice that is.
      await ask(action)
      if (saved === false) throw new Error('not_saved')
    } catch {
      notify('error', 'Couldn’t change it. Try again.', { key: 'roam-host' })
    } finally {
      setBusy(false)
    }
  }
  const failed = () => status()?.state === 'failed'
  const text = () => {
    const now = status()
    // While a choice is being saved the status is still the one from before it.
    if (props.enabled && !busy() && (elsewhere() || (now && !now.on && now.state === 'off')))
      return ELSEWHERE
    const doing = now && roamHostText(now)
    return props.enabled === undefined && now?.byDefault && now.state !== 'ready'
      ? [doing, BY_DEFAULT].filter(Boolean).join(' ')
      : doing
  }
  return (
    <SettingsSection title="Pi Roam" help={HELP}>
      <SettingsRow label="Run my chats with Pi Roam" description={text()}>
        <div class="flex items-center gap-2">
          <Show when={status()}>
            {(now) => (
              <StatusChip
                tone={CHIPS[now().state].tone}
                label={CHIPS[now().state].label}
                data-roam-status={now().state}
              />
            )}
          </Show>
          <Switch
            checked={enabled()}
            disabled={busy()}
            onChange={(next) => void act('apply', () => props.onEnabledChange(next))}
            aria-label="Run my chats with Pi Roam"
            children={false}
          />
        </div>
      </SettingsRow>
      <Show when={enabled() && failed() && status()?.code !== 'unsupported'}>
        <SettingsRow label="Pi Roam isn’t running">
          <div class="flex items-center gap-2">
            {/* New files of Roam bring no place back. */}
            <Show when={status()?.code !== 'place_gone'}>
              <Button
                size="sm"
                variant="outline"
                disabled={busy()}
                onClick={() => void act('reinstall')}
              >
                Reinstall
              </Button>
            </Show>
            <Button size="sm" disabled={busy()} onClick={() => void act('retry')}>
              Try again
            </Button>
          </div>
        </SettingsRow>
      </Show>
    </SettingsSection>
  )
}
