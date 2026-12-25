import type { AgentHqApiClient, ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import {
  buildSceneGraph,
  createSceneEntityRegistry,
  createSceneProfiler,
  isActiveStatus,
  layoutSceneGraph,
  profiledSceneBinding,
  sceneEntityId,
  type SceneEntity,
  type SceneProfiler,
} from '@adea-ai/app-core/scene-graph'
import {
  settledConversationPage,
  keptData,
  settledData,
  useAgentListQuery,
  useChannelActivityQuery,
  useChannelListQuery,
  useReadStateQuery,
  useWorkspaceBootstrapQuery,
} from '@adea-ai/data'
import type { SimSceneEntity } from '@adea-ai/spatial/sim-bridge'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ChevronDown, ChevronUp } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'

import { runLoaded } from './run-loaded'
import { leadChildJobsRead } from './lead-child-jobs-state'
import { useLeadTurnEvents } from './lead-turn-events'
import { leadTurnEnded } from './lead-turn-state'
import { createMachineConnection } from './machine-connection'
import { machineSelection } from './machine-selection'
import {
  createSceneMapBinding,
  markSelectedArea,
  mapSceneLayout,
  placeSceneHandles,
  type SceneMapHandle,
} from './virtual-scene-binding'
import { VirtualSceneDispatch } from './virtual-scene-dispatch'
import { useViewActive } from './view-active'
import { sceneWireEntities } from './virtual-scene-wire'
import { focusedConversations, virtualSceneInput } from './virtual-scene-model'
import { projectWorkspaceNavigation } from './workspace-model'

/** The local-storage key that opts this browser into scene profiling. */
export const SCENE_PROFILE_STORAGE_KEY = 'adea:scene-profile'

/**
 * The map's profiler when this browser opted in (`localStorage['adea:scene-profile'] = '1'`), else
 * undefined, so an ordinary session pays nothing. An opted-in profiler is also reachable as
 * `globalThis.adeaSceneProfile`, so `adeaSceneProfile.hotSpots()` in the console ranks where
 * the map's time goes (#27). It only holds phase names and durations, never workspace content.
 */
export function sceneMapProfiler(
  storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage
): SceneProfiler | undefined {
  let enabled = false
  try {
    enabled = storage?.getItem(SCENE_PROFILE_STORAGE_KEY) === '1'
  } catch {
    // Storage that refuses to be read leaves profiling off.
  }
  if (!enabled) return undefined
  const holder = globalThis as { adeaSceneProfile?: SceneProfiler }
  holder.adeaSceneProfile ??= createSceneProfiler()
  return holder.adeaSceneProfile
}

export type VirtualWireScene = Readonly<{
  workspaceId: string
  entities: readonly SimSceneEntity[]
}>

/**
 * How often the focused conversations' lead turns are read again while the map is open: the
 * cadence Tasks uses, so the two never show the same turn in different states for long.
 */
export const VIRTUAL_SCENE_REFRESH_MS = 15_000
/** While a focused turn is live, the map reads as often as Tasks does for a live turn. */
export const VIRTUAL_SCENE_LIVE_REFRESH_MS = 5_000
/** The same window Tasks reads, cut to what the map shows per area. */
const MAP_TURNS = 6
/** How long a burst of conversation list refetches settles before the map reads lead turns. */
const LEAD_TURN_COALESCE_MS = 200

/**
 * Virtual view's workspace map (M26.02–M26.05): Agent view's workspace drawn as a spatial scene.
 * The commons holds the workspace lead (Octy); each sidebar conversation is an area with its agent
 * standing in it and its lead turns as markers; routes show where the lead is working and what
 * waits for the person. It reads Agent view's own queries and selectors and keeps no product state.
 * Choosing an area selects that conversation, the same selection the sidebar shows; from there the
 * person opens it in Agent view or messages Octy about it. Agents and markers open Agent view.
 */
export function VirtualSceneMap(props: {
  client: AgentHqApiClient
  onOpenConversation: (channelId: string) => void
  onOpenAgents: () => void
  /** The map's scene as the Agent Sim scene channel sends it; undefined while there is none. */
  onScene?: (scene: VirtualWireScene | undefined) => void
  /** Times every update phase and binding call (#27); see `sceneMapProfiler` for the opt-in. */
  profiler?: SceneProfiler
}) {
  const profiler = props.profiler
  const timed = <T,>(phase: string, run: () => T): T =>
    profiler ? profiler.measure(phase, run) : run()
  // The map stays mounted while another view shows. It then does no work of its own: no polling,
  // no lead-turn reads or streams, no machine presence, and its scene holds still instead of being
  // rebuilt for every workspace event. Showing it again catches up once.
  const active = useViewActive()
  const whileActive = <T,>(compute: () => T, initial?: T) =>
    createMemo<T>((previous?: T) => {
      const prior = previous ?? initial
      return active() || prior === undefined ? compute() : prior
    })
  const bootstrap = useWorkspaceBootstrapQuery(props.client)
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const workspace = () => {
    const data = settledData(bootstrap)
    return (
      data?.workspaces.find(({ id }) => id === selectedWorkspaceId()) ??
      data?.activeWorkspace ??
      undefined
    )
  }
  const workspaceId = () => workspace()?.id
  // Virtual view connects the workspace's machine itself, so the map and "Message Octy" work
  // whichever view this browser opened first.
  createMachineConnection({
    client: props.client,
    workspaceId: () => (active() ? workspaceId() : undefined),
    userId: () => settledData(bootstrap)?.principal.userId,
  })
  const channels = useChannelListQuery(props.client, workspaceId)
  const activity = useChannelActivityQuery(workspaceId)
  const agentsQuery = useAgentListQuery(props.client, workspaceId)
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[workspaceId() ?? ''] ?? 0
  )
  const channelData = () => {
    const list = settledConversationPage(channels, audienceEpoch())
    return list?.conversationWorkspaceId === workspaceId() ? list : undefined
  }
  const agents = whileActive(() => keptData(agentsQuery) ?? [])
  // The same read state the sidebar orders by, from the same cache entry.
  const readStateQuery = useReadStateQuery(props.client, workspaceId)
  const readState = () => keptData(readStateQuery)?.readState ?? []
  const navigation = whileActive(() =>
    timed('conversation_list.project', () => projectWorkspaceNavigation([], channelData() ?? []))
  )
  const focus = whileActive(
    () => focusedConversations(navigation(), agents(), selectedChannelId()).join('\u0000'),
    ''
  )

  const [leadTurns, setLeadTurns] = createSignal<ReadonlyMap<string, readonly ApiLeadTurnStatus[]>>(
    new Map()
  )
  const [childJobs, setChildJobs] = createSignal<ReadonlyMap<string, readonly ApiLeadTurnChild[]>>(
    new Map()
  )
  const [tick, setTick] = createSignal(0)
  const anyLive = createMemo(() =>
    [...leadTurns().values()].some((turns) => turns[0] !== undefined && liveTurn(turns[0]))
  )
  createEffect(
    () =>
      active() ? (anyLive() ? VIRTUAL_SCENE_LIVE_REFRESH_MS : VIRTUAL_SCENE_REFRESH_MS) : undefined,
    (ms) => {
      if (ms === undefined) return
      return visibleInterval(() => setTick((value) => value + 1), ms)
    }
  )
  let epoch = 0
  let lastRead = ''
  createEffect(
    () => {
      if (!active()) return
      void tick()
      // Every channel event and every resync refetches the conversation list, and every message
      // event refreshes the activity cue, so the map re-reads lead turns then too: a turn started
      // from Agent view shows up without waiting for the next tick, and a replay or resync
      // converges the map with the durable state (#27). The fetch time, not the list: a refetch
      // that changes no channel keeps the same list.
      void channels.dataUpdatedAt
      void activity.dataUpdatedAt
      return { id: workspaceId(), focused: focus() }
    },
    (input) => {
      if (!input) {
        // The first read after showing again is not held back to coalesce a burst.
        lastRead = ''
        return
      }
      const { id, focused } = input
      const ids = focused ? focused.split('\u0000') : []
      const current = ++epoch
      if (!id || ids.length === 0) {
        setLeadTurns((previous) => (previous.size === 0 ? previous : new Map()))
        setChildJobs((previous) => (previous.size === 0 ? previous : new Map()))
        return
      }
      // A burst of message events refetches the conversation list several times in a row; reading
      // once after the burst settles keeps one round of lead turn reads per burst. The first read
      // after a workspace or focus change is not delayed.
      const readKey = `${id}\u0001${focused}`
      const delay = readKey === lastRead ? LEAD_TURN_COALESCE_MS : 0
      lastRead = readKey
      const readLeadTurns = async () => {
        const turns = new Map<string, readonly ApiLeadTurnStatus[]>()
        const children = new Map<string, readonly ApiLeadTurnChild[]>()
        await Promise.all(
          ids.map(async (channelId) => {
            try {
              const response = await props.client.getChannelLeadTurns(id, channelId, {
                limit: MAP_TURNS,
              })
              if (!Array.isArray(response.leadTurns)) return
              turns.set(channelId, response.leadTurns)
              // The newest turn's child jobs, read from its machine while it is live.
              const newest = response.leadTurns[0]
              if (!newest || !liveTurn(newest)) return
              const read = leadChildJobsRead(
                await props.client.getLeadTurnChildren(id, newest.intentId)
              )
              if (read.availability === 'available') children.set(newest.intentId, read.children)
            } catch {
              // An unreadable conversation keeps no markers; the area still shows.
            }
          })
        )
        if (current !== epoch) return
        // A poll that reads the same turns keeps the same map, so the scene is not rebuilt and laid
        // out again for nothing.
        setLeadTurns((previous) => (sameEntries(previous, turns) ? previous : turns))
        setChildJobs((previous) => (sameEntries(previous, children) ? previous : children))
      }
      const timer = setTimeout(() => void readLeadTurns(), delay)
      return () => clearTimeout(timer)
    }
  )

  // Memos, and the lead looked up once per search: with hundreds of agents and direct channels a
  // `find` that re-read `lead()` for every channel cost tens of milliseconds per read, and the
  // lead-turn and event-stream accessors below read it on every refetch.
  const lead = createMemo(() => agents().find((agent) => agent.isWorkspaceLead))
  const leadChannel = createMemo(() => {
    const leadId = lead()?.id
    return leadId === undefined
      ? undefined
      : navigation().directAgentChannels.find((channel) => channel.agentId === leadId)
  })
  const leadChannelId = () => leadChannel()?.id
  // The lead's newest live turn in its own conversation streams its events, like Tasks does, so a
  // governed effect waiting on the owner shows on the map.
  const leadTurn = () => {
    const channelId = leadChannelId()
    const newest = channelId ? leadTurns().get(channelId)?.[0] : undefined
    return newest && liveTurn(newest) ? newest : undefined
  }
  const leadEventsSource = () => {
    if (!active()) return undefined
    const turn = leadTurn()
    const id = workspaceId()
    if (!id || !turn?.dispatchId || !turn.messageId) return undefined
    return props.client.leadTurnEvents(id, {
      dispatchId: turn.dispatchId,
      messageId: turn.messageId,
    })
  }
  const leadDispatch = createMemo(() =>
    leadEventsSource() ? (leadTurn()?.dispatchId ?? undefined) : undefined
  )
  const leadEvents = useLeadTurnEvents({ source: leadEventsSource, dispatchId: leadDispatch })
  // The code that reads what a turn asks loads with the first turn.
  const [pendingApprovals, setPendingApprovals] =
    createSignal<typeof import('./pending-lead-approvals').pendingLeadApprovals>()
  createEffect(
    () => leadDispatch() !== undefined && !pendingApprovals(),
    (needed) => {
      if (!needed) return
      return runLoaded(
        () => import('./pending-lead-approvals'),
        ({ pendingLeadApprovals }) => {
          setPendingApprovals(() => pendingLeadApprovals)
          return () => undefined
        }
      )
    }
  )
  // A turn that ended waits on nobody, whatever it left unanswered.
  const decisions = () =>
    leadTurnEnded(leadTurn()) ? 0 : (pendingApprovals()?.(leadEvents.events()).length ?? 0)

  const input = whileActive(() => {
    const current = workspace()
    if (!current || !channelData()) return undefined
    return virtualSceneInput({
      workspace: current,
      agents: agents(),
      navigation: navigation(),
      readState: readState(),
      machineChoice: machineSelection(current.id)?.choice,
      leadTurns: leadTurns(),
      childJobs: childJobs(),
    })
  })
  const graph = createMemo(() => {
    const value = input()
    return value ? timed('update.build', () => buildSceneGraph(value.snapshot)) : undefined
  })
  const layout = createMemo(() => {
    const value = input()
    const current = graph()
    return value && current
      ? timed('update.layout', () =>
          layoutSceneGraph(current, {
            conversationOrder: value.conversationOrder,
            turnOrder: value.turnOrder,
          })
        )
      : undefined
  })

  /** What the map draws: the layout with each area's agents capped to the room it has. */
  const drawn = createMemo(() => {
    const current = graph()
    const placed = layout()
    return current && placed ? mapSceneLayout(current.entities, placed) : undefined
  })

  createEffect(
    () => {
      const current = graph()
      const placed = layout()
      const id = workspaceId()
      return current && placed && id
        ? { workspaceId: id, entities: sceneWireEntities(current, placed) }
        : undefined
    },
    (scene) => {
      props.onScene?.(scene)
    }
  )
  onCleanup(() => {
    // A read still in flight when the map closes never lands.
    epoch += 1
    props.onScene?.(undefined)
  })

  const conversationOf = (entity: SceneEntity): string | undefined => {
    let current: SceneEntity | undefined = entity
    while (current) {
      if (current.detail.kind === 'conversation') return current.backendId
      current = current.parentId ? graph()?.byId.get(current.parentId) : undefined
    }
    return undefined
  }
  const activate = (entity: SceneEntity) => {
    if (entity.detail.kind === 'agent') {
      const direct = navigation().directAgentChannels.find(
        (channel) => channel.agentId === entity.backendId
      )
      if (direct) props.onOpenConversation(direct.id)
      else props.onOpenAgents()
      return
    }
    const conversation = conversationOf(entity)
    if (!conversation) return
    if (entity.detail.kind === 'conversation') {
      const store = workspaceStore.getState()
      store.setSelectedProjectId(null)
      store.setSelectedChannelId(conversation)
      return
    }
    props.onOpenConversation(conversation)
  }
  const selectedArea = () => {
    const id = selectedChannelId()
    const entity = id ? graph()?.byId.get(sceneEntityId('conversation', id)) : undefined
    return entity?.detail.kind === 'conversation' ? entity : undefined
  }
  let areas!: SVGGElement
  let points!: SVGGElement
  // Bound to the layers on the first apply below, which runs once they are rendered.
  let registry: ReturnType<typeof createSceneEntityRegistry<SceneMapHandle>> | undefined
  const sceneRegistry = () => {
    if (registry) return registry
    const binding = createSceneMapBinding({ areas, points }, { activate })
    return (registry = createSceneEntityRegistry<SceneMapHandle>(
      profiler ? profiledSceneBinding(binding, profiler) : binding
    ))
  }
  createEffect(
    () => ({ next: graph(), placed: drawn() }),
    ({ next, placed }) => {
      const current = sceneRegistry()
      timed('update.apply', () => current.apply(next))
      if (next && placed)
        timed('update.place', () => placeSceneHandles(next.entities, current.get, placed))
    }
  )
  createEffect(
    () => {
      void graph()
      return selectedChannelId()
    },
    (selected) => {
      markSelectedArea(areas, selected ? sceneEntityId('conversation', selected) : null)
    }
  )
  onCleanup(() => registry?.clear())

  const point = (id: string) => {
    const placement = drawn()?.placements.get(id as never)
    return placement?.kind === 'point' ? placement.at : undefined
  }
  const routes = () => layout()?.routes ?? []
  const leadRoutes = () =>
    routes().filter((route) => route.lead && isActiveStatus(route.status)).length
  const runtime = () => input()?.snapshot.runtime ?? 'unknown'
  const [collapsed, setCollapsed] = createSignal(
    typeof window !== 'undefined' && window.matchMedia?.('(max-width: 48rem)').matches === true
  )

  return (
    <section
      aria-label="Workspace map"
      class="absolute inset-x-3 top-3 z-10 ml-auto flex max-h-3/4 max-w-md flex-col rounded-lg border bg-background/95 shadow-lg backdrop-blur"
      data-virtual-scene-map
    >
      <header class="flex items-center gap-2 border-b px-3 py-2">
        <h2 class="min-w-0 truncate text-sm font-medium" title="Workspace map">
          Workspace map
        </h2>
        <p class="min-w-0 flex-1 truncate text-xs text-muted-foreground" role="status">
          {coordinationCopy({
            lead: lead()?.name,
            working: leadRoutes(),
            decisions: decisions(),
            runtime: runtime(),
          })}
        </p>
        <Show when={decisions() > 0 && leadChannelId()}>
          {(channelId) => (
            <Button
              size="sm"
              variant="outline"
              onClick={() => props.onOpenConversation(channelId())}
            >
              Review
            </Button>
          )}
        </Show>
        <ActionButton
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-expanded={!collapsed() ? 'true' : 'false'}
          aria-label={collapsed() ? 'Show workspace map' : 'Hide workspace map'}
          tooltip={collapsed() ? 'Show workspace map' : 'Hide workspace map'}
          onClick={() => setCollapsed((value) => !value)}
        >
          <Show when={collapsed()} fallback={<ChevronUp aria-hidden="true" />}>
            <ChevronDown aria-hidden="true" />
          </Show>
        </ActionButton>
      </header>
      <div class="min-h-0 overflow-auto p-2" hidden={collapsed()}>
        <Show when={!graph()}>
          <LoadingIndicator label="Loading the workspace" />
        </Show>
        <svg
          role="group"
          aria-label="Conversations and agents"
          class="block h-auto w-full select-none"
          viewBox={`0 0 ${layout()?.width ?? 1} ${layout()?.height ?? 1}`}
          display={graph() ? undefined : 'none'}
        >
          <g
            ref={(element) => {
              areas = element
            }}
            data-scene-areas
          />
          <g data-scene-routes aria-hidden="true">
            <For each={routes()}>
              {(route) => (
                <Show when={point(route.from) && point(route.to)}>
                  <line
                    x1={point(route.from)!.x}
                    y1={point(route.from)!.y}
                    x2={point(route.to)!.x}
                    y2={point(route.to)!.y}
                    class={
                      route.status === 'awaiting_input'
                        ? 'stroke-warning'
                        : route.status === 'error'
                          ? 'stroke-destructive'
                          : 'stroke-primary/60'
                    }
                    stroke-width={route.lead ? 2 : 1.25}
                    stroke-dasharray={route.status === 'queued' ? '4 4' : undefined}
                    data-route={route.id}
                    data-status={route.status}
                  />
                </Show>
              )}
            </For>
          </g>
          <g
            ref={(element) => {
              points = element
            }}
            data-scene-points
          />
        </svg>
        <Show when={selectedArea()}>
          {(area) => (
            <div
              class="mt-2 grid grid-cols-1 gap-2 rounded-md border bg-card p-2"
              aria-label={`${area().label} actions`}
              role="group"
            >
              <div class="flex flex-wrap items-center gap-2">
                <p class="min-w-40 flex-1 truncate text-sm font-medium" title={area().label}>
                  {area().label}
                </p>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => props.onOpenConversation(area().backendId)}
                >
                  Open in Agent view
                </Button>
              </div>
              <Show when={workspaceId()}>
                {(id) => (
                  <VirtualSceneDispatch
                    client={props.client}
                    workspaceId={id()}
                    lead={lead()}
                    leadChannel={leadChannel()}
                    about={area().backendId === leadChannel()?.id ? undefined : area().label}
                    onSent={() => setTick((value) => value + 1)}
                  />
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>
    </section>
  )
}

const LIVE_TURN_STATES: ReadonlySet<ApiLeadTurnStatus['state']> = new Set([
  'prepared',
  'dispatch_pending',
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
])
/** Whether two reads hold the same entries, so the newer one can be dropped. */
function sameEntries<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (!b.has(key)) return false
    if (JSON.stringify(value) !== JSON.stringify(b.get(key))) return false
  }
  return true
}

function liveTurn(turn: ApiLeadTurnStatus) {
  return LIVE_TURN_STATES.has(turn.state)
}

/** One line on what the lead coordinates right now, for the map's header. */
export function coordinationCopy(input: {
  lead: string | undefined
  working: number
  decisions: number
  runtime: 'online' | 'offline' | 'unknown'
}): string {
  const lead = input.lead ?? 'The lead'
  if (input.runtime === 'offline')
    return `${lead}'s machine is offline. Work waits there; nothing moves on its own.`
  const parts: string[] = []
  if (input.working > 0)
    parts.push(
      `${lead} is working in ${input.working} conversation${input.working === 1 ? '' : 's'}`
    )
  if (input.decisions > 0)
    parts.push(`${input.decisions} decision${input.decisions === 1 ? ' waits' : 's wait'} for you`)
  return parts.length ? parts.join(' · ') : `${lead} is ready.`
}
