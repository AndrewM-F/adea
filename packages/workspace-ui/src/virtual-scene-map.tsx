import type { AgentHqApiClient, ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import {
  buildSceneGraph,
  createSceneEntityRegistry,
  isActiveStatus,
  layoutSceneGraph,
  sceneEntityId,
  type SceneEntity,
} from '@adea-ai/app-core/scene-graph'
import {
  settledConversationPage,
  settledData,
  useAgentListQuery,
  useChannelListQuery,
  useWorkspaceBootstrapQuery,
} from '@adea-ai/data'
import { useWorkspaceState } from '@adea-ai/state'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ChevronDown, ChevronUp } from 'lucide-solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
} from 'solid-js'

import { pendingLeadApprovals } from './lead-approval-decision'
import { leadChildJobsRead } from './lead-child-jobs-state'
import { useLeadTurnEvents } from './lead-turn-events'
import { machineSelection } from './machine-selection'
import {
  createSceneMapBinding,
  placeSceneHandles,
  type SceneMapHandle,
} from './virtual-scene-binding'
import { focusedConversations, virtualSceneInput } from './virtual-scene-model'
import { projectWorkspaceNavigation } from './workspace-model'

/** How often the focused conversations' lead turns are read again while the map is open. */
export const VIRTUAL_SCENE_REFRESH_MS = 15_000
/** The same window Threads reads, cut to what the map shows per area. */
const MAP_TURNS = 6

/**
 * Virtual view's workspace map (M26.02–M26.05): Agent view's workspace drawn as a spatial scene.
 * The commons holds the workspace lead (Octy); each sidebar conversation is an area with its agent
 * standing in it and its lead turns as markers; routes show where the lead is working and what
 * waits for the person. It reads Agent view's own queries and selectors and keeps no product state:
 * activating anything opens it in Agent view, where every decision is made.
 */
export function VirtualSceneMap(props: {
  client: AgentHqApiClient
  onOpenConversation: (channelId: string) => void
  onOpenAgents: () => void
}) {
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
  const channels = useChannelListQuery(props.client, workspaceId)
  const agentsQuery = useAgentListQuery(props.client, workspaceId)
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[workspaceId() ?? ''] ?? 0
  )
  const channelData = () => {
    const list = settledConversationPage(channels, audienceEpoch())
    return list?.conversationWorkspaceId === workspaceId() ? list : undefined
  }
  const agents = () => settledData(agentsQuery) ?? []
  const navigation = createMemo(() => projectWorkspaceNavigation([], channelData() ?? []))
  const focus = createMemo(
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
  onMount(() => {
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden')
        setTick((value) => value + 1)
    }, VIRTUAL_SCENE_REFRESH_MS)
    onCleanup(() => clearInterval(timer))
  })
  let epoch = 0
  createEffect(() => {
    void tick()
    const id = workspaceId()
    const ids = focus() ? focus().split('\u0000') : []
    const current = ++epoch
    if (!id || ids.length === 0) {
      setLeadTurns(new Map())
      setChildJobs(new Map())
      return
    }
    void (async () => {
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
      setLeadTurns(turns)
      setChildJobs(children)
    })()
  })

  const lead = () => agents().find((agent) => agent.isWorkspaceLead)
  const leadChannelId = () =>
    navigation().directAgentChannels.find((channel) => channel.agentId === lead()?.id)?.id
  // The lead's newest live turn in its own conversation streams its events, like Threads does, so a
  // governed effect waiting on the owner shows on the map.
  const leadTurn = () => {
    const channelId = leadChannelId()
    const newest = channelId ? leadTurns().get(channelId)?.[0] : undefined
    return newest && liveTurn(newest) ? newest : undefined
  }
  const leadEventsSource = () => {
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
  const decisions = () => pendingLeadApprovals(leadEvents.events()).length

  const input = createMemo(() => {
    const current = workspace()
    if (!current || !channelData()) return undefined
    return virtualSceneInput({
      workspace: current,
      agents: agents(),
      navigation: navigation(),
      machineChoice: machineSelection(current.id)?.choice,
      leadTurns: leadTurns(),
      childJobs: childJobs(),
    })
  })
  const graph = createMemo(() => {
    const value = input()
    return value ? buildSceneGraph(value.snapshot) : undefined
  })
  const layout = createMemo(() => {
    const value = input()
    const current = graph()
    return value && current
      ? layoutSceneGraph(current, {
          conversationOrder: value.conversationOrder,
          turnOrder: value.turnOrder,
        })
      : undefined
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
    if (conversation) props.onOpenConversation(conversation)
  }

  let areas!: SVGGElement
  let points!: SVGGElement
  onMount(() => {
    const registry = createSceneEntityRegistry<SceneMapHandle>(
      createSceneMapBinding({ areas, points }, { activate })
    )
    createEffect(() => {
      const next = graph()
      const placed = layout()
      untrack(() => {
        registry.apply(next)
        if (next && placed) placeSceneHandles(next.entities, registry.get, placed)
      })
    })
    createEffect(() => {
      const selected = selectedChannelId()
      for (const node of areas.querySelectorAll('[data-selected]'))
        node.removeAttribute('data-selected')
      if (!selected || !graph()) return
      areas
        .querySelector(
          `[data-scene-entity="${CSS.escape(sceneEntityId('conversation', selected))}"]`
        )
        ?.setAttribute('data-selected', 'true')
    })
    onCleanup(() => registry.clear())
  })

  const point = (id: string) => {
    const placement = layout()?.placements.get(id as never)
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
        <h2 class="text-sm font-medium">Workspace map</h2>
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
          aria-expanded={!collapsed()}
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
          <p class="p-3 text-xs text-muted-foreground" role="status">
            Loading the workspace…
          </p>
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
