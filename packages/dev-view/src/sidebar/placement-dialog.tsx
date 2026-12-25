import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { DevReply, Scope, Worktree } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import {
  devOperationMetadataFor_dev_peer_placementPlan,
  devOperationMetadataFor_dev_peer_placementStart,
  devOperationMetadataFor_dev_peer_worktrees,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import {
  EXECUTION_MODE_LABELS,
  EXECUTION_MODES,
  type ExecutionMode,
} from '@adea-ai/types/execution-mode'
import { HARNESS_CATALOG } from '@adea-ai/types/harness-catalog'
import { PEER_PLACEMENT_MAX_TARGETS } from '@adea-ai/types/peer-dev'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { For, Show, createSignal, createUniqueId, onCleanup, onSettled, untrack } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { createCurrentSignal } from '../current-signal'
import type { DevRuntimeService } from '../platform'
import type { DevNavPeer } from './dev-nav-model'

export type PlacementMachine = Readonly<{
  id: string
  title: string
  projects: readonly { id: string; name: string }[]
}>

export type PlacedSession = Readonly<{
  machineId: string
  sessionId: string
  projectId: string
  worktreeId: string
  generation: number
  mode: ExecutionMode
}>

type PlacementPeer = Extract<DevNavPeer, { access: 'full' | 'view' }>

export function PeerPlacementDialog(
  props: Omit<Parameters<typeof PlacementDialog>[0], 'machines' | 'onPlaced'> & {
    peers: readonly PlacementPeer[]
    titleOf: (peer: PlacementPeer) => string
    currentScope: () => Scope | undefined
    refresh: () => Promise<unknown>
    fail: (message: string) => void
    select: (machineId: string, sessionId: string) => void
  }
) {
  async function onPlaced(placed: PlacedSession) {
    const owner = props.peers.find((peer) => peer.machineId === placed.machineId)
    if (!owner) return
    const { openPeerSessionTerminal } = await import('../peers/peer-session-controller')
    const opened = await openPeerSessionTerminal(props.runtime, owner.scope, {
      id: placed.sessionId,
      worktreeId: placed.worktreeId,
      generation: placed.generation,
      executionMode: placed.mode,
    })
    if (!opened.ok) props.fail(`The session started on ${props.titleOf(owner)}. ${opened.message}`)
    await props.refresh().catch(() => undefined)
    if (sameScope(props.currentScope(), props.scope))
      props.select(placed.machineId, placed.sessionId)
  }

  return (
    <PlacementDialog
      runtime={props.runtime}
      scope={props.scope}
      reference={props.reference}
      initialMode={props.initialMode}
      machines={props.peers.map((peer) => ({
        id: peer.machineId,
        title: props.titleOf(peer),
        projects: peer.projects,
      }))}
      onPlaced={onPlaced}
      onClose={props.onClose}
    />
  )
}

const preferences = [
  { value: 'prefer', label: 'Prefer' },
  { value: 'normal', label: 'Normal' },
  { value: 'less', label: 'Prefer less' },
  { value: 'manual-only', label: 'Manual only' },
] as const
type Preference = (typeof preferences)[number]['value']
type Candidate = { machineId: string; worktreeId: string; preference: Preference }
type Ranked = { machineId: string; reasons: readonly string[] }
type PlacementPlan = {
  placementId?: string
  selected?: Ranked
  ranked: readonly Ranked[]
  excluded: readonly { machineId: string; reason: string }[]
}

const exclusionText: Readonly<Record<string, string>> = {
  manual_only: 'Manual only',
  unavailable: 'Checkout or machine unavailable',
  grant_required: 'Full Direct access needed',
  busy: 'Machine is busy',
  reference_unavailable: 'Reference checkout unavailable',
  different_checkout: 'Different repository, branch, or commit',
  checkout_not_equivalent: 'Checkout must be clean, on a named branch, with a supported origin',
  checkout_changed: 'Checkout changed during verification',
  stale: 'Capacity report expired',
  mode_unavailable: 'Execution mode unavailable',
  harness_unavailable: 'Harness readiness unavailable',
  platform_mismatch: 'Different operating system or architecture',
  capacity_unknown: 'Capacity is unknown',
  capacity_exhausted: 'Machine is at capacity',
}

const rankingText: Readonly<Record<string, string>> = {
  LOAD: 'Resource usage',
  QUEUE: 'Session activity',
  PREFERENCE: 'Machine preference',
  EXPLICIT_CONNECTION: 'Your choice',
}

function message(error: unknown, fallback: string): string {
  const value = (error as { error?: { message?: unknown } } | null)?.error?.message
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function checkoutLabel(checkout: Worktree): string {
  const basename = checkout.canonicalRoot.split(/[\\/]/).filter(Boolean).at(-1)
  const ref = checkout.branchRef?.replace(/^refs\/heads\//, '')
  return ref
    ? `${checkout.title || basename || 'Checkout'} · ${ref}`
    : checkout.title || basename || 'Checkout'
}

function PlacementMachineFields(props: {
  machine: PlacementMachine
  referenceProject?: { id: string; name: string }
  disabled: boolean
  readCheckouts: (machineId: string, projectId: string) => Promise<readonly Worktree[]>
  change: (machineId: string, candidate?: Candidate) => void
}) {
  const fieldId = createUniqueId()
  const [project, setProject] = createSignal('')
  const [checkout, setCheckout] = createCurrentSignal('')
  const [checkouts, setCheckouts] = createSignal<readonly Worktree[]>([])
  const [preference, setPreference] = createCurrentSignal<Preference>('normal')
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // A read failure or a project with no checkout is news: a toast, not a line under the picker.
  createNoticeToast(error, { key: `dev-placement-checkouts-${props.machine.id}` })
  let request = 0
  onCleanup(() => {
    request += 1
  })

  function report() {
    props.change(
      props.machine.id,
      checkout()
        ? { machineId: props.machine.id, worktreeId: checkout(), preference: preference() }
        : undefined
    )
  }

  async function selectProject(projectId: string) {
    const current = ++request
    setProject(projectId)
    setCheckout('')
    setCheckouts([])
    setError(undefined)
    setLoading(Boolean(projectId))
    report()
    if (!projectId) return
    try {
      const found = await props.readCheckouts(props.machine.id, projectId)
      if (request !== current) return
      setCheckouts(found)
      if (found.length === 1) {
        setCheckout(found[0]!.id)
        report()
      }
      if (!found.length) setError('No registered primary checkout for this project.')
    } catch (caught) {
      if (request === current) setError(message(caught, 'Project checkouts could not be read.'))
    } finally {
      if (request === current) setLoading(false)
    }
  }

  onSettled(() => {
    if (props.referenceProject) void selectProject(props.referenceProject.id)
  })

  return (
    <div class="flex min-w-0 flex-col gap-2">
      <Show
        when={props.referenceProject}
        fallback={
          <>
            <Label for={`${fieldId}-project`}>
              <span class="truncate leading-tight" title={props.machine.title}>
                {props.machine.title}
              </span>
            </Label>
            <NativeSelect
              id={`${fieldId}-project`}
              aria-label={`Project on ${props.machine.title}`}
              disabled={props.disabled}
              value={project()}
              options={[
                { value: '', label: 'Do not include' },
                ...props.machine.projects.map(({ id, name }) => ({ value: id, label: name })),
              ]}
              onChange={(event) => void selectProject(event.currentTarget.value)}
            />
          </>
        }
      >
        {(reference) => (
          <p
            class="truncate text-sm"
            title={`${reference().name} on ${props.machine.title} (reference)`}
          >
            {reference().name} on {props.machine.title} (reference)
          </p>
        )}
      </Show>
      <p role="status" class={loading() ? 'text-sm text-muted-foreground' : 'sr-only'}>
        <Show when={loading()}>Reading checkouts…</Show>
      </p>
      <Show when={checkouts().length > 1}>
        <Label for={`${fieldId}-checkout`}>Checkout</Label>
        <NativeSelect
          id={`${fieldId}-checkout`}
          aria-label={`Checkout on ${props.machine.title}`}
          value={checkout()}
          disabled={props.disabled}
          options={[
            { value: '', label: 'Select a checkout' },
            ...checkouts().map((item) => ({ value: item.id, label: checkoutLabel(item) })),
          ]}
          onChange={(event) => {
            setCheckout(event.currentTarget.value)
            report()
          }}
        />
      </Show>
      <Show when={checkout()}>
        <Label for={`${fieldId}-preference`}>Placement preference</Label>
        <NativeSelect
          id={`${fieldId}-preference`}
          aria-label={`Placement preference for ${props.machine.title}`}
          value={preference()}
          options={preferences}
          disabled={props.disabled}
          onChange={(event) => {
            const selected = preferences.find(({ value }) => value === event.currentTarget.value)
            if (selected) setPreference(selected.value)
            report()
          }}
        />
      </Show>
    </div>
  )
}

export function PlacementDialog(props: {
  runtime: Pick<DevRuntimeService, 'execute'>
  scope: Scope
  reference: { machineId: string; projectId: string; projectName: string }
  machines: readonly PlacementMachine[]
  initialMode: ExecutionMode
  onPlaced: (placed: PlacedSession) => Promise<void>
  onClose: () => void
}) {
  const fieldId = createUniqueId()
  const [mode, setMode] = createCurrentSignal<ExecutionMode>(untrack(() => props.initialMode))
  const [harness, setHarness] = createCurrentSignal('')
  const [preferred, setPreferred] = createCurrentSignal('')
  const [candidates, setCandidates] = createCurrentSignal<readonly Candidate[]>([])
  const [plan, setPlan] = createCurrentSignal<PlacementPlan>()
  const [working, setWorking] = createCurrentSignal<'planning' | 'starting'>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'dev-placement' })
  // Compare and Start are disabled while they work, and a failed start takes Start away.
  let compareButton: HTMLButtonElement | undefined
  const holdWorking = keepFocusWhile(setWorking, () => compareButton)
  let live = true
  let revision = 0
  onCleanup(() => {
    live = false
  })

  const titleOf = (machineId: string) =>
    props.machines.find(({ id }) => id === machineId)?.title ?? 'Machine'
  const canCompare = () =>
    candidates().length >= 2 &&
    candidates().length <= PEER_PLACEMENT_MAX_TARGETS &&
    candidates().some(({ machineId }) => machineId === props.reference.machineId)

  const send = async (operation: BoundDevOperationMetadata, body: Record<string, unknown>) => {
    const reply: DevReply = await props.runtime.execute(
      buildDevCommandFromMetadata(operation, { scope: props.scope, body })
    )
    if (!reply.ok) throw reply
    return reply.value
  }

  async function readCheckouts(machineId: string, projectId: string) {
    const page = (await send(devOperationMetadataFor_dev_peer_worktrees, {
      machineId,
      projectId,
      limit: 500,
    })) as { items?: Worktree[] }
    return (page.items ?? []).filter(
      (item) =>
        item.projectId === projectId &&
        item.kind === 'primary' &&
        !item.archived &&
        item.lifecycle === 'ready'
    )
  }

  function invalidate() {
    revision += 1
    setPlan(undefined)
    setError(undefined)
  }

  function change(machineId: string, candidate?: Candidate) {
    setCandidates((all) => [
      ...all.filter((entry) => entry.machineId !== machineId),
      ...(candidate ? [candidate] : []),
    ])
    if (!candidate && preferred() === machineId) setPreferred('')
    invalidate()
  }

  async function compare() {
    if (working() || !canCompare()) return
    invalidate()
    const requestedRevision = revision
    holdWorking('planning')
    try {
      const result = (await send(devOperationMetadataFor_dev_peer_placementPlan, {
        plan: {
          referenceMachineId: props.reference.machineId,
          mode: mode(),
          targets: candidates(),
          ...(mode() !== 'sandbox' && harness() ? { harness: harness() } : {}),
          ...(preferred() ? { chosenMachineId: preferred() } : {}),
        },
      })) as PlacementPlan
      if (live && revision === requestedRevision) setPlan(result)
    } catch (caught) {
      if (live && revision === requestedRevision)
        setError(message(caught, 'The placement plan could not be read.'))
    } finally {
      if (live) {
        if (revision !== requestedRevision)
          setError('Checkouts changed during comparison. Compare machines again.')
        holdWorking(undefined)
      }
    }
  }

  async function start() {
    const approved = plan()
    if (working() || !approved?.placementId || !approved.selected) return
    holdWorking('starting')
    invalidate()
    try {
      const placed = (await send(devOperationMetadataFor_dev_peer_placementStart, {
        placementId: approved.placementId,
      })) as PlacedSession
      if (placed.machineId !== approved.selected.machineId)
        throw new Error('Check the selected machine for the new session.')
      if (!live) return
      props.onClose()
      await props.onPlaced(placed)
    } catch (caught) {
      if (live) setError(message(caught, 'Check the selected machine before trying again.'))
    } finally {
      if (live) holdWorking(undefined)
    }
  }

  return (
    <ModalDialog
      open
      onClose={() => {
        if (working() !== 'starting') props.onClose()
      }}
      size="fit"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={working() === 'starting'}
            onClick={props.onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={plan()?.placementId ? 'outline' : 'default'}
            disabled={!canCompare() || Boolean(working())}
            onClick={() => void compare()}
            ref={(element: HTMLButtonElement) => {
              compareButton = element
            }}
          >
            {working() === 'planning' ? 'Comparing…' : 'Compare machines'}
          </Button>
          <Show when={plan()?.placementId || working() === 'starting'}>
            <Button type="button" disabled={Boolean(working())} onClick={() => void start()}>
              {working() === 'starting' ? 'Starting…' : 'Start session'}
            </Button>
          </Show>
        </>
      }
      title="Choose a machine"
      description="Compare directly paired machines with a clean checkout of the same repository, branch, and commit."
    >
      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-2">
          <Label for={`${fieldId}-mode`}>Execution mode</Label>
          <NativeSelect
            id={`${fieldId}-mode`}
            value={mode()}
            options={EXECUTION_MODES.map((value) => ({
              value,
              label: EXECUTION_MODE_LABELS[value],
            }))}
            disabled={Boolean(working())}
            onChange={(event) => {
              const selected = EXECUTION_MODES.find((item) => item === event.currentTarget.value)
              if (selected) setMode(selected)
              invalidate()
            }}
          />
        </div>
        <Show when={mode() !== 'sandbox'}>
          <div class="flex flex-col gap-2">
            <Label for={`${fieldId}-harness`}>Required harness</Label>
            <NativeSelect
              id={`${fieldId}-harness`}
              value={harness()}
              options={[
                { value: '', label: 'No specific harness' },
                ...HARNESS_CATALOG.map(({ id, displayName }) => ({
                  value: id,
                  label: displayName,
                })),
              ]}
              disabled={Boolean(working())}
              onChange={(event) => {
                setHarness(event.currentTarget.value)
                invalidate()
              }}
            />
          </div>
        </Show>
        <For each={props.machines}>
          {(machine) => (
            <PlacementMachineFields
              machine={machine}
              {...(props.reference.machineId === machine.id
                ? {
                    referenceProject: {
                      id: props.reference.projectId,
                      name: props.reference.projectName,
                    },
                  }
                : {})}
              disabled={Boolean(working())}
              readCheckouts={readCheckouts}
              change={change}
            />
          )}
        </For>
        <Show when={candidates().length >= 2}>
          <div class="flex flex-col gap-2">
            <Label for={`${fieldId}-choice`}>Machine choice</Label>
            <NativeSelect
              id={`${fieldId}-choice`}
              value={preferred()}
              disabled={Boolean(working())}
              options={[
                { value: '', label: 'Choose automatically' },
                ...candidates().map(({ machineId }) => ({
                  value: machineId,
                  label: titleOf(machineId),
                })),
              ]}
              onChange={(event) => {
                setPreferred(event.currentTarget.value)
                invalidate()
              }}
            />
          </div>
        </Show>
        <p
          role="status"
          class={candidates().length > PEER_PLACEMENT_MAX_TARGETS ? 'text-sm' : 'sr-only'}
        >
          <Show when={candidates().length > PEER_PLACEMENT_MAX_TARGETS}>
            Compare up to {PEER_PLACEMENT_MAX_TARGETS} machines at a time.
          </Show>
        </p>
        <div role="status" class={plan() ? 'flex flex-col gap-2' : 'sr-only'}>
          <Show when={plan()}>
            {(result) => (
              <>
                <p class="text-sm">
                  {result().selected
                    ? `Selected ${titleOf(result().selected!.machineId)}`
                    : 'No machine selected.'}
                </p>
                <ul class="flex flex-col gap-1 text-sm text-muted-foreground">
                  <For each={result().ranked}>
                    {(item) => (
                      <li>
                        {titleOf(item.machineId)}:{' '}
                        {item.reasons
                          .map((reason) => rankingText[reason])
                          .filter(Boolean)
                          .join(', ')}
                      </li>
                    )}
                  </For>
                  <For each={result().excluded}>
                    {(item) => (
                      <li>
                        {titleOf(item.machineId)}:{' '}
                        {exclusionText[item.reason] ?? 'Does not meet placement requirements'}
                      </li>
                    )}
                  </For>
                </ul>
              </>
            )}
          </Show>
        </div>
      </div>
    </ModalDialog>
  )
}
