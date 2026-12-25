/*
 * Settings › Machines › Who can control this machine (adea#313): the grants
 * this machine holds for the peers that send it work, with Revoke, and the
 * machines this app controls. Control is a grant the controlled machine keeps,
 * so revoking here is what stops a peer, whichever way it connected.
 *
 * An SSH machine's Permissions page lists the same peers under "Who can use it": control of this
 * machine reaches its SSH machines only through a grant naming each one (adea#313), which this
 * machine keeps and checks before it dials.
 */
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { MachineControlGrant, MachineControlLink } from '@adea-ai/types/dev-runtime'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { HostKindIcon, HostRow } from '@adea-ai/workspace-nav/host-mark'
import { AppWindow, Bot } from '@lucide/solid'
import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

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
  account: 'Through your account',
  ssh: 'Over SSH',
}

const REVERSE_LABEL: Record<NonNullable<MachineControlLink['reverse']>, string> = {
  offered: 'Waiting for it to accept control of this computer',
  not_listening: 'Run adea serve --listen here so it can control this computer',
  refused: 'It did not take the offer to control this computer',
}

/**
 * What a grant row says after the peer's name: how it connects, and whether this machine controls
 * it too. Its key's code is left to the end, where the person compares it only if they need to.
 */
export function grantDescription(grant: MachineControlGrant): string {
  const parts =
    grant.peerKind === 'octy'
      ? ['Workspace agent']
      : [grant.peerKind === 'session' ? 'Session' : 'Machine', VIA_LABEL[grant.via]]
  if (grant.direction === 'both') parts.push('Both ways')
  if (grant.peerCode && !grant.peerLabel.includes(grant.peerCode)) parts.push(grant.peerCode)
  return parts.join(' · ')
}

/** One peer's grants, listed as one row: a machine once however many ways it connects. */
export type GrantGroup = Readonly<{
  key: string
  label: string
  grants: readonly MachineControlGrant[]
}>

/**
 * Groups the live grants by the machine they are for, so a computer that controls this one through
 * the account and over SSH (or from two installs of Adea) is listed once. A machine is known by the
 * name its grants carry; sessions and Octy stay one row per grant.
 */
export function grantsByMachine(grants: readonly MachineControlGrant[]): GrantGroup[] {
  const groups = new Map<string, MachineControlGrant[]>()
  for (const grant of grants) {
    const key =
      grant.peerKind === 'machine' ? `machine:${grant.peerLabel.trim().toLowerCase()}` : grant.id
    groups.set(key, [...(groups.get(key) ?? []), grant])
  }
  return [...groups].map(([key, members]) => ({
    key,
    label: members[0]!.peerLabel,
    grants: members,
  }))
}

/** What a machine row with several grants says: how it connects, each way once. */
export function grantGroupDescription(group: GrantGroup): string {
  if (group.grants.length === 1) return grantDescription(group.grants[0]!)
  const ways = [...new Set(group.grants.map((grant) => VIA_LABEL[grant.via]))]
  const both = group.grants.some((grant) => grant.direction === 'both')
  return ['Machine', ...ways, ...(both ? ['Both ways'] : [])].join(' · ')
}

/** Why grants could not be read: undefined for a runtime that keeps none, so it lists none. */
function grantsFailure(error: unknown): string | undefined {
  const code = (error as { error?: { code?: unknown } } | null)?.error?.code
  return code === 'capability_unavailable' ? undefined : "Couldn't read who has access."
}

/** The reads and the one action, apart from rendering so they test without a DOM. */
export function createControlLinksController(readContext: DevUtilityContextReader) {
  const fences = createDevUtilityFenceSource(() => readContext())
  onCleanup(() => fences.dispose())
  const [tick, setTick] = createSignal(0)
  const [busy, markBusy] = createCurrentSignal(false)
  const setBusy = keepFocusWhile(markBusy)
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
        if (!fence) return { contextKey: undefined, items: [] as readonly T[], failure: undefined }
        try {
          const result = await readDevUtilityCommand<{ items: readonly T[] }>(fence, operation, {})
          return { contextKey: wanted, items: result?.items ?? [], failure: undefined }
        } catch (refusal) {
          return {
            contextKey: wanted,
            items: [] as readonly T[],
            failure: grantsFailure(refusal),
          }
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

  /** Revokes one grant, or every grant of one machine: one that is refused never stops the rest. */
  const revoke = async (ids: string | readonly string[]) => {
    const fence = fences.capture('scope')
    if (!fence || busy()) return
    setBusy(true)
    setError(undefined)
    for (const id of typeof ids === 'string' ? [ids] : ids)
      try {
        const left = await executeDevUtilityCommand<MachineControlGrant>(
          fence,
          'dev.machine.grantRevoke',
          { id }
        )
        // Adea Server revokes its own grants: past a short wait the shell answers with it unrevoked.
        if (left.revokedAt === undefined)
          setError("ADEA Server hasn't revoked that access yet. Check that it is running.")
      } catch (failure) {
        if (!isDevUtilityContextChanged(failure)) setError("Couldn't revoke that access.")
      }
    setTick((value) => value + 1)
    setBusy(false)
  }

  return {
    grants: () => current(grants()),
    /** Why the grants could not be read, when they could not. */
    readError: () => {
      const value = grants()
      return value?.contextKey === key()?.key ? value?.failure : undefined
    },
    links: () => current(links()),
    busy,
    error,
    revoke,
  }
}

/** Why the section matters, behind its help icon. */
const GRANTS_HELP =
  'Machines and sessions listed here can send this computer work: run agents and terminals, or only read history. Revoke one to stop it, however it connected.'

/** A grant's mark: a machine's kind, a window for a browser, phone or app session, or Octy's. */
function GrantIcon(props: { grant: MachineControlGrant }) {
  return (
    <Show when={props.grant.peerKind !== 'octy'} fallback={<Bot aria-hidden="true" />}>
      <Show
        when={props.grant.peerKind === 'session'}
        fallback={<HostKindIcon kind={props.grant.via === 'ssh' ? 'server' : 'desktop'} />}
      >
        <AppWindow aria-hidden="true" />
      </Show>
    </Show>
  )
}

export function ControlLinksPane(props: {
  grants: readonly MachineControlGrant[]
  links: readonly MachineControlLink[]
  busy: boolean
  error?: string | undefined
  readError?: string | undefined
  /** Revokes one grant, or every grant of one machine. */
  onRevoke: (ids: string | readonly string[]) => void
}) {
  const live = () => props.grants.filter((grant) => grant.revokedAt === undefined)
  const groups = () => grantsByMachine(live())
  createNoticeToast(() => props.error, { key: 'control-links-error' })
  let section: HTMLElement | undefined
  // A revoked row leaves with the button that had focus: the next Revoke, or the section, takes it.
  createEffect(
    () => groups().length,
    (count, before) => {
      if (before !== undefined && count < before)
        focusWhenDrawn(
          () => section?.querySelector<HTMLElement>('li button') ?? section?.querySelector('button')
        )
    }
  )
  return (
    <>
      <SettingsSection
        ref={(element) => (section = element)}
        title="Who can control this computer?"
        help={GRANTS_HELP}
        aria-label="Who can control this computer"
      >
        <Show
          when={live().length > 0}
          fallback={
            <EmptyDescription role="status">
              {props.readError ?? 'No other machine can control this one.'}
            </EmptyDescription>
          }
        >
          <ul
            aria-label="Machines that can control this one"
            class="flex flex-col divide-y divide-border"
          >
            <For each={groups()}>
              {(group) => {
                const full = () => group.grants.some((grant) => grant.access === 'full')
                return (
                  <li>
                    <HostRow
                      icon={<GrantIcon grant={group.grants[0]!} />}
                      title={group.label}
                      badges={
                        <StatusChip
                          label={full() ? 'Can run work' : 'Can read history'}
                          tone={full() ? 'info' : 'neutral'}
                        />
                      }
                      detail={grantGroupDescription(group)}
                      actions={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-label={`Revoke ${group.label}`}
                          onClick={() =>
                            props.onRevoke(
                              group.grants.length === 1
                                ? group.grants[0]!.id
                                : group.grants.map((grant) => grant.id)
                            )
                          }
                        >
                          Revoke
                        </Button>
                      }
                    />
                  </li>
                )
              }}
            </For>
          </ul>
        </Show>
      </SettingsSection>
      <Show when={props.links.length > 0}>
        <SettingsSection title="This computer controls" aria-label="This computer controls">
          <ul aria-label="Machines this one controls" class="flex flex-col divide-y divide-border">
            <For each={props.links}>
              {(link) => (
                <li>
                  <HostRow
                    icon={<HostKindIcon kind={link.via === 'ssh' ? 'server' : 'desktop'} />}
                    title={link.name}
                    badges={
                      <>
                        <Show when={link.direction === 'both'}>
                          <StatusChip label="Both ways" tone="info" />
                        </Show>
                        <Show when={link.direction === 'it-controls-this'}>
                          <StatusChip label="It controls this computer" tone="info" />
                        </Show>
                      </>
                    }
                    detail={link.reverse ? REVERSE_LABEL[link.reverse] : VIA_LABEL[link.via]}
                  />
                </li>
              )}
            </For>
          </ul>
        </SettingsSection>
      </Show>
    </>
  )
}

/** What a controller may do on one SSH machine through this one. */
export type SshMachineAccess = 'off' | 'view' | 'full'

const ACCESS_OPTIONS: readonly { value: SshMachineAccess; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'view', label: 'View' },
  { value: 'full', label: 'Full' },
]

/**
 * Each of this machine's controllers with its access to one SSH machine: Off, View or Full. The
 * grant there is kept by this machine, so changing it here takes effect on the next request.
 */
export function createSshMachineGrantsController(
  readContext: DevUtilityContextReader,
  target: () => string
) {
  const fences = createDevUtilityFenceSource(() => readContext())
  onCleanup(() => fences.dispose())
  const [tick, setTick] = createSignal(0)
  const [busy, markBusy] = createCurrentSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  const [error, setError] = createSignal<string | undefined>()
  const key = () => {
    const current = readContext()
    return current.runtime.state().status === 'ready' && current.scope
      ? { key: `${devUtilityContextKey(current)}\0${target()}`, tick: tick() }
      : undefined
  }
  const [lists] = createShownResource(
    key,
    async ({ key: wanted }) => {
      const fence = fences.capture('scope')
      if (!fence || `${devUtilityContextKey(fence.context)}\0${target()}` !== wanted)
        return { contextKey: undefined, controllers: [], there: [], failure: undefined }
      try {
        const [here, there] = await Promise.all([
          readDevUtilityCommand<{ items: readonly MachineControlGrant[] }>(
            fence,
            'dev.machine.grantList',
            {}
          ),
          readDevUtilityCommand<{ items: readonly MachineControlGrant[] }>(
            fence,
            'dev.machine.grantList',
            { target: target() }
          ),
        ])
        return {
          contextKey: wanted,
          controllers: (here?.items ?? []).filter((grant) => grant.revokedAt === undefined),
          there: (there?.items ?? []).filter((grant) => grant.revokedAt === undefined),
          failure: undefined,
        }
      } catch (refusal) {
        return { contextKey: wanted, controllers: [], there: [], failure: grantsFailure(refusal) }
      }
    },
    sameKey
  )
  const current = () => {
    const value = lists()
    return value?.contextKey !== undefined && value.contextKey === key()?.key ? value : undefined
  }
  /** A controller's access there, from the grant made from its grant here. */
  const accessOf = (controller: MachineControlGrant): SshMachineAccess =>
    current()?.there.find((grant) => grant.controllerGrantId === controller.id)?.access ?? 'off'

  const setAccess = async (controller: MachineControlGrant, access: SshMachineAccess) => {
    const fence = fences.capture('scope')
    if (!fence || busy() || accessOf(controller) === access) return
    const existing = current()?.there.find((grant) => grant.controllerGrantId === controller.id)
    setBusy(true)
    setError(undefined)
    try {
      if (access === 'off') {
        if (existing)
          await executeDevUtilityCommand(fence, 'dev.machine.grantRevoke', { id: existing.id })
      } else
        await executeDevUtilityCommand(fence, 'dev.machine.grantSet', {
          grantId: controller.id,
          target: target(),
          access,
        })
      setTick((value) => value + 1)
    } catch (failure) {
      if (!isDevUtilityContextChanged(failure)) setError("Couldn't change that access.")
    } finally {
      setBusy(false)
    }
  }

  return {
    controllers: () => current()?.controllers ?? [],
    readError: () => current()?.failure,
    accessOf,
    busy,
    error,
    setAccess,
  }
}

/** Why the section matters, behind its help icon. */
const SSH_GRANTS_HELP =
  'Machines and sessions that control this computer can use this SSH machine only with access here. View reads its sessions; Full runs work on it.'

export function SshMachineGrantsPane(props: {
  /** The SSH machine's name, as Settings shows it. */
  machine: string
  controllers: readonly MachineControlGrant[]
  accessOf: (controller: MachineControlGrant) => SshMachineAccess
  busy: boolean
  error?: string | undefined
  readError?: string | undefined
  onSetAccess: (controller: MachineControlGrant, access: SshMachineAccess) => void
}) {
  createNoticeToast(() => props.error, { key: `ssh-machine-grants-error-${props.machine}` })
  return (
    <SettingsSection title="Who can use it" help={SSH_GRANTS_HELP} aria-label="Who can use it">
      <Show
        when={props.controllers.length > 0}
        fallback={
          <EmptyDescription role="status">
            {props.readError ?? 'Only you can use this machine.'}
          </EmptyDescription>
        }
      >
        <ul
          aria-label={`Who can use ${props.machine}`}
          class="flex flex-col divide-y divide-border"
        >
          <For each={props.controllers} keyed={(grant) => grant.id}>
            {(grant) => (
              <li>
                <HostRow
                  icon={<GrantIcon grant={grant()} />}
                  title={grant().peerLabel}
                  detail={grantDescription(grant())}
                  actions={
                    <NativeSelect
                      size="sm"
                      aria-label={`Access for ${grant().peerLabel}`}
                      disabled={props.busy}
                      value={props.accessOf(grant())}
                      // Never wider than its access to this computer.
                      options={ACCESS_OPTIONS.map((option) => ({
                        ...option,
                        disabled: option.value === 'full' && grant().access !== 'full',
                      }))}
                      onChange={(event) =>
                        props.onSetAccess(grant(), event.currentTarget.value as SshMachineAccess)
                      }
                    />
                  }
                />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </SettingsSection>
  )
}

export function SshMachineGrantsSection(props: {
  context: DevUtilityContextReader
  /** The SSH machine's host id (`ssh:<name>`). */
  target: string
  machine: string
}) {
  const grants = createSshMachineGrantsController(
    () => props.context(),
    () => props.target
  )
  return (
    <SshMachineGrantsPane
      machine={props.machine}
      controllers={grants.controllers()}
      accessOf={grants.accessOf}
      busy={grants.busy()}
      error={grants.error()}
      readError={grants.readError()}
      onSetAccess={(controller, access) => void grants.setAccess(controller, access)}
    />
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
      readError={control.readError()}
      onRevoke={(ids) => void control.revoke(ids)}
    />
  )
}
