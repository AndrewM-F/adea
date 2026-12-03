/*
 * Settings › Machines › Who can control this machine (adea#313): the grants
 * this machine holds for the peers that send it work, with Revoke, and the
 * machines this app controls. Control is a grant the controlled machine keeps,
 * so revoking here is what stops a peer, whichever way it connected.
 */
import type { MachineControlGrant, MachineControlLink } from '@adea-ai/types/dev-runtime'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { For, Show, createSignal, onCleanup } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import { createShownResource, sameKey } from '../shown-resource'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'

const VIA_LABEL: Record<MachineControlGrant['via'], string> = {
  direct: 'Paired directly',
  account: 'Your account',
  ssh: 'SSH',
}

const REVERSE_LABEL: Record<NonNullable<MachineControlLink['reverse']>, string> = {
  offered: 'Waiting for it to accept control of this machine',
  not_listening: 'Run adea serve --listen here so it can control this machine',
  refused: 'It did not take the offer to control this machine',
}

/** What a grant row says under the peer's name. */
export function grantDescription(grant: MachineControlGrant): string {
  const access = grant.access === 'full' ? 'Can run work' : 'Can read history'
  const parts = [access, VIA_LABEL[grant.via]]
  if (grant.direction === 'both') parts.push('Both ways')
  if (grant.peerCode) parts.push(grant.peerCode)
  return parts.join(' · ')
}

/** The reads and the one action, apart from rendering so they test without a DOM. */
export function createControlLinksController(readContext: DevUtilityContextReader) {
  const fences = createDevUtilityFenceSource(() => readContext())
  onCleanup(() => fences.dispose())
  const [tick, setTick] = createSignal(0)
  const [busy, setBusy] = createCurrentSignal(false)
  const [error, setError] = createSignal<string | undefined>()
  const key = () => {
    const current = readContext()
    return current.runtime.state().status === 'ready' && current.scope
      ? { key: devUtilityContextKey(current), tick: tick() }
      : undefined
  }
  const fenceFor = (wanted: string) => {
    const fence = fences.capture('scope')
    return fence && devUtilityContextKey(fence.context) === wanted ? fence : undefined
  }
  const page = <T,>(operation: 'dev.machine.grantList' | 'dev.machine.linkList') =>
    createShownResource(
      key,
      async ({ key: wanted }) => {
        const fence = fenceFor(wanted)
        if (!fence) return { contextKey: undefined, items: [] as readonly T[] }
        try {
          const result = await readDevUtilityCommand<{ items: readonly T[] }>(fence, operation, {})
          return { contextKey: wanted, items: result?.items ?? [] }
        } catch {
          // A host without grants lists none.
          return { contextKey: wanted, items: [] as readonly T[] }
        }
      },
      sameKey
    )
  const [grants] = page<MachineControlGrant>('dev.machine.grantList')
  const [links] = page<MachineControlLink>('dev.machine.linkList')
  const current = <T,>(
    value: { contextKey: string | undefined; items: readonly T[] } | undefined
  ): readonly T[] =>
    value?.contextKey !== undefined && value.contextKey === key()?.key ? value.items : []

  const revoke = async (id: string) => {
    const fence = fences.capture('scope')
    if (!fence || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await executeDevUtilityCommand(fence, 'dev.machine.grantRevoke', { id })
      setTick((value) => value + 1)
    } catch (failure) {
      if (!isDevUtilityContextChanged(failure)) setError("Couldn't revoke that access.")
    } finally {
      setBusy(false)
    }
  }

  return {
    grants: () => current(grants()),
    links: () => current(links()),
    busy,
    error,
    revoke,
  }
}

export function ControlLinksPane(props: {
  grants: readonly MachineControlGrant[]
  links: readonly MachineControlLink[]
  busy: boolean
  error?: string | undefined
  onRevoke: (id: string) => void
}) {
  const live = () => props.grants.filter((grant) => grant.revokedAt === undefined)
  return (
    <>
      <SettingsSection
        title="Who can control this machine"
        bodyLayout="content"
        aria-label="Who can control this machine"
      >
        <Show
          when={live().length > 0}
          fallback={
            <EmptyDescription role="status">
              No other machine can control this one.
            </EmptyDescription>
          }
        >
          <ul aria-label="Machines that can control this one">
            <For each={live()}>
              {(grant) => (
                <li>
                  <ListRowControl
                    as="div"
                    description={grantDescription(grant)}
                    trailing={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={props.busy}
                        aria-label={`Revoke ${grant.peerLabel}`}
                        onClick={() => props.onRevoke(grant.id)}
                      >
                        Revoke
                      </Button>
                    }
                  >
                    {grant.peerLabel}
                  </ListRowControl>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={props.error}>
          {(message) => <EmptyDescription role="alert">{message()}</EmptyDescription>}
        </Show>
      </SettingsSection>
      <Show when={props.links.length > 0}>
        <SettingsSection
          title="This machine controls"
          bodyLayout="content"
          aria-label="This machine controls"
        >
          <ul aria-label="Machines this one controls">
            <For each={props.links}>
              {(link) => (
                <li>
                  <ListRowControl
                    as="div"
                    {...(link.reverse ? { description: REVERSE_LABEL[link.reverse] } : {})}
                  >
                    <span class="flex items-center gap-2">
                      {link.name}
                      <Show when={link.direction === 'both'}>
                        <StatusChip label="Both ways" tone="info" />
                      </Show>
                      <Show when={link.direction === 'it-controls-this'}>
                        <StatusChip label="It controls this machine" tone="info" />
                      </Show>
                    </span>
                  </ListRowControl>
                </li>
              )}
            </For>
          </ul>
        </SettingsSection>
      </Show>
    </>
  )
}

export function ControlLinksSection(props: { context: DevUtilityContextReader }) {
  const control = createControlLinksController(() => props.context())
  return (
    <ControlLinksPane
      grants={control.grants()}
      links={control.links()}
      busy={control.busy()}
      error={control.error()}
      onRevoke={(id) => void control.revoke(id)}
    />
  )
}
