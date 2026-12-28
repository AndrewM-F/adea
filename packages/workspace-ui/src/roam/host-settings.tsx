import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'

import { roamHostText } from './host-status'

const HELP =
  'Pi Roam runs ADEA’s agents on this computer, with your own provider keys. The provider sees the paths of the folders a chat works in, which can include your account name on this computer. The first time, ADEA downloads about 120 MB, which takes about 520 MB on disk.'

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

/** Settings › Machines, "Pi Roam": how it is doing, and what to do when it failed. */
export function RoamHostSection(props: {
  host: (action: RoamHostAction) => Promise<RoamHostStatus>
}) {
  const [status, setStatus] = createSignal<RoamHostStatus>()
  const [busy, setBusy] = createSignal(false)
  /** This computer runs no agents. */
  const [none, setNone] = createSignal(false)
  const ask = async (action: RoamHostAction) => {
    try {
      setStatus(await props.host(action))
      setNone(false)
    } catch (error) {
      setNone((error as { code?: unknown }).code === 'off')
      setStatus(undefined)
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  createEffect(
    () => {
      const now = status()
      return !now || now.state === 'ready' || now.state === 'off'
    },
    (settled) => {
      // Faster while something is under way; slowly otherwise, as Roam can also end by itself.
      timer = setInterval(() => void ask('status'), settled ? 10_000 : 1_000)
      return () => clearInterval(timer)
    }
  )
  onCleanup(() => clearInterval(timer))
  void ask('status')

  const act = async (action: RoamHostAction) => {
    setBusy(true)
    await ask(action)
    setBusy(false)
  }
  const failed = () => status()?.state === 'failed'
  const text = () => {
    const now = status()
    if (none()) return 'This computer runs no agents. They work on the machine you paired.'
    return now && roamHostText(now)
  }
  return (
    <SettingsSection title="Pi Roam" help={HELP}>
      <SettingsRow label="Pi Roam on this computer" description={text()}>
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
          <Show when={status()?.waiting}>
            <Button size="sm" variant="outline" disabled={busy()} onClick={() => void act('begin')}>
              Download
            </Button>
          </Show>
        </div>
      </SettingsRow>
      <Show when={failed() && status()?.code !== 'unsupported'}>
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
