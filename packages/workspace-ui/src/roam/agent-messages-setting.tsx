import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { RoamAgentMessages, RoamAgentMessagesOps } from '@adea-ai/types/roam/agent-messages'
import { type RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createEffect, createSignal, Show } from 'solid-js'

export function agentMessagesFailure(error: unknown): string {
  if (error instanceof RoamError) {
    if (error.code === 'off') return 'Pi Roam is off for this workspace.'
    if (error.reason === 'workspace_spend_unavailable')
      return 'Agents can’t message each other on work this workspace pays for.'
    if (error.reason === 'spend_limit_reached')
      return 'Your spending limit is reached. Raise it in Settings first.'
    if (error.reason === 'spend_not_counted')
      return 'ADEA can’t count what is spent here, so this can’t start work. Only an owner of this Pi Roam gets a count.'
    if (error.code === 'forbidden') return 'You can’t change this here.'
  }
  return 'Couldn’t change agent messages. Try again.'
}

/**
 * Whether a workspace's agents may write to each other. Off until a person turns it on, because a
 * message starts the other agent's work without asking again.
 */
export function RoamAgentMessagesSetting(props: { roam: RoamConnection<RoamAgentMessagesOps> }) {
  const [status, setStatus] = createSignal<RoamAgentMessages>()
  const [failed, setFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let latest = 0
  const read = async (roam: RoamConnection<RoamAgentMessagesOps>) => {
    const mine = ++latest
    setFailed(false)
    try {
      const next = await roam.call('agentMessages.status', {})
      if (mine === latest) setStatus(next)
    } catch {
      if (mine === latest) setFailed(true)
    }
  }
  createEffect(
    () => props.roam,
    (roam) => {
      setStatus(undefined)
      setBusy(false)
      void read(roam)
      return () => {
        latest += 1
      }
    }
  )
  const change = async (next: Pick<RoamAgentMessages, 'on' | 'read' | 'stop'>) => {
    if (busy()) return
    const { roam } = props
    const mine = ++latest
    setBusy(true)
    try {
      const done = next.on
        ? await roam.call('agentMessages.turnOn', { read: next.read, stop: next.stop })
        : await roam.call('agentMessages.turnOff', {})
      if (mine === latest) setStatus(done)
    } catch (error) {
      if (mine !== latest) return
      notifyError(agentMessagesFailure(error), { key: 'roam-agent-messages-failed' })
      // The change may have been made in part or in full, so show what holds now.
      await read(roam)
    } finally {
      if (roam === props.roam) setBusy(false)
    }
  }
  return (
    <Show
      when={status()}
      fallback={
        <Show
          when={failed()}
          fallback={
            <div class="p-4">
              <LoadingSkeleton label="Loading agent messages" shape="lines" count={1} />
            </div>
          }
        >
          <SettingsRow
            label="Agents can message each other"
            description="Couldn’t load this setting."
          >
            <Button size="sm" variant="outline" onClick={() => void read(props.roam)}>
              Try again
            </Button>
          </SettingsRow>
        </Show>
      }
    >
      {(now) => (
        <>
          <SettingsRow
            label="Agents can message each other"
            description="A message starts the other agent’s work without asking you, and that work costs money."
            help="Only between sessions of this workspace. Private sessions take only replies. Stopping a session does not stop work it passed on: stop the other session too."
          >
            <Switch
              checked={now().on}
              disabled={busy()}
              onChange={(on: boolean) => void change({ on, read: on, stop: false })}
              aria-label="Agents can message each other"
              children={false}
            />
          </SettingsRow>
          <Show when={now().on}>
            <SettingsRow label="Read each other’s answers">
              <Switch
                checked={now().read}
                disabled={busy()}
                onChange={(allowed: boolean) => void change({ ...now(), read: allowed })}
                aria-label="Read each other’s answers"
                children={false}
              />
            </SettingsRow>
            <SettingsRow label="Stop each other’s work">
              <Switch
                checked={now().stop}
                disabled={busy()}
                onChange={(allowed: boolean) => void change({ ...now(), stop: allowed })}
                aria-label="Stop each other’s work"
                children={false}
              />
            </SettingsRow>
          </Show>
        </>
      )}
    </Show>
  )
}
