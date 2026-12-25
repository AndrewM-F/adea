/*
 * Settings › Octy › Machines (adea#313): Octy's access on each of the workspace's machines. Octy
 * is a controller like any other, with a key of its own, and each machine keeps and enforces its
 * own grant for it (Off, View or Full).
 *
 * This computer's grant is set here. Its SSH machines are reached only through this computer, so
 * Octy's access there is a grant on the SSH machine (`dev.machine.grantSet`) made from Octy's grant
 * here, never wider. Every other machine keeps its own: it is read here, and changed on that
 * machine, whose person is also asked the first time Octy reaches it.
 */
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type {
  Machine,
  MachineControlGrant,
  OctyMachineAccess,
  PeerMachine,
} from '@adea-ai/types/dev-runtime'
import { sshFolderHostId } from '@adea-ai/types/machine-host'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { HostKindIcon, HostRow } from '@adea-ai/workspace-nav/host-mark'
import { For, Show, createSignal, onCleanup } from 'solid-js'

import { buildDevCommand } from '../browser/command'
import { InfoHint } from './add-machine-picker'
import { createCurrentSignal } from '../current-signal'
import type { DevRuntimeService } from '../platform'
import { createShownResource, sameKey } from '../shown-resource'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  isDevUtilityContextChanged,
  type DevUtilityContext,
  type DevUtilityContextReader,
} from '../utility-context'

export type OctyAccessChoice = OctyMachineAccess['access']

/** What another machine says of Octy there: its access, or that it cannot be read now. */
export type OctyPeerStatus = OctyAccessChoice | 'unknown'

export type OctySshRow = Readonly<{
  /** The SSH machine's host id (`ssh:<name>`). */
  target: string
  name: string
  access: OctyPeerStatus
  /** Octy's grant there, to turn it off. */
  grantId?: string
}>

/** Another machine; `checking` until it answers, which one that is offline may take a while to do. */
export type OctyPeerRow = Readonly<{
  machineId: string
  name: string
  status: OctyPeerStatus | 'checking'
}>

/** Octy's grant on this computer; `unknown` when it could not be read. */
export type OctyHere = OctyMachineAccess | Readonly<{ access: 'unknown'; grantId?: undefined }>

export type OctyMachinesView = Readonly<{
  here: OctyHere
  ssh: readonly OctySshRow[]
  peers: readonly OctyPeerRow[]
}>

const EMPTY: OctyMachinesView = { here: { access: 'off' }, ssh: [], peers: [] }

/**
 * Octy's access on an SSH machine, from the grants there made from its grant here; unknown when
 * either could not be read.
 */
export function sshRow(
  machine: Pick<Machine, 'name' | 'nickname'>,
  here: OctyHere,
  there: readonly MachineControlGrant[] | undefined
): OctySshRow {
  const target = sshFolderHostId(machine.name)
  const grant = here.grantId
    ? there?.find((item) => item.controllerGrantId === here.grantId && item.revokedAt === undefined)
    : undefined
  return {
    target,
    name: machine.nickname ?? machine.name,
    access: grant ? grant.access : there && here.access !== 'unknown' ? 'off' : 'unknown',
    ...(grant ? { grantId: grant.id } : {}),
  }
}

/** Octy's access on another machine, from that machine's answer; unknown when it gave none. */
export function peerStatus(answer: unknown): OctyPeerStatus {
  const access = (answer as { access?: unknown } | null)?.access
  return access === 'off' || access === 'view' || access === 'full' ? access : 'unknown'
}

/** The reads and the two changes, apart from rendering so they test without a DOM. */
export function createOctyMachinesController(
  readContext: DevUtilityContextReader,
  workspaceId: () => string
) {
  const fences = createDevUtilityFenceSource(() => readContext())
  onCleanup(() => fences.dispose())
  const [tick, setTick] = createSignal(0)
  const [busy, markBusy] = createCurrentSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  const [error, setError] = createSignal<string | undefined>()
  /** What each other machine answered, by context and machine. */
  const [answers, setAnswers] = createSignal<Readonly<Record<string, OctyPeerStatus>>>({})
  const key = () => {
    const current = readContext()
    return current.runtime.state().status === 'ready' && current.scope
      ? { key: `${devUtilityContextKey(current)}\0${workspaceId()}`, tick: tick() }
      : undefined
  }
  /** Asks another machine itself, in its own scope, through this computer's link to it. */
  const askPeer = async (context: DevUtilityContext, peer: PeerMachine): Promise<unknown> => {
    if (!peer.scope) return undefined
    const reply = await context.runtime.execute(
      buildDevCommand({
        operation: 'dev.machine.octyGet',
        scope: peer.scope,
        body: { workspaceId: workspaceId() },
      })
    )
    return reply.ok ? reply.value : undefined
  }
  const [view] = createShownResource(
    key,
    async ({ key: wanted }) => {
      const fence = fences.capture('scope')
      if (!fence || `${devUtilityContextKey(fence.context)}\0${workspaceId()}` !== wanted)
        return { contextKey: undefined, view: EMPTY, others: [] }
      const read = <T,>(operation: Parameters<typeof readDevUtilityCommand>[1], body = {}) =>
        readDevUtilityCommand<T>(fence, operation, body).catch(() => undefined)
      const [here, machines, peers] = await Promise.all([
        read<OctyMachineAccess>('dev.machine.octyGet', { workspaceId: workspaceId() }),
        read<{ items: readonly Machine[] }>('dev.machine.list'),
        read<{ items: readonly PeerMachine[] }>('dev.peer.list'),
      ])
      const octy: OctyHere = here ?? { access: 'unknown' }
      const ssh = await Promise.all(
        (machines?.items ?? [])
          .filter((machine) => !machine.temporary)
          .map(async (machine) => {
            const there = await read<{ items: readonly MachineControlGrant[] }>(
              'dev.machine.grantList',
              { target: sshFolderHostId(machine.name) }
            )
            return sshRow(machine, octy, there?.items)
          })
      )
      // Octy reaches the workspace's other machines through the account, never a direct pairing.
      // Each is asked on its own: a machine that is offline holds up only its own row.
      const others = (peers?.items ?? [])
        .filter((peer) => peer.via === 'account' && peer.state !== 'revoked')
        .map((peer) => {
          const answerKey = `${wanted}\0${peer.machineId}`
          void askPeer(fence.context, peer)
            .catch(() => undefined)
            .then((answer) =>
              setAnswers((known) => ({ ...known, [answerKey]: peerStatus(answer) }))
            )
          return {
            answerKey,
            machineId: peer.machineId,
            name: peer.nickname ?? peer.label ?? peer.name,
          }
        })
      return { contextKey: wanted, view: { here: octy, ssh, peers: [] }, others }
    },
    sameKey
  )
  const current = (): OctyMachinesView => {
    const value = view()
    if (value?.contextKey === undefined || value.contextKey !== key()?.key) return EMPTY
    return {
      ...value.view,
      peers: value.others.map(({ answerKey, machineId, name }) => ({
        machineId,
        name,
        status: answers()[answerKey] ?? 'checking',
      })),
    }
  }
  const change = async (
    run: (fence: NonNullable<ReturnType<typeof fences.capture>>) => Promise<unknown>
  ) => {
    const fence = fences.capture('scope')
    if (!fence || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await run(fence)
      setTick((value) => value + 1)
    } catch (failure) {
      if (!isDevUtilityContextChanged(failure)) setError('Couldn’t change Octy’s access.')
    } finally {
      setBusy(false)
    }
  }
  return {
    view: current,
    loaded: () => view()?.contextKey !== undefined,
    busy,
    error,
    /** Octy's grant on this computer. */
    setHere: (access: OctyAccessChoice) =>
      change((fence) =>
        current().here.access === access
          ? Promise.resolve()
          : executeDevUtilityCommand(fence, 'dev.machine.octySet', {
              workspaceId: workspaceId(),
              access,
            })
      ),
    /** Octy's grant on one SSH machine, made from its grant here. */
    setSsh: (row: OctySshRow, access: OctyAccessChoice) =>
      change(async (fence) => {
        if (row.access === access) return
        const grantId = current().here.grantId
        if (access === 'off') {
          if (row.grantId)
            await executeDevUtilityCommand(fence, 'dev.machine.grantRevoke', { id: row.grantId })
          return
        }
        if (!grantId) return
        await executeDevUtilityCommand(fence, 'dev.machine.grantSet', {
          grantId,
          target: row.target,
          access,
        })
      }),
  }
}

/** Why the section matters, behind its help icon. */
export const OCTY_MACHINES_HELP =
  'Octy acts with its own key, and each machine decides what Octy may do there. Set it here for this computer and its SSH machines. Any other machine asks its person the first time Octy reaches it; change it later in Settings › Octy on that machine.'

/** What Off, View and Full let Octy do, behind the info button beside this computer's select. */
export const OCTY_ACCESS_HELP =
  'Off: Octy can’t use this computer. View: it only reads history here. Full: it also runs agents and terminals here.'

const ACCESS_OPTIONS: readonly { value: OctyAccessChoice; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'view', label: 'View' },
  { value: 'full', label: 'Full' },
]

const PEER_CHIP: Readonly<
  Record<OctyPeerRow['status'], Readonly<{ label: string; tone: StatusTone }>>
> = {
  full: { label: 'Full', tone: 'info' },
  view: { label: 'View', tone: 'neutral' },
  off: { label: 'Asks first', tone: 'pending' },
  unknown: { label: 'Can’t check', tone: 'unknown' },
  checking: { label: 'Checking', tone: 'unknown' },
}

/**
 * An Off / View / Full select, no option wider than `ceiling`. Access that could not be read is
 * said so: a select on Off would tell the person Octy has none.
 */
function AccessSelect(props: {
  name: string
  value: OctyPeerStatus
  ceiling?: OctyPeerStatus
  disabled: boolean
  onChange: (access: OctyAccessChoice) => void
}) {
  const allowed = (value: OctyAccessChoice) =>
    props.ceiling === undefined ||
    value === 'off' ||
    props.ceiling === 'full' ||
    (props.ceiling === 'view' && value === 'view')
  return (
    <Show
      when={props.value !== 'unknown'}
      fallback={<StatusChip label={PEER_CHIP.unknown.label} tone={PEER_CHIP.unknown.tone} />}
    >
      <NativeSelect
        size="sm"
        aria-label={`Octy’s access to ${props.name}`}
        disabled={props.disabled}
        value={props.value}
        options={ACCESS_OPTIONS.map((option) => ({ ...option, disabled: !allowed(option.value) }))}
        onChange={(event) => props.onChange(event.currentTarget.value as OctyAccessChoice)}
      />
    </Show>
  )
}

export function OctyMachinesPane(props: {
  view: OctyMachinesView
  busy: boolean
  error?: string | undefined
  onSetHere: (access: OctyAccessChoice) => void
  onSetSsh: (row: OctySshRow, access: OctyAccessChoice) => void
}) {
  createNoticeToast(() => props.error, { key: 'octy-machines' })
  return (
    <SettingsSection title="Machines" help={OCTY_MACHINES_HELP} aria-label="Octy’s machines">
      <ul aria-label="Octy’s access by machine" class="flex flex-col divide-y divide-border">
        <li>
          <HostRow
            icon={<HostKindIcon kind="desktop" />}
            title="This computer"
            actions={
              <>
                <InfoHint label="Octy’s access" help={OCTY_ACCESS_HELP} />
                <AccessSelect
                  name="This computer"
                  value={props.view.here.access}
                  disabled={props.busy}
                  onChange={props.onSetHere}
                />
              </>
            }
          />
        </li>
        <For each={props.view.ssh} keyed={(row) => row.target}>
          {(row) => (
            <li>
              <HostRow
                icon={<HostKindIcon kind="server" />}
                title={row().name}
                detail={
                  props.view.here.access === 'off'
                    ? 'Needs access to this computer first'
                    : 'Over SSH from this computer'
                }
                actions={
                  <AccessSelect
                    name={row().name}
                    value={row().access}
                    ceiling={props.view.here.access}
                    disabled={
                      props.busy || (props.view.here.access === 'off' && row().access === 'off')
                    }
                    onChange={(access) => props.onSetSsh(row(), access)}
                  />
                }
              />
            </li>
          )}
        </For>
        <For each={props.view.peers} keyed={(row) => row.machineId}>
          {(row) => (
            <li>
              <HostRow
                icon={<HostKindIcon kind="desktop" />}
                title={row().name}
                detail="Set on that machine"
                badges={
                  <StatusChip
                    label={PEER_CHIP[row().status].label}
                    tone={PEER_CHIP[row().status].tone}
                  />
                }
              />
            </li>
          )}
        </For>
      </ul>
    </SettingsSection>
  )
}

export function OctyMachinesSection(props: {
  context: DevUtilityContextReader
  workspaceId: string
}) {
  const octy = createOctyMachinesController(
    () => props.context(),
    () => props.workspaceId
  )
  return (
    <OctyMachinesPane
      view={octy.view()}
      busy={octy.busy() || !octy.loaded()}
      error={octy.error()}
      onSetHere={(access) => void octy.setHere(access)}
      onSetSsh={(row, access) => void octy.setSsh(row, access)}
    />
  )
}

/** The section over the local runtime's preference scope, as Settings has no Dev session. */
export function OctyMachinesSettings(props: {
  runtime?: DevRuntimeService | undefined
  workspaceId: string
}) {
  return (
    <Show
      when={props.runtime?.state().status === 'ready' && props.runtime}
      fallback={
        <SettingsSection title="Machines" help={OCTY_MACHINES_HELP} aria-label="Octy’s machines">
          <EmptyDescription role="status">Needs ADEA Desktop on this computer.</EmptyDescription>
        </SettingsSection>
      }
    >
      {(runtime) => (
        <OctyMachinesSection
          context={() => {
            const scope = runtime().preferenceScope?.()
            return {
              view: 'workspace',
              runtime: runtime(),
              ...(scope ? { scope } : {}),
              revision: 0,
            }
          }}
          workspaceId={props.workspaceId}
        />
      )}
    </Show>
  )
}
