import { focusWhenDrawn, keepFocus, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { AgentHqApiClient, ApiRuntimeConnection, ApiRuntimeNode } from '@adea-ai/api-client'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import { settledData } from '@adea-ai/data'
import { useRuntimeNodesQuery, useRuntimeNodeConnectionsQuery } from '@adea-ai/data/runtime-nodes'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Item } from '@adea-ai/ui/components/ui/item'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { HostKindIcon, HostRow } from '@adea-ai/workspace-nav/host-mark'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import {
  connectionFreshness,
  conservativeNodeProof,
  deviceChangeNotice,
  nodeProofState,
  runtimeInspectionState,
  runtimeNodeRole,
  runtimeNodeStatus,
  runtimeInventoryLoadNotice,
  runtimeStateLabel,
  type NodeProof,
} from './runtime-inventory-model'
import { HarnessMark, harnessDisplayName } from './harness-mark'
import { focusWithAttentionOnMount } from './focus-attention'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type { DirectoryEntry, DirectoryRoute } from '@adea-ai/dev-view/machines'
import {
  forgettablePath,
  nodeLastSeenTime,
  parsedTimestamp,
  runtimeNodeMachines,
  stabilizeRuntimeNodeMachines,
  type RuntimeNodeMachine,
} from './runtime-node-machines'
import { lastSeenCopyFromTime, machineSelection } from './machine-selection'
import { piRelayApproversLine, piRelayApproversOffline } from '@adea-ai/types/pi-device-relay'
import { RecoveryKeySection, UseRecoveryKey } from './recovery-key-section'
import { NativeSessionInventoryDiagnostic } from './native-session-inventory-diagnostic'
import { PairPhoneSection } from './pair-phone'
import { RelaySessionPanel } from './relay-session-panel'
import { visibleClock, visibleInterval } from './visible-interval'
import type {
  NativeSessionInventoryDiagnosticService,
  RelayApprovalService,
  RelayManagerChoice,
  RelayPendingEnrollment,
  RelayThisDevice,
} from './platform'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

declare const __ADEA_DESKTOP_COMPONENTS__: boolean

// Production web removes the native diagnostic; desktop and unflagged hosts retain it.
const nativeDiagnosticsEnabled =
  typeof __ADEA_DESKTOP_COMPONENTS__ === 'undefined' || __ADEA_DESKTOP_COMPONENTS__

const HELP = 'Machines paired with this workspace: ADEA Desktop and ADEA Server.'
/** The Add machine sheet's "Adea Connect" way in scrolls here (dev-view machines-pane.tsx). */
const PAIRED_SECTION_ID = 'machines-paired'
const ENROLLMENT_RENEWAL_NOTICE_MS = 10_000

/** Adea Desktop or Adea Server, and its version. */
export type RuntimeNodeInstall = Readonly<{ kind: 'desktop' | 'server'; version: string }>

/** The install chip's words: `Adea Desktop v0.170.0`. */
export function runtimeNodeInstallLabel(
  install: RuntimeNodeInstall | undefined
): string | undefined {
  if (!install?.version) return undefined
  const version = install.version.startsWith('v') ? install.version : `v${install.version}`
  return `${install.kind === 'server' ? 'ADEA Server' : 'ADEA Desktop'} ${version}`
}

/**
 * Whether a node is this computer: its Dev scope's node, or the node its own pairing names (by
 * runtime node id or relay device id). Ids only; a host name never decides it.
 */
export function isThisComputerNode(
  node: Pick<ApiRuntimeNode, 'id' | 'controlPlaneRuntimeNodeRefId'>,
  ids: Readonly<{ thisNodeId?: string | undefined; device?: RelayThisDevice | null | undefined }>
): boolean {
  if (ids.thisNodeId !== undefined && node.id === ids.thisNodeId) return true
  const device = ids.device
  if (!device) return false
  return (
    node.id === device.runtimeNodeId ||
    (node.controlPlaneRuntimeNodeRefId !== null &&
      node.controlPlaneRuntimeNodeRefId === device.deviceId)
  )
}

/** The workspace's machines as rows of the Your machines table (see `frame`). */
export type RuntimeNodeRows = Readonly<{
  /** Refresh, for the table's header. */
  action: JSX.Element
  /** This computer's own row, first in the table. */
  self: JSX.Element
  /** Every other machine on the account, after the directory's rows. */
  others: JSX.Element
}>

/**
 * The SSH and direct machines Your machines also lists, so one of them that reaches a paired
 * machine is drawn as a way into that machine instead of as a machine of its own.
 */
export type RuntimeNodeDirectory = Readonly<{
  entries: () => readonly DirectoryEntry[]
  reconnect?: ((route: DirectoryRoute) => void) | undefined
  remove?: ((route: DirectoryRoute) => void) | undefined
}>

type DirectoryStatus = DirectoryEntry['status']

const DIRECTORY_STATUS: Readonly<
  Record<
    DirectoryStatus,
    Readonly<{ label: string; tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral' }>
  >
> = {
  here: { label: 'Ready', tone: 'success' },
  online: { label: 'Online', tone: 'success' },
  connecting: { label: 'Connecting', tone: 'info' },
  unknown: { label: 'Paired', tone: 'info' },
  needs_login: { label: 'Needs login', tone: 'warning' },
  pending: { label: 'Waiting for approval', tone: 'warning' },
  offline: { label: 'Offline', tone: 'danger' },
  revoked: { label: 'Revoked', tone: 'danger' },
  nearby: { label: 'Nearby', tone: 'info' },
}

/** What a way into a machine from the directory is called, and what removing it is called. */
const DIRECTORY_ROUTE: Readonly<
  Partial<Record<DirectoryRoute['via'], { label: string; remove: string }>>
> = {
  ssh: { label: 'SSH', remove: 'Remove' },
  direct: { label: 'Direct pair', remove: 'Revoke' },
}

const NO_DIRECTORY_ENTRIES: readonly DirectoryEntry[] = []

// The directory's alias for a paired node; node ids repeat on every refresh.
const deviceAliases = new Map<string, string>()
const DEVICE_ALIASES_MAX = 4_096

function deviceAlias(nodeId: string): string {
  const cached = deviceAliases.get(nodeId)
  if (cached !== undefined) return cached
  const alias = `device:${encodeURIComponent(nodeId)}`
  if (deviceAliases.size >= DEVICE_ALIASES_MAX) {
    const oldest = deviceAliases.keys().next().value
    if (oldest !== undefined) deviceAliases.delete(oldest)
  }
  deviceAliases.set(nodeId, alias)
  return alias
}

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
}

/** A runtime node's platform as a person reads it: `darwin-arm64` is macOS. */
export function platformName(platform: string): string {
  return PLATFORM_NAMES[platform.split('-')[0] ?? ''] ?? platform
}

export default function RuntimeNodesPane(props: {
  client?: AgentHqApiClient
  nativeSessionInventoryDiagnostics?: NativeSessionInventoryDiagnosticService
  pendingEnrollment?: RelayApprovalService['pendingEnrollment']
  retryEnrollment?: RelayApprovalService['retryEnrollment']
  /** Desktop-only, on a machine that manages the workspace's devices. */
  setDeviceManager?: RelayApprovalService['setDeviceManager']
  revokeDevice?: RelayApprovalService['revokeDevice']
  managerChoice?: RelayApprovalService['managerChoice']
  chooseManagers?: RelayApprovalService['chooseManagers']
  /** Desktop-only: the recovery key (adea#322). */
  recoveryKeyStatus?: RelayApprovalService['recoveryKeyStatus']
  createRecoveryKey?: RelayApprovalService['createRecoveryKey']
  useRecoveryKey?: RelayApprovalService['useRecoveryKey']
  /**
   * The desktop app approves its own relay session when the machine it runs on manages the
   * workspace (the platform's selfRelaySession), so the approval section stays hidden once that
   * approval holds.
   */
  selfApprovesRelaySession?: boolean
  /** Desktop-only: the Octy site a paired phone opens; with it the pane offers Pair a phone. */
  phoneOrigin?: string
  /**
   * Settings › Machines › Your machines: draws this machine list in that table, this computer's
   * node first (`self`) and the others after the directory's rows. Without it the list is its own
   * Paired section.
   */
  frame?: (parts: RuntimeNodeRows) => JSX.Element
  /** This computer's runtime node id (its Dev scope's), drawn as This computer. */
  thisNodeId?: string
  /**
   * Desktop-only: this computer's own pairing ids, so its node is drawn as This computer even when
   * the Dev scope is not bound to it (a signed-in desktop pairs through its Pi host).
   */
  thisDevice?: RelayApprovalService['thisDevice']
  /** The install of Adea this computer runs, for its row's install chip. */
  thisInstall?: RuntimeNodeInstall
  /**
   * This computer's node id once it is listed (undefined while not), so the directory leaves out
   * its own This computer row and any other row for the same machine.
   */
  onSelfNode?: (nodeId: string | undefined) => void
  /** A machine's Execution and Agents links, by its machine page id (`local`, `device:<node>`). */
  pageLinks?: (machineId: string, title: string) => JSX.Element
  /** Settings: the SSH and direct machines, so one that reaches a paired machine is its path. */
  directory?: RuntimeNodeDirectory
  /** The directory rows drawn here as paths of a paired machine, for the directory to leave out. */
  onLinkedEntries?: (entryIds: ReadonlySet<string>) => void
  workspaceId: string
}) {
  const scope = createMemo(() =>
    props.client ? { client: props.client, workspaceId: props.workspaceId } : undefined
  )
  return (
    <div class="workspace-runtime-inventory">
      {nativeDiagnosticsEnabled && (
        <Show when={props.nativeSessionInventoryDiagnostics}>
          <NativeSessionInventoryDiagnostic
            diagnostics={props.nativeSessionInventoryDiagnostics}
            workspaceId={props.workspaceId}
          />
        </Show>
      )}
      <Show
        when={scope()}
        keyed
        fallback={
          props.frame ? (
            props.frame({ action: undefined, self: undefined, others: undefined })
          ) : (
            <SettingsSection id={PAIRED_SECTION_ID} title="Paired" help={HELP}>
              <EmptyDescription role="status">
                Machines are unavailable in this view.
              </EmptyDescription>
            </SettingsSection>
          )
        }
      >
        {(current) => (
          <RuntimeNodesContent
            client={current.client}
            pendingEnrollment={props.pendingEnrollment}
            retryEnrollment={props.retryEnrollment}
            setDeviceManager={props.setDeviceManager}
            revokeDevice={props.revokeDevice}
            managerChoice={props.managerChoice}
            chooseManagers={props.chooseManagers}
            recoveryKeyStatus={props.recoveryKeyStatus}
            createRecoveryKey={props.createRecoveryKey}
            useRecoveryKey={props.useRecoveryKey}
            selfApprovesRelaySession={props.selfApprovesRelaySession === true}
            phoneOrigin={props.phoneOrigin}
            frame={props.frame}
            thisNodeId={props.thisNodeId}
            thisDevice={props.thisDevice}
            thisInstall={props.thisInstall}
            onSelfNode={props.onSelfNode}
            pageLinks={props.pageLinks}
            directory={props.directory}
            onLinkedEntries={props.onLinkedEntries}
            workspaceId={current.workspaceId}
          />
        )}
      </Show>
    </div>
  )
}

/** Shown before revoking the workspace's first machine, whose key every machine pins. */
export const GENESIS_REVOKE_WARNING =
  'This is the first machine of this workspace, and every machine trusts its key. Machines that ' +
  'already have the machine list stop trusting it once it is revoked, but a machine paired later ' +
  'trusts it until it gets the list. If that machine was lost or stolen, set the workspace up ' +
  'again from another machine.'

/** What the manager choice shows about one of the person's machines. */
type ManagerCandidateMachine = Readonly<{
  name: string
  /** "linux · v0.142.0 · online", or null when the machine is not in the inventory. */
  detail: string | null
}>

/**
 * The first machine's one question: which of the person's other machines manage devices beside it.
 * Every machine is checked; one Confirm answers. Machines on an older version must update first,
 * or be unchecked. Each machine is one outlined tile in a two-column grid, its update badge inline.
 */
function ManagerChoiceSection(props: {
  choice: RelayManagerChoice
  machines: ReadonlyMap<string, ManagerCandidateMachine>
  choose: (deviceIds: readonly string[]) => Promise<string>
  /** What takes focus once the answer removed this section. */
  afterConfirm: () => HTMLElement | undefined
}) {
  const [chosen, setChosen] = createSignal<ReadonlySet<string>>(
    new Set(props.choice.candidates.map((candidate) => candidate.deviceId))
  )
  const [saving, markSaving] = createSignal(false)
  // Confirming answers the question for good, so this section goes: the machine list has focus.
  const setSaving = keepFocusWhile(markSaving, props.afterConfirm)
  const [notice, setNotice] = createSignal<string | null>(null)
  createNoticeToast(notice, { key: 'manager-choice-error' })
  const outdated = createMemo(
    () => new Map(props.choice.outdated.map((device) => [device.deviceId, device] as const))
  )
  const machine = (deviceId: string) => props.machines.get(deviceId)
  const name = (deviceId: string) =>
    machine(deviceId)?.name ?? outdated().get(deviceId)?.displayName ?? 'Another machine'
  const detail = (deviceId: string) => {
    const known = machine(deviceId)?.detail
    if (known) return known
    const version = outdated().get(deviceId)?.softwareVersion
    return version ? `v${version}` : null
  }
  const blocking = () => [...chosen()].filter((deviceId) => outdated().has(deviceId))
  const blocked = () =>
    // An outdated machine the list does not offer still blocks, as before.
    chosen().size > 0 &&
    (blocking().length > 0 ||
      props.choice.outdated.some(
        (device) =>
          !props.choice.candidates.some((candidate) => candidate.deviceId === device.deviceId)
      ))
  const summary = () => {
    if (blocked()) return 'Update ADEA on the marked machines, or uncheck them.'
    const count = chosen().size
    const total = props.choice.candidates.length
    if (count === 0) return 'Only this computer will manage machines.'
    return `${count} of ${total} will manage machines with this one.`
  }
  async function confirm() {
    if (saving() || blocked()) return
    setSaving(true)
    setNotice(null)
    try {
      setNotice(deviceChangeNotice(await props.choose([...chosen()])))
    } catch {
      setNotice('That did not work. Try again.')
    } finally {
      setSaving(false)
    }
  }
  return (
    <SettingsSection
      title="Who manages machines"
      help="Managers approve and remove machines and sessions. Choose which of your machines can do this besides this one."
      bodyLayout="content"
      data-manager-choice
    >
      <div class="@container">
        <div class="grid grid-cols-1 gap-2 @lg:grid-cols-2" role="list" aria-label="Your machines">
          <For each={props.choice.candidates}>
            {(candidate) => (
              <Item
                role="listitem"
                variant="outline"
                data-manager-candidate={candidate.deviceId}
                trailing={
                  outdated().has(candidate.deviceId) ? (
                    <Badge variant="warning">Update first</Badge>
                  ) : undefined
                }
              >
                <Checkbox
                  class="min-w-0"
                  checked={chosen().has(candidate.deviceId)}
                  disabled={saving()}
                  onChange={() => {
                    const next = new Set(chosen())
                    if (!next.delete(candidate.deviceId)) next.add(candidate.deviceId)
                    setChosen(next)
                  }}
                  label={
                    <span class="line-clamp-1 break-all" title={name(candidate.deviceId)}>
                      {name(candidate.deviceId)}
                    </span>
                  }
                  description={detail(candidate.deviceId) ?? undefined}
                />
              </Item>
            )}
          </For>
        </div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <EmptyDescription role="status">{summary()}</EmptyDescription>
        <Button size="sm" disabled={saving() || blocked()} onClick={() => void confirm()}>
          Confirm
        </Button>
      </div>
    </SettingsSection>
  )
}

function RuntimeNodesContent(props: {
  client: AgentHqApiClient
  pendingEnrollment?: RelayApprovalService['pendingEnrollment']
  retryEnrollment?: RelayApprovalService['retryEnrollment']
  setDeviceManager?: RelayApprovalService['setDeviceManager']
  revokeDevice?: RelayApprovalService['revokeDevice']
  managerChoice?: RelayApprovalService['managerChoice']
  chooseManagers?: RelayApprovalService['chooseManagers']
  recoveryKeyStatus?: RelayApprovalService['recoveryKeyStatus']
  createRecoveryKey?: RelayApprovalService['createRecoveryKey']
  useRecoveryKey?: RelayApprovalService['useRecoveryKey']
  selfApprovesRelaySession: boolean
  phoneOrigin: string | undefined
  /**
   * Settings › Machines › Your machines: draws this machine list in that table, this computer's
   * node first (`self`) and the others after the directory's rows. Without it the list is its own
   * Paired section.
   */
  frame?: (parts: RuntimeNodeRows) => JSX.Element
  /** This computer's runtime node id (its Dev scope's), drawn as This computer. */
  thisNodeId?: string
  /**
   * Desktop-only: this computer's own pairing ids, so its node is drawn as This computer even when
   * the Dev scope is not bound to it (a signed-in desktop pairs through its Pi host).
   */
  thisDevice?: RelayApprovalService['thisDevice']
  /** The install of Adea this computer runs, for its row's install chip. */
  thisInstall?: RuntimeNodeInstall
  /**
   * This computer's node id once it is listed (undefined while not), so the directory leaves out
   * its own This computer row and any other row for the same machine.
   */
  onSelfNode?: (nodeId: string | undefined) => void
  /** A machine's Execution and Agents links, by its machine page id (`local`, `device:<node>`). */
  pageLinks?: (machineId: string, title: string) => JSX.Element
  directory?: RuntimeNodeDirectory | undefined
  onLinkedEntries?: ((entryIds: ReadonlySet<string>) => void) | undefined
  workspaceId: string
}) {
  const nodes = useRuntimeNodesQuery(props.client, () => props.workspaceId)
  // Asked once on the workspace's first machine: which of the person's machines manage beside it.
  const [managerChoice, setManagerChoice] = createSignal<RelayManagerChoice | null>(null)
  onSettled(() => {
    const read = props.managerChoice
    if (!read) return
    let mounted = true
    void read(props.workspaceId)
      .then((choice) => {
        if (mounted) setManagerChoice(choice)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  })
  // One change to a machine at a time: rename, role or revoke, with what it answered.
  const [renaming, setRenaming] = createSignal<string>()
  const [draftName, setDraftName] = createSignal('')
  const [confirmingRevoke, setConfirmingRevoke] = createSignal<string>()
  const [changing, setChanging] = createSignal<string>()
  const busy = () => changing() !== undefined
  const [changeNotice, setChangeNotice] = createSignal<{ nodeId: string; text: string } | null>(
    null
  )
  createNoticeToast(() => changeNotice()?.text, { key: 'machine-change-error' })
  let refreshControl: HTMLButtonElement | undefined
  /** A control of a machine's row or path by its data hook, else its first one, else Refresh. */
  const machineControl = (nodeId: string, action?: 'rename' | 'revoke' | 'confirm-revoke') => {
    const row = `[data-machine-node="${nodeId}"]`
    return (
      (action
        ? document.querySelector<HTMLElement>(`${row} [data-machine-action="${action}"]`)
        : null) ??
      document.querySelector<HTMLElement>(`${row} button:not(:disabled)`) ??
      refreshControl
    )
  }
  async function change(nodeId: string, work: () => Promise<string>) {
    if (changing()) return
    // Focus stays with the machine: on the control used, or its row's first one when that is gone.
    const restoreFocus = keepFocus(() => machineControl(nodeId, 'rename'))
    setChanging(nodeId)
    setChangeNotice(null)
    try {
      const text = deviceChangeNotice(await work())
      if (text) setChangeNotice({ nodeId, text })
    } catch {
      setChangeNotice({ nodeId, text: 'That did not work. Try again.' })
    } finally {
      // Read after a failure too: Forget over several paths may have done some of them.
      void nodes.refetch()
      setChanging(undefined)
      restoreFocus()
    }
  }
  const stopRenaming = (node: ApiRuntimeNode) => {
    setRenaming(undefined)
    focusWhenDrawn(() => machineControl(node.id, 'rename'))
  }
  async function rename(node: ApiRuntimeNode) {
    const name = draftName().trim()
    stopRenaming(node)
    if (!name || name === node.displayName) return
    await change(node.id, async () => {
      await props.client.renameRuntimeNode(props.workspaceId, node.id, name)
      return 'done'
    })
  }
  async function revoke(node: ApiRuntimeNode) {
    setConfirmingRevoke(undefined)
    await change(node.id, async () => {
      // A machine that manages devices revokes its key too, which also rotates the content key.
      const deviceId = node.controlPlaneRuntimeNodeRefId
      const keyring =
        deviceId && props.revokeDevice
          ? await props.revokeDevice(props.workspaceId, deviceId)
          : 'done'
      if (keyring !== 'done' && keyring !== 'not_manager') return keyring
      await props.client.revokeRuntimeNode(
        props.workspaceId,
        node.id,
        'Revoked from Settings > Machines'
      )
      return 'done'
    })
  }
  /** The paths a Forget is waiting to be confirmed for, and what the dialog calls them. */
  const [forgetting, setForgetting] = createSignal<{
    title: string
    nodes: readonly ApiRuntimeNode[]
  }>()
  async function forget() {
    const pending = forgetting()
    setForgetting(undefined)
    if (!pending || pending.nodes.length === 0) return
    await change(pending.nodes[0]!.id, async () => {
      for (const node of pending.nodes) {
        // A path that is still paired is revoked first, keyring included, exactly as Revoke does.
        const deviceId = node.controlPlaneRuntimeNodeRefId
        if (node.pairingState !== 'revoked' && deviceId && props.revokeDevice) {
          const keyring = await props.revokeDevice(props.workspaceId, deviceId)
          if (keyring !== 'done' && keyring !== 'not_manager') return keyring
        }
        await props.client.forgetRuntimeNode(props.workspaceId, node.id)
      }
      return 'done'
    })
  }
  const [selectedId, setSelectedId] = createSignal<string>()
  const [now, setNow] = createSignal(Date.now())
  const [observation, setObservation] = createSignal<{
    workspaceId: string
    pending: RelayPendingEnrollment
    renewalNoticeUntil: number
  } | null>(null)
  const activeObservation = () => {
    const current = observation()
    return current?.workspaceId === props.workspaceId ? current : null
  }
  const enrollment = () => activeObservation()?.pending ?? null
  const [retrying, markRetrying] = createSignal(false)
  const setRetrying = keepFocusWhile(markRetrying)
  const [retryFailed, setRetryFailed] = createSignal(false)
  let refreshEnrollment: (() => Promise<void>) | undefined
  async function retryEnrollment() {
    if (retrying() || !props.retryEnrollment) return
    setRetrying(true)
    setRetryFailed(false)
    try {
      if (await props.retryEnrollment(props.workspaceId)) await refreshEnrollment?.()
      else setRetryFailed(true)
    } catch {
      setRetryFailed(true)
    } finally {
      setRetrying(false)
    }
  }
  const enrollmentExpired = () => {
    const current = enrollment()
    return current !== null && Date.parse(current.expiresAt) <= now()
  }
  const enrollmentLabel = () =>
    !enrollment()
      ? ''
      : enrollment()!.denied
        ? 'Denied on another of your machines'
        : enrollmentExpired()
          ? 'Code expired, asking again'
          : 'Waiting for approval'
  // A renewed code and a failed retry are toasts; the row keeps its label, code and Retry button.
  createNoticeToast(
    () =>
      enrollment() &&
      !enrollment()!.denied &&
      !enrollmentExpired() &&
      now() < (activeObservation()?.renewalNoticeUntil ?? 0)
        ? 'Code expired, asking again'
        : undefined,
    { key: 'enrollment-code-renewed', tone: 'info' }
  )
  createNoticeToast(
    () => (enrollment()?.denied && retryFailed() ? 'Couldn’t ask again. Try retrying.' : undefined),
    { key: 'enrollment-retry-error' }
  )
  onSettled(() => {
    const read = props.pendingEnrollment
    if (!read) return
    let mounted = true
    let reading = false
    const refresh = async () => {
      if (reading || document.visibilityState === 'hidden') return
      reading = true
      const workspaceId = props.workspaceId
      try {
        const pending = await read(workspaceId)
        if (!mounted || workspaceId !== props.workspaceId) return
        if (!pending) {
          setObservation(null)
          return
        }
        const checkedAt = Date.now()
        const previous = activeObservation()
        // A renewal can replace the expired code before the next display tick.
        const renewed =
          previous &&
          !previous.pending.denied &&
          Date.parse(previous.pending.expiresAt) <= checkedAt &&
          Date.parse(pending.expiresAt) > checkedAt
        let renewalNoticeUntil = 0
        if (!pending.denied) {
          renewalNoticeUntil = renewed
            ? checkedAt + ENROLLMENT_RENEWAL_NOTICE_MS
            : (previous?.renewalNoticeUntil ?? 0)
        }
        setNow(checkedAt)
        setObservation({ workspaceId, pending, renewalNoticeUntil })
      } catch {
        if (mounted && workspaceId === props.workspaceId) setObservation(null)
      } finally {
        reading = false
      }
    }
    refreshEnrollment = refresh
    void refresh()
    // No timer while the window is hidden or idle; showing it again still reads at once.
    const stopPolling = visibleInterval(refresh, 5_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      mounted = false
      refreshEnrollment = undefined
      stopPolling()
      document.removeEventListener('visibilitychange', refresh)
    }
  })
  // Age the displayed observations without issuing background discovery calls.
  // The display clock stops while hidden, but must age observations without input.
  const tick = () => {
    if (document.visibilityState !== 'hidden') setNow(Date.now())
  }
  onSettled(() => {
    return visibleClock(tick, 1_000)
  })
  // The machines stay listed while they are read again: taking every row off the page, on Refresh
  // or on a change to any machine, took the focus and place of whoever was in the list with it.
  const inventory = () => settledData(nodes)
  const selectedNode = createMemo(() => inventory()?.nodes.find((node) => node.id === selectedId()))
  const relayMachinesByNode = createMemo(
    () =>
      new Map(
        machineSelection(props.workspaceId)?.machines.map((machine) => [
          machine.runtimeNodeId,
          machine,
        ])
      )
  )
  const refreshButton = () => (
    <Button
      ref={(element) => (refreshControl = element)}
      size="sm"
      variant="outline"
      aria-busy={nodes.isFetching ? 'true' : undefined}
      onClick={() => {
        if (nodes.isFetching) return
        setNow(Date.now())
        void nodes.refetch()
      }}
    >
      <Show when={nodes.isFetching}>
        <Spinner size="inline" label={false} />
      </Show>
      Refresh
    </Button>
  )
  // This computer's own pairing, read once: the node it names is This computer's row.
  const [thisDevice, setThisDevice] = createSignal<RelayThisDevice | null>(null)
  onSettled(() => {
    const read = props.thisDevice
    if (!read) return
    let mounted = true
    void read(props.workspaceId)
      .then((device) => {
        if (mounted) setThisDevice(device)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  })
  /** This computer's own node: the Dev scope's, or the one this computer paired as. */
  const isSelf = (node: ApiRuntimeNode) =>
    isThisComputerNode(node, { thisNodeId: props.thisNodeId, device: thisDevice() })
  const selfNode = createMemo(() => inventory()?.nodes.find(isSelf))
  /** One row per machine: its paired paths grouped by the host id they sent (or by name). */
  const machines = createMemo((previous: readonly RuntimeNodeMachine[] | undefined) =>
    stabilizeRuntimeNodeMachines(previous, runtimeNodeMachines(inventory()?.nodes ?? [], isSelf))
  )
  const selfMachine = createMemo(() => machines().find((machine) => machine.nodes.some(isSelf)))
  const otherMachines = createMemo(() =>
    machines().filter((machine) => !machine.nodes.some(isSelf))
  )
  /** The SSH and direct rows that reach one machine's paths, matched once per directory change. */
  const linkedByMachine = createMemo(() => {
    const result = new Map<string, DirectoryEntry[]>()
    const directory = props.directory
    if (!directory) return result
    const entries = directory.entries()
    const currentMachines = machines()
    if (entries.length === 0 || currentMachines.length === 0) return result
    const machineByAlias = new Map<string, RuntimeNodeMachine>()
    for (const machine of currentMachines)
      for (const node of machine.nodes) machineByAlias.set(deviceAlias(node.id), machine)
    for (const entry of entries) {
      if (!entry.routes.some((route) => route.via === 'ssh' || route.via === 'direct')) continue
      const matched = new Set<RuntimeNodeMachine>()
      for (const alias of entry.aliases) {
        const machine = machineByAlias.get(alias)
        if (machine) matched.add(machine)
      }
      for (const machine of matched) {
        const linked = result.get(machine.key)
        if (linked) linked.push(entry)
        else result.set(machine.key, [entry])
      }
    }
    return result
  })
  const linkedEntries = (machine: RuntimeNodeMachine) =>
    linkedByMachine().get(machine.key) ?? NO_DIRECTORY_ENTRIES
  createEffect(
    () =>
      machines()
        .flatMap((machine) => linkedEntries(machine).map((entry) => entry.id))
        .toSorted()
        .join('\n'),
    (ids) => {
      props.onLinkedEntries?.(new Set(ids ? ids.split('\n') : []))
    }
  )
  createEffect(
    () => selfNode()?.id,
    // Braced: an effect's return value is its cleanup, and the setter behind onSelfNode returns
    // the value it stored.
    (nodeId) => {
      props.onSelfNode?.(nodeId)
    }
  )
  const inventoryNotices = () => (
    <>
      <Show when={nodes.isFetching && !inventory()}>
        <div class="p-4">
          <LoadingSkeleton label="Loading" count={2} />
        </div>
      </Show>
      <Show when={nodes.isError}>
        <EmptyDescription role="status" class="m-4">
          {runtimeInventoryLoadNotice(nodes.error)}
        </EmptyDescription>
      </Show>
      <Show when={!props.frame && inventory()?.nodes.length === 0}>
        <EmptyDescription role="status" class="m-4">
          No machines yet.
        </EmptyDescription>
      </Show>
    </>
  )
  /** A paired path's state: its relay machine's when known, else its pairing's. */
  const pathStatus = (node: ApiRuntimeNode) => {
    const machine = relayMachinesByNode().get(node.id)
    const denied =
      enrollment()?.denied === true && enrollment()?.deviceId === node.controlPlaneRuntimeNodeRefId
    return runtimeNodeStatus(node, machine, denied)
  }
  const statusMemo = (node: ApiRuntimeNode) =>
    createMemo((previous: ReturnType<typeof runtimeNodeStatus> | undefined) => {
      const next = pathStatus(node)
      return previous &&
        previous.label === next.label &&
        previous.tone === next.tone &&
        previous.off === next.off
        ? previous
        : next
    })
  const roleMemo = (node: ApiRuntimeNode) =>
    createMemo((previous: ReturnType<typeof runtimeNodeRole> | undefined) => {
      const next = runtimeNodeRole(relayMachinesByNode().get(node.id))
      return previous === next ||
        (previous && next && previous.label === next.label && previous.manager === next.manager)
        ? previous
        : next
    })
  const seenCopyFor = (node: ApiRuntimeNode, machine: RelayMachine | undefined) => {
    const machineSeenAt = machine?.lastSeenAt
    const lastSeenAt = machineSeenAt ?? node.lastSeenAt ?? null
    if (!lastSeenAt) return 'not seen yet'
    const ms = machineSeenAt != null ? parsedTimestamp(machineSeenAt) : nodeLastSeenTime(node)
    return lastSeenCopyFromTime(ms, now())
  }
  const pathSeenCopy = (node: ApiRuntimeNode, machine: RelayMachine | undefined) =>
    machine?.state === 'online' ? undefined : seenCopyFor(node, machine)
  /** Adea Desktop or Adea Server and its version; this computer knows its own install. */
  const pathInstall = (node: ApiRuntimeNode, self = isSelf(node)) =>
    runtimeNodeInstallLabel(
      self && props.thisInstall
        ? props.thisInstall
        : node.install
          ? { kind: node.install, version: node.softwareVersion }
          : undefined
    )
  const pathForgettable = (node: ApiRuntimeNode) =>
    forgettablePath(node, {
      now: now(),
      self: isSelf(node),
      online: relayMachinesByNode().get(node.id)?.state === 'online',
    })
  const managerMachines = createMemo(() => {
    const result = new Map<string, ManagerCandidateMachine>()
    if (!managerChoice()) return result
    for (const node of inventory()?.nodes ?? []) {
      const deviceId = node.controlPlaneRuntimeNodeRefId
      if (!deviceId) continue
      const relay = relayMachinesByNode().get(node.id)
      const seen = relay?.state === 'online' ? 'online' : seenCopyFor(node, relay)
      result.set(deviceId, {
        name: node.displayName,
        detail: `${node.platform} · v${node.softwareVersion} · ${seen}`,
      })
    }
    return result
  })
  /** The inline Revoke confirmation, under the row or path it was asked from. */
  const revokeConfirm = (node: ApiRuntimeNode) => (
    <Show when={confirmingRevoke() === node.id}>
      <div class="flex flex-wrap items-center gap-2">
        <Show when={relayMachinesByNode().get(node.id)?.genesis}>
          <EmptyDescription class="basis-full">{GENESIS_REVOKE_WARNING}</EmptyDescription>
        </Show>
        <Button
          size="sm"
          variant="destructive"
          class="max-w-full"
          title={`Revoke ${node.displayName}`}
          data-machine-action="confirm-revoke"
          disabled={busy()}
          onClick={() => void revoke(node)}
        >
          <span class="min-w-0 truncate">Revoke {node.displayName}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setConfirmingRevoke(undefined)
            focusWhenDrawn(() => machineControl(node.id, 'revoke'))
          }}
        >
          Cancel
        </Button>
      </div>
    </Show>
  )
  const revokeButton = (node: ApiRuntimeNode, label: string) => (
    <Show when={node.pairingState !== 'revoked' && !isSelf(node) && confirmingRevoke() !== node.id}>
      <Button
        size="sm"
        variant="outline"
        disabled={busy()}
        aria-label={`Revoke ${label}`}
        data-machine-action="revoke"
        onClick={() => {
          setConfirmingRevoke(node.id)
          focusWhenDrawn(() => machineControl(node.id, 'confirm-revoke'))
        }}
      >
        Revoke
      </Button>
    </Show>
  )
  const forgetButton = (title: string, paths: readonly ApiRuntimeNode[]) => (
    <Show when={paths.length > 0 && paths.every(pathForgettable)}>
      <Button
        size="sm"
        variant="outline"
        disabled={busy()}
        aria-label={`Forget ${title}`}
        onClick={() => setForgetting({ title, nodes: paths })}
      >
        Forget
      </Button>
    </Show>
  )
  /** One paired way into a machine, under its row: the install, its state and when it was seen. */
  const pathRow = (node: ApiRuntimeNode, machineTitle: () => string) => {
    const status = statusMemo(node)
    const label = () => pathInstall(node) ?? `ADEA Connect v${node.softwareVersion}`
    const detail = createMemo(() =>
      [
        node.displayName === machineTitle() ? undefined : node.displayName,
        pathSeenCopy(node, relayMachinesByNode().get(node.id)),
      ]
        .filter(Boolean)
        .join(' · ')
    )
    return (
      <li
        class="flex flex-col gap-2 px-3 py-2"
        data-machine-path={node.id}
        data-machine-node={node.id}
      >
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span class="flex min-w-0 max-w-full flex-auto items-center gap-2">
            <span class="truncate text-sm" title={label()}>
              {label()}
            </span>
            <StatusChip label={status().label} tone={status().tone} />
            <Show when={detail()}>
              <span
                class="min-w-0 flex-1 truncate text-xs text-muted-foreground contain-inline-size"
                title={detail()}
              >
                {detail()}
              </span>
            </Show>
          </span>
          <span class="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            {revokeButton(node, `${label()} on ${machineTitle()}`)}
            {forgetButton(`${label()} on ${machineTitle()}`, [node])}
          </span>
        </div>
        {revokeConfirm(node)}
      </li>
    )
  }
  /** An SSH or direct way into a machine, from the directory, with its own controls. */
  const directoryPathRows = (entry: DirectoryEntry) => (
    <For each={entry.routes.filter((route) => DIRECTORY_ROUTE[route.via] !== undefined)}>
      {(route) => {
        const kind = () => DIRECTORY_ROUTE[route.via]!
        const status = () => DIRECTORY_STATUS[entry.status]
        const offline = () => entry.status !== 'online' && entry.status !== 'here'
        return (
          <li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span class="flex min-w-0 max-w-full flex-auto items-center gap-2">
              <span class="truncate text-sm">{kind().label}</span>
              <StatusChip label={status().label} tone={status().tone} />
              <span
                class="min-w-0 flex-1 truncate text-xs text-muted-foreground contain-inline-size"
                title={entry.title}
              >
                {entry.title}
              </span>
            </span>
            <span class="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
              <Show when={offline() && entry.status !== 'revoked' && props.directory?.reconnect}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  aria-label={`Reconnect ${kind().label} to ${entry.title}`}
                  onClick={() => props.directory?.reconnect?.(route)}
                >
                  Reconnect
                </Button>
              </Show>
              <Show when={entry.status !== 'revoked' && props.directory?.remove}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  aria-label={`${kind().remove} ${kind().label} to ${entry.title}`}
                  onClick={() => props.directory?.remove?.(route)}
                >
                  {kind().remove}
                </Button>
              </Show>
            </span>
          </li>
        )
      }}
    </For>
  )
  /**
   * One machine on two lines, like every row of Your machines: name, badges and controls first,
   * then its platform, version and when it was last seen, muted. A machine reached more than one
   * way lists each way under it, with that way's own state and controls.
   */
  const machineRow = (machine: RuntimeNodeMachine) => {
    const node = machine.primary
    const self = createMemo(() => machine.nodes.some(isSelf))
    const status = statusMemo(node)
    const role = roleMemo(node)
    const links = () => linkedEntries(machine)
    const paths = () => machine.nodes.length > 1 || links().length > 0
    const install = createMemo(() => pathInstall(node, self()))
    const title = () => (self() ? 'This computer' : node.displayName)
    const detail = createMemo(() => {
      const proofState = nodeProofState(node, now())
      const withPaths = paths()
      const relay = relayMachinesByNode().get(node.id)
      return [
        self() ? node.displayName : undefined,
        platformName(node.platform),
        withPaths || install() ? undefined : `v${node.softwareVersion}`,
        withPaths ? undefined : pathSeenCopy(node, relay),
        proofState === 'Recent proof' ? undefined : proofState,
      ]
        .filter(Boolean)
        .join(' · ')
    })
    const live = () => node.pairingState !== 'revoked'
    return (
      <HostRow
        data-machine-id={self() ? 'local' : `device:${node.id}`}
        icon={
          <HostKindIcon kind={self() ? 'this-computer' : 'desktop'} off={!self() && status().off} />
        }
        title={title()}
        muted={!self() && status().off}
        detail={detail()}
        badges={
          <>
            <StatusChip label={status().label} tone={status().tone} />
            <Show when={role()?.manager}>
              <Badge variant="secondary" data-machine-role="manager">
                {role()!.label}
              </Badge>
            </Show>
            {/* The same chips as the directory's rows: how it is connected, and its install. */}
            <Show when={!paths()}>
              <Badge variant="outline">ADEA Connect</Badge>
              <Show when={install()}>
                {(label) => (
                  <Badge variant="outline" class="min-w-0 max-w-full shrink">
                    <span class="min-w-0 truncate" title={label()}>
                      {label()}
                    </span>
                  </Badge>
                )}
              </Show>
            </Show>
            <Show when={machine.guessed}>
              <Badge
                variant="outline"
                data-machine-match="name"
                title="Paired before ADEA could tell machines apart, so it is grouped by name"
              >
                Matched by name
              </Badge>
            </Show>
          </>
        }
        actions={
          <span
            class="flex flex-wrap items-center justify-end gap-1"
            data-runtime-inventory-machine-row
            data-machine-node={node.id}
          >
            {props.pageLinks?.(self() ? 'local' : `device:${node.id}`, title())}
            <Button
              size="sm"
              variant="ghost"
              aria-label={`View runtimes on ${node.displayName}`}
              aria-pressed={selectedId() === node.id ? 'true' : 'false'}
              onClick={() => setSelectedId(selectedId() === node.id ? undefined : node.id)}
            >
              Runtimes
            </Button>
            <Show when={live() && renaming() !== node.id}>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy()}
                aria-label={`Rename ${node.displayName}`}
                data-machine-action="rename"
                onClick={() => {
                  setDraftName(node.displayName)
                  setRenaming(node.id)
                }}
              >
                Rename
              </Button>
            </Show>
            <Show
              when={live() && props.setDeviceManager && role() && node.controlPlaneRuntimeNodeRefId}
            >
              <Button
                size="sm"
                variant="ghost"
                disabled={busy()}
                aria-label={
                  role()?.manager
                    ? `Stop managing: ${node.displayName}`
                    : `Make manager: ${node.displayName}`
                }
                onClick={() =>
                  void change(node.id, () =>
                    props.setDeviceManager!(
                      props.workspaceId,
                      node.controlPlaneRuntimeNodeRefId!,
                      !role()!.manager
                    )
                  )
                }
              >
                {role()?.manager ? 'Stop managing' : 'Make manager'}
              </Button>
            </Show>
            {/* One path: its own Revoke here. Several: each path has its own below. */}
            <Show when={!paths()}>{revokeButton(node, node.displayName)}</Show>
            {forgetButton(title(), machine.nodes)}
          </span>
        }
      >
        <Show when={renaming() === node.id}>
          <form
            class="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void rename(node)
            }}
          >
            <Input
              ref={focusWithAttentionOnMount}
              class="h-8 w-56 max-w-full"
              aria-label={`New name for ${node.displayName}`}
              maxlength={120}
              value={draftName()}
              onInput={(event) => {
                setDraftName(event.currentTarget.value)
              }}
            />
            <Button size="sm" type="submit">
              Save
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => stopRenaming(node)}>
              Cancel
            </Button>
          </form>
        </Show>
        <Show when={!paths()}>
          <div class="contents" data-machine-node={node.id}>
            {revokeConfirm(node)}
          </div>
        </Show>
        <Show when={paths()}>
          <ul
            aria-label={`Ways into ${title()}`}
            class="flex flex-col divide-y divide-border rounded-md border border-border"
            data-machine-paths
          >
            <For each={machine.nodes}>{(path) => pathRow(path, () => node.displayName)}</For>
            <For each={links()}>{(entry) => directoryPathRows(entry)}</For>
          </ul>
        </Show>
      </HostRow>
    )
  }
  const forgetDialog = () => (
    <AlertDialog
      open={forgetting() !== undefined}
      onOpenChange={(open) => {
        if (!open) setForgetting(undefined)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader class="min-w-0">
          <AlertDialogTitle>
            <span class="block truncate leading-tight" title={forgetting()?.title}>
              Forget {forgetting()?.title}?
            </span>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {forgetting()?.nodes.some((node) => node.pairingState !== 'revoked')
              ? 'It is revoked first, then leaves Your machines. To use it again, pair it as a new machine.'
              : 'It leaves Your machines. To use it again, pair it as a new machine.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel as={Button} type="button" variant="outline">
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            as={Button}
            type="button"
            variant="destructive"
            onClick={() => void forget()}
          >
            Forget
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
  return (
    <>
      <Show
        when={props.frame}
        fallback={
          <SettingsSection
            id={PAIRED_SECTION_ID}
            title="Paired"
            help={HELP}
            action={refreshButton()}
          >
            {inventoryNotices()}
            <For each={machines()}>{(machine) => machineRow(machine)}</For>
          </SettingsSection>
        }
      >
        {(frame) =>
          frame()({
            action: refreshButton(),
            self: <Show when={selfMachine()}>{(machine) => machineRow(machine())}</Show>,
            others: (
              <Show when={!inventory() || otherMachines().length > 0 || nodes.isError}>
                <div id={PAIRED_SECTION_ID} class="flex flex-col divide-y divide-border">
                  {inventoryNotices()}
                  <Show when={otherMachines().length > 0}>
                    <ul
                      aria-label="Machines on your account"
                      class="flex flex-col divide-y divide-border"
                    >
                      <For each={otherMachines()}>
                        {(machine) => <li>{machineRow(machine)}</li>}
                      </For>
                    </ul>
                  </Show>
                </div>
              </Show>
            ),
          })
        }
      </Show>
      {forgetDialog()}
      <Show when={props.chooseManagers && managerChoice()}>
        {(choice) => (
          <ManagerChoiceSection
            choice={choice()}
            machines={managerMachines()}
            afterConfirm={() => refreshControl}
            choose={async (deviceIds) => {
              const result = await props.chooseManagers!(props.workspaceId, deviceIds)
              if (result === 'done') {
                setManagerChoice(null)
                void nodes.refetch()
              }
              return result
            }}
          />
        )}
      </Show>
      {/* The answer comes from another machine while this page is open: it is said here. */}
      <p role="status" class="sr-only">
        {enrollmentLabel()}
      </p>
      <Show when={enrollment()}>
        {(pending) => (
          <SettingsSection title="This computer">
            <SettingsRow
              label={enrollmentLabel()}
              description={
                pending().denied || enrollmentExpired()
                  ? undefined
                  : `Match this code there. ${piRelayApproversLine(pending().approvers ?? [], {
                      recovery: props.useRecoveryKey ? 'Or use your recovery key.' : false,
                    })}`
              }
            >
              <Show when={pending().denied && props.retryEnrollment}>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={retrying()}
                  onClick={() => void retryEnrollment()}
                >
                  Retry
                </Button>
              </Show>
              <Show when={!pending().denied && !enrollmentExpired()}>
                <Badge variant="outline">
                  <span class="font-mono">{pending().code}</span>
                </Badge>
              </Show>
            </SettingsRow>
            <Show when={props.useRecoveryKey !== undefined}>
              <UseRecoveryKey
                workspaceId={props.workspaceId}
                use={(workspaceId, code) => props.useRecoveryKey!(workspaceId, code)}
                open={piRelayApproversOffline(pending().approvers ?? [])}
                onApproved={() => {
                  void refreshEnrollment?.()
                  void nodes.refetch()
                }}
              />
            </Show>
          </SettingsSection>
        )}
      </Show>
      <Show
        when={
          !enrollment() && props.recoveryKeyStatus && props.createRecoveryKey
            ? { status: props.recoveryKeyStatus, create: props.createRecoveryKey }
            : null
        }
      >
        {(recovery) => (
          <RecoveryKeySection
            workspaceId={props.workspaceId}
            status={recovery().status}
            create={recovery().create}
          />
        )}
      </Show>
      <Show when={!enrollment() && props.phoneOrigin}>
        {(origin) => (
          <PairPhoneSection
            client={props.client}
            workspaceId={props.workspaceId}
            origin={origin()}
          />
        )}
      </Show>
      <RelaySessionPanel
        client={props.client}
        hideWhenApproved={props.selfApprovesRelaySession}
        workspaceId={props.workspaceId}
      />
      <Show when={selectedNode()} keyed>
        {(node) => (
          <RuntimeConnectionsContent
            client={props.client}
            workspaceId={props.workspaceId}
            node={node}
            now={now}
          />
        )}
      </Show>
    </>
  )
}

function RuntimeConnectionsContent(props: {
  client: AgentHqApiClient
  workspaceId: string
  node: ApiRuntimeNode
  now: () => number
}) {
  const [cursor, setCursor] = createSignal<string>()
  const [previous, setPrevious] = createSignal<(string | undefined)[]>([])
  const connections = useRuntimeNodeConnectionsQuery(
    props.client,
    () => props.workspaceId,
    () => props.node.id,
    cursor
  )
  // A failed read says nothing about now, so what an earlier one said is not shown as current.
  const received = () =>
    connections.isFetching || connections.isError ? undefined : settledData(connections)
  const page = () => {
    const result = received()
    return result?.node.id === props.node.id &&
      result.node.controlPlaneRuntimeNodeRefId === props.node.controlPlaneRuntimeNodeRefId
      ? result
      : undefined
  }
  // Nothing reports runtimes yet. An empty answer says nothing about the machine, so the list is
  // left out and only the machine's own facts show, until one is reported.
  const noRuntimes = () => {
    const result = page()
    return (
      previous().length === 0 &&
      result?.discovery.state === 'available' &&
      result.connections.length === 0
    )
  }
  // The harnesses this machine reported, once each, in the order it listed them.
  const harnessFamilies = () => [
    ...new Set((page()?.connections ?? []).map((entry) => entry.family)),
  ]
  const next = () => {
    const nextCursor = page()?.nextCursor
    if (!nextCursor) return
    setPrevious([...previous(), cursor()])
    setCursor(nextCursor)
  }
  const back = () => {
    const history = previous()
    setCursor(history.at(-1))
    setPrevious(history.slice(0, -1))
  }
  return (
    <>
      <SettingsSection
        title={noRuntimes() ? props.node.displayName : `Runtimes on ${props.node.displayName}`}
        description={[
          props.node.platform,
          `v${props.node.softwareVersion}`,
          props.node.lastSeenAt ? `seen ${new Date(props.node.lastSeenAt).toLocaleString()}` : '',
        ]
          .filter(Boolean)
          .join(' · ')}
        help="Host health, runtime connections and access requirements. Availability is checked again when work starts."
        bodyLayout="content"
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={connections.isFetching}
            onClick={() => void connections.refetch()}
          >
            Refresh runtimes
          </Button>
        }
      >
        <Show when={harnessFamilies().length > 0}>
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1" data-slot="machine-harnesses">
            <For each={harnessFamilies()}>
              {(family) => (
                <span class="inline-flex items-center gap-1.5 text-sm">
                  <HarnessMark harnessId={family} class="size-4" />
                  {harnessDisplayName(family)}
                </span>
              )}
            </For>
          </div>
        </Show>
        <Show when={connections.isFetching}>
          <LoadingSkeleton label="Loading runtimes" />
        </Show>
        <Show when={connections.isError}>
          <EmptyDescription role="status">
            {runtimeInventoryLoadNotice(connections.error)}
          </EmptyDescription>
        </Show>
        <Show when={received() && !page()}>
          <EmptyDescription role="status">
            The host identity changed. Refresh hosts before inspecting runtimes.
          </EmptyDescription>
        </Show>
        <Show when={page()}>
          {(result) => (
            <Show when={result().discovery.state === 'unavailable'}>
              <EmptyDescription role="status">
                The Control Plane is unavailable for this host. Registration is retained; refresh to
                try again.
              </EmptyDescription>
            </Show>
          )}
        </Show>
        <Show when={previous().length > 0 || page()?.nextCursor}>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={previous().length === 0 || connections.isFetching}
              onClick={back}
            >
              Previous runtimes
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={
                !page()?.nextCursor ||
                connections.isFetching ||
                page()?.discovery.state !== 'available'
              }
              onClick={next}
            >
              Next runtimes
            </Button>
          </div>
        </Show>
      </SettingsSection>
      <Show when={page()}>
        {(result) => (
          <For each={result().connections}>
            {(connection) => (
              <RuntimeConnectionDetails
                connection={connection}
                node={conservativeNodeProof(props.node, result().node, props.now())}
                now={props.now}
              />
            )}
          </For>
        )}
      </Show>
    </>
  )
}

function RuntimeConnectionDetails(props: {
  connection: ApiRuntimeConnection
  node: NodeProof
  now: () => number
}) {
  const connection = () => props.connection
  const freshness = createMemo(() => connectionFreshness(connection(), props.now()))
  const detail = () => [
    ['Runtime availability', connection().status],
    ['Control Plane node', `${connection().node.status} · health ${connection().node.health}`],
    [
      'Connection',
      `${connection().connection.status} · health ${connection().connection.health} · ${connection().connection.availability}`,
    ],
    ['Inventory freshness', freshness()],
    ['Compatibility', runtimeStateLabel(connection().compatibility.state)],
    [
      'Compatibility limitations',
      connection().compatibility.limitations.join(' · ') || 'None reported',
    ],
    [
      'Reported eligibility',
      `${connection().eligibility.state}${connection().eligibility.reasons.length ? ` · ${connection().eligibility.reasons.map(runtimeStateLabel).join(' · ')}` : ''}`,
    ],
    [
      'Remediation',
      connection().eligibility.remediation.map(runtimeStateLabel).join(' · ') || 'None reported',
    ],
    [
      'Degradations',
      connection().eligibility.degradations.map(runtimeStateLabel).join(' · ') || 'None reported',
    ],
    [
      'Project access',
      `${connection().access.localProjectGrant.required ? 'Grant required' : 'No grant required'} · ${runtimeStateLabel(connection().access.localProjectGrant.state)}`,
    ],
    ['Entitlement', connection().access.entitlement.state],
    [
      'Versions',
      `Adapter ${connection().versions.adapter} · driver ${connection().versions.driver} · harness ${connection().versions.harness}${connection().versions.protocol ? ` · protocol ${connection().versions.protocol}` : ''}`,
    ],
    ['Capabilities', connection().capabilities.join(' · ') || 'None reported'],
    [
      'Capability support',
      connection()
        .capabilityDetails.map(
          (item) =>
            `${item.name}: ${item.support}${item.limitations?.length ? ` · ${item.limitations.join(' · ')}` : ''}`
        )
        .join(' · ') || 'None reported',
    ],
    ['Transport', 'Not reported by discovery; the actual execution reports its transport.'],
    ['Limitations', connection().limitations.join(' · ') || 'None reported'],
  ]
  return (
    <SettingsSection
      title={connection().runtimeDefinitionId}
      description={`${connection().family} · ${runtimeStateLabel(connection().connectionType)} · ${connection().id}`}
    >
      <Collapsible>
        <SettingsRow label="Current assessment">
          <div class="flex items-center gap-2">
            <Badge variant="outline">
              {runtimeInspectionState(connection(), props.node, props.now())}
            </Badge>
            <CollapsibleTrigger
              render={(part) => <Button {...part} variant="ghost" size="sm" />}
              aria-label={`Details for ${connection().runtimeDefinitionId}`}
            >
              Details
            </CollapsibleTrigger>
          </div>
        </SettingsRow>
        <CollapsibleContent>
          <dl class="border-t border-border px-4 py-2 text-sm" data-slot="runtime-details">
            <For each={detail()}>
              {([label, value]) => (
                <div class="flex items-baseline gap-6 py-1">
                  <dt class="w-2/5 max-w-44 shrink-0 text-muted-foreground">{label}</dt>
                  <dd class="min-w-0 truncate" title={value}>
                    {value}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </CollapsibleContent>
      </Collapsible>
      <Show when={connection().eligibility.state !== 'eligible'}>
        <EmptyDescription role="status">
          This runtime reports restrictions. Review host compatibility, project grants, entitlement,
          and required capabilities before submitting work.
        </EmptyDescription>
      </Show>
      <Show when={freshness() !== 'fresh'}>
        <EmptyDescription role="status">
          Refresh the runtime inventory before relying on these observations.
        </EmptyDescription>
      </Show>
    </SettingsSection>
  )
}
