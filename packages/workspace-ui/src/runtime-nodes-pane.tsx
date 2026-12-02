import type { AgentHqApiClient, ApiRuntimeConnection, ApiRuntimeNode } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import { useRuntimeNodesQuery, useRuntimeNodeConnectionsQuery } from '@adea-ai/data/runtime-nodes'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import {
  connectionFreshness,
  conservativeNodeProof,
  nodeProofState,
  runtimeInspectionState,
  runtimeNodeApproval,
  runtimeInventoryLoadNotice,
  runtimeStateLabel,
  type NodeProof,
} from './runtime-inventory-model'
import { HarnessMark, harnessDisplayName } from './harness-mark'
import { machineSelection } from './machine-selection'
import { NativeSessionInventoryDiagnostic } from './native-session-inventory-diagnostic'
import { RelaySessionPanel } from './relay-session-panel'
import type {
  NativeSessionInventoryDiagnosticService,
  RelayApprovalService,
  RelayPendingEnrollment,
} from './platform'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

declare const __ADEA_DESKTOP_COMPONENTS__: boolean

// Production web removes the native diagnostic; desktop and unflagged hosts retain it.
const nativeDiagnosticsEnabled =
  typeof __ADEA_DESKTOP_COMPONENTS__ === 'undefined' || __ADEA_DESKTOP_COMPONENTS__

const HELP = 'Machines paired with this workspace: desktops and servers running adea serve.'
const ENROLLMENT_RENEWAL_NOTICE_MS = 10_000

export default function RuntimeNodesPane(props: {
  client?: AgentHqApiClient
  nativeSessionInventoryDiagnostics?: NativeSessionInventoryDiagnosticService
  pendingEnrollment?: RelayApprovalService['pendingEnrollment']
  retryEnrollment?: RelayApprovalService['retryEnrollment']
  /**
   * The desktop app approves its own relay session on the main machine it runs on (the platform's
   * selfRelaySession), so the approval section stays hidden once that approval holds.
   */
  selfApprovesRelaySession?: boolean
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
          <SettingsSection title="Paired" help={HELP}>
            <EmptyDescription role="status">
              Machines are unavailable in this view.
            </EmptyDescription>
          </SettingsSection>
        }
      >
        {(current) => (
          <RuntimeNodesContent
            client={current.client}
            pendingEnrollment={props.pendingEnrollment}
            retryEnrollment={props.retryEnrollment}
            selfApprovesRelaySession={props.selfApprovesRelaySession === true}
            workspaceId={current.workspaceId}
          />
        )}
      </Show>
    </div>
  )
}

function RuntimeNodesContent(props: {
  client: AgentHqApiClient
  pendingEnrollment?: RelayApprovalService['pendingEnrollment']
  retryEnrollment?: RelayApprovalService['retryEnrollment']
  selfApprovesRelaySession: boolean
  workspaceId: string
}) {
  const nodes = useRuntimeNodesQuery(props.client, () => props.workspaceId)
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
  const [retrying, setRetrying] = createSignal(false)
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
    const timer = setInterval(() => void refresh(), 5_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      mounted = false
      refreshEnrollment = undefined
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  })
  // Age the displayed observations without issuing background discovery calls.
  // The clock stops while the window is hidden and catches up on return.
  const tick = () => {
    if (document.visibilityState !== 'hidden') setNow(Date.now())
  }
  onSettled(() => {
    const timer = setInterval(tick, 1_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  })
  const inventory = () => (nodes.isFetching ? undefined : settledData(nodes))
  const selectedNode = () => inventory()?.nodes.find((node) => node.id === selectedId())
  const relayMachinesByNode = createMemo(
    () =>
      new Map(
        machineSelection(props.workspaceId)?.machines.map((machine) => [
          machine.runtimeNodeId,
          machine,
        ])
      )
  )
  return (
    <>
      <SettingsSection
        title="Paired"
        help={HELP}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={nodes.isFetching}
            onClick={() => {
              setNow(Date.now())
              void nodes.refetch()
            }}
          >
            Refresh hosts
          </Button>
        }
      >
        <Show when={nodes.isFetching}>
          <LoadingIndicator label="Loading" />
        </Show>
        <Show when={nodes.isError}>
          <EmptyDescription role="status">
            {runtimeInventoryLoadNotice(nodes.error)}
          </EmptyDescription>
        </Show>
        <Show when={inventory()}>
          {(page) => (
            <>
              <Show when={page().nodes.length === 0}>
                <EmptyDescription role="status">No machines yet.</EmptyDescription>
              </Show>
              <For each={page().nodes}>
                {(node) => {
                  const approval = () =>
                    runtimeNodeApproval(
                      node,
                      relayMachinesByNode().get(node.id),
                      enrollment()?.denied === true &&
                        enrollment()?.deviceId === node.controlPlaneRuntimeNodeRefId
                    )
                  return (
                    <SettingsRow
                      label={node.displayName}
                      class="flex-wrap"
                      data-runtime-inventory-machine-row
                    >
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="text-xs text-muted-foreground">
                          {node.platform} · {node.softwareVersion}
                        </span>
                        <Badge variant={approval().variant}>{approval().label}</Badge>
                        <Badge variant="secondary">{nodeProofState(node, now())}</Badge>
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={`View runtimes on ${node.displayName}`}
                          aria-pressed={selectedId() === node.id ? 'true' : 'false'}
                          onClick={() => setSelectedId(node.id)}
                        >
                          View runtimes
                        </Button>
                      </div>
                    </SettingsRow>
                  )
                }}
              </For>
            </>
          )}
        </Show>
      </SettingsSection>
      <Show when={enrollment()}>
        {(pending) => (
          <SettingsSection title="This machine">
            <SettingsRow
              label={
                pending().denied
                  ? 'Denied on your main machine'
                  : enrollmentExpired()
                    ? 'Code expired, asking again'
                    : 'Waiting for your main machine'
              }
              description={
                pending().denied || enrollmentExpired()
                  ? undefined
                  : 'Match this code on your main machine to approve this device.'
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
            <Show
              when={
                !pending().denied &&
                !enrollmentExpired() &&
                now() < (activeObservation()?.renewalNoticeUntil ?? 0)
              }
            >
              <EmptyDescription role="status">Code expired, asking again</EmptyDescription>
            </Show>
            <Show when={pending().denied && retryFailed()}>
              <EmptyDescription role="alert">Couldn’t ask again. Try retrying.</EmptyDescription>
            </Show>
          </SettingsSection>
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
  const received = () => (connections.isFetching ? undefined : settledData(connections))
  const page = () => {
    const result = received()
    return result?.node.id === props.node.id &&
      result.node.controlPlaneRuntimeNodeRefId === props.node.controlPlaneRuntimeNodeRefId
      ? result
      : undefined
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
        title={`Runtimes on ${props.node.displayName}`}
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
          <LoadingIndicator label="Loading runtimes" />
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
            <>
              <Show when={result().discovery.state === 'unavailable'}>
                <EmptyDescription role="status">
                  The Control Plane is unavailable for this host. Registration is retained; refresh
                  to try again.
                </EmptyDescription>
              </Show>
              <Show
                when={result().discovery.state === 'available' && result().connections.length === 0}
              >
                <EmptyDescription role="status">
                  No runtimes were reported for this host.
                </EmptyDescription>
              </Show>
            </>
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
                  <dt class="w-44 shrink-0 text-muted-foreground">{label}</dt>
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
