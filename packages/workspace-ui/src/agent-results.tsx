/*
 * Agent view › Results (adea#447): everything the shown agent's Tasks and conversation produced,
 * in one shelf beside the conversation. Each row is a file, artifact or link a Task listed or the
 * agent made: its title on one line, its kind, the Task (or conversation) it came from and when.
 * A row opens what it can (an https address opens or downloads), and always jumps to its source.
 *
 * Nothing is stored for this: the list is the workspace's artifacts and the Tasks' references, as
 * the viewer's own reads return them (agent-results-model.ts decides what counts and dedupes).
 * Switching workspace, agent or conversation drops everything shown and every answer on its way.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  externalAgentConversationRef,
  type ArtifactSummary,
  type ProjectSummary,
  type TaskSummary,
} from '@adea-ai/types'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { ChevronDown, ChevronRight, Search } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from 'solid-js'

import { ResultRow } from './agent-result-row'
import {
  RESULT_GROUP_LABELS,
  buildAgentResults,
  filterResults,
  groupResultsByWeek,
  presentGroups,
  resultsScopeKey,
  rowsPastPage,
  unresolvedArtifactRefs,
  type AgentResult,
  type ResultGroup,
  type ResultsAgent,
} from './agent-results-model'
import { keepFocus } from './keep-focus'
import { visibleInterval } from './visible-interval'

/** The reads Results makes, all through the viewer's own authorized client. */
export type AgentResultsPort = Pick<
  AgentHqApiClient,
  'listArtifactsPage' | 'listTasks' | 'listProjects'
> &
  Partial<Pick<AgentHqApiClient, 'listArtifactsByIds'>>

/** Artifacts one read asks for: the server's own page bound. */
const PAGE = 200
/** How often the shelf is read again while it shows. */
const POLL_MS = 60_000

type ProjectOption = Readonly<{ value: string; label: string }>
const ALL_PROJECTS: ProjectOption = { value: 'all', label: 'All projects' }

type Read = Readonly<{
  /** The newest page. */
  page: readonly ArtifactSummary[]
  /** The artifacts the agent's Tasks name that the newest page did not cover. */
  named: readonly ArtifactSummary[]
  /** Older pages, read on request; a refresh keeps them. */
  older: readonly ArtifactSummary[]
  /** The cursor after the last page read; absent at the end. */
  next?: string
  tasks: readonly TaskSummary[]
  projects: readonly ProjectSummary[]
}>

export function AgentResults(props: {
  port: AgentResultsPort
  workspaceId: string | undefined
  /** The agent Agent view shows; none while no conversation is open. */
  agent: ResultsAgent | undefined
  /** The conversation Agent view shows: where a result with no Task jumps. */
  channelId: string | null
  /** Opens a Task; without it a Task is not a link. */
  onOpenTask?: (taskId: string) => void
  /** Opens a conversation; without it a conversation is not a link. */
  onOpenConversation?: (channelId: string) => void
}) {
  const scope = createMemo(() => resultsScopeKey(props.workspaceId, props.agent, props.channelId))
  const [read, setRead] = createSignal<Read>()
  const [failed, setFailed] = createSignal(false)
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [query, setQuery] = createSignal('')
  const [group, setGroup] = createSignal<ResultGroup | 'all'>('all')
  const [projectId, setProjectId] = createSignal<string>('all')
  const [weekOpen, setWeekOpen] = createSignal(true)
  const [earlierOpen, setEarlierOpen] = createSignal(true)
  createNoticeToast(error, { key: 'agent-results-error' })

  // Every answer is for the scope it was asked in; one that arrives after a switch is dropped.
  let epoch = 0
  // Reads of one scope can overlap (a slow one, then the window shown again): one that answers
  // after a newer read did is dropped.
  let started = 0
  let answered = 0
  const current = (asked: number, askedScope: string) => asked === epoch && scope() === askedScope

  /**
   * Artifacts the agent's Tasks name that no page returned, read by id when the client can. While
   * they cannot be read, the ones already shown stay.
   */
  const resolveListed = async (
    port: AgentResultsPort,
    workspaceId: string,
    agent: ResultsAgent,
    channelId: string | null,
    artifacts: readonly ArtifactSummary[],
    tasks: readonly TaskSummary[]
  ): Promise<readonly ArtifactSummary[]> => {
    if (!port.listArtifactsByIds) return []
    const ids = unresolvedArtifactRefs({
      workspaceId,
      agent,
      channelId,
      artifacts,
      tasks,
      limit: PAGE,
    })
    if (!ids.length) return []
    return port
      .listArtifactsByIds(workspaceId, ids)
      .catch(() => untrack(read)?.named.filter(({ id }) => ids.includes(id)) ?? [])
  }

  type Scope = Readonly<{
    askedScope: string
    port: AgentResultsPort
    workspaceId: string
    agent: ResultsAgent
    channelId: string | null
  }>
  const readFirst = async ({ askedScope, port, workspaceId, agent, channelId }: Scope) => {
    const asked = epoch
    const turn = ++started
    try {
      const [page, tasks, projects] = await Promise.all([
        port.listArtifactsPage(workspaceId, { limit: PAGE }),
        port.listTasks(workspaceId),
        port.listProjects(workspaceId).catch(() => [] as readonly ProjectSummary[]),
      ])
      const named = await resolveListed(port, workspaceId, agent, channelId, page.artifacts, tasks)
      if (!current(asked, askedScope) || turn < answered) return
      answered = turn
      const last = read()
      const older = last?.older.length
        ? [...rowsPastPage(last.page, page.artifacts), ...last.older]
        : []
      // With older pages shown, their cursor stands; otherwise the first page's.
      const next = older.length > 0 ? last?.next : page.next
      setRead({
        page: page.artifacts,
        named,
        older,
        ...(next === undefined ? {} : { next }),
        tasks,
        projects,
      })
      setFailed(false)
      setError(undefined)
    } catch {
      if (!current(asked, askedScope) || turn < answered) return
      if (!read()) setFailed(true)
      setError('Results could not be loaded. Try again.')
    }
  }

  const loadOlder = async () => {
    const askedScope = scope()
    const shown = read()
    const workspaceId = props.workspaceId
    if (!askedScope || !shown?.next || !workspaceId || loadingOlder()) return
    const asked = epoch
    setLoadingOlder(true)
    // Cleared first, so failing again is told again.
    setError(undefined)
    try {
      const page = await props.port.listArtifactsPage(workspaceId, {
        before: shown.next,
        limit: PAGE,
      })
      if (!current(asked, askedScope)) return
      setRead((last) => {
        if (!last) return last
        const { next: _done, ...rest } = last
        return {
          ...rest,
          // The newest page may have been read again since this one was asked for.
          older: [...last.older, ...rowsPastPage(shown.page, last.page), ...page.artifacts],
          ...(page.next === undefined ? {} : { next: page.next }),
        }
      })
    } catch {
      if (current(asked, askedScope)) setError('Older results could not be loaded. Try again.')
    } finally {
      if (asked === epoch) setLoadingOlder(false)
    }
  }

  // A new workspace, agent or conversation starts from nothing: no row or filter carries over.
  createEffect(
    // Keyed on the scope's text and the port alone: a fresh but equal agent record re-reads nothing.
    () => {
      const askedScope = scope()
      const port = props.port
      return untrack(() => {
        const workspaceId = props.workspaceId
        const agent = props.agent
        return askedScope && workspaceId && agent
          ? { askedScope, port, workspaceId, agent, channelId: props.channelId }
          : undefined
      })
    },
    (asking: Scope | undefined) => {
      epoch += 1
      setRead(undefined)
      setFailed(false)
      setLoadingOlder(false)
      setGroup('all')
      setProjectId('all')
      setQuery('')
      if (!asking) return
      const asked = epoch
      void readFirst(asking)
      return visibleInterval(() => {
        if (current(asked, asking.askedScope)) void readFirst(asking)
      }, POLL_MS)
    }
  )

  // The shown conversation's reference, which Octy's published results name (adea#447).
  const [conversationRef, setConversationRef] = createSignal<string>()
  createEffect(
    () => [props.workspaceId, props.channelId] as const,
    ([workspaceId, channelId]) => {
      setConversationRef(undefined)
      if (!workspaceId || !channelId) return
      let live = true
      void externalAgentConversationRef(workspaceId, channelId)
        .then((ref) => {
          if (live) setConversationRef(ref)
        })
        .catch(() => undefined)
      return () => {
        live = false
      }
    }
  )

  const results = createMemo(() => {
    const shown = read()
    const workspaceId = props.workspaceId
    const agent = props.agent
    if (!shown || !workspaceId || !agent) return undefined
    return buildAgentResults({
      workspaceId,
      agent,
      channelId: props.channelId,
      conversationRef: conversationRef(),
      artifacts: [...shown.page, ...shown.named, ...shown.older],
      tasks: shown.tasks,
    })
  })
  const groups = createMemo(() => presentGroups(results() ?? []))
  const projectOptions = createMemo((): readonly ProjectOption[] => {
    const used = new Set((results() ?? []).flatMap((result) => result.projectId ?? []))
    const named = (read()?.projects ?? [])
      .filter((project) => used.has(project.id))
      .map((project) => ({ value: project.id, label: project.name }))
      .toSorted((a, b) => a.label.localeCompare(b.label))
    return named.length ? [ALL_PROJECTS, ...named] : []
  })
  // A chosen kind or project with no results left has no control to clear it, so it stops counting.
  const shownGroup = () => {
    const chosen = group()
    return chosen !== 'all' && groups().includes(chosen) ? chosen : 'all'
  }
  const shownProject = () =>
    projectOptions().find((option) => option.value === projectId()) ?? ALL_PROJECTS
  const shown = createMemo(() =>
    filterResults(results() ?? [], {
      query: query(),
      group: shownGroup(),
      projectId: shownProject().value,
    })
  )
  const byWeek = createMemo(() => groupResultsByWeek(shown()))
  const filtering = () =>
    query().trim() !== '' || shownGroup() !== 'all' || shownProject() !== ALL_PROJECTS

  // Show older goes with the last page: the keyboard goes to the last result shown.
  let root: HTMLDivElement | undefined
  onSettled(() =>
    root
      ? keepFocus(root, () =>
          [
            ...(root?.querySelectorAll<HTMLElement>(
              '[data-result-key] a, [data-result-key] button:not(:disabled)'
            ) ?? []),
          ].at(-1)
        )
      : undefined
  )

  const empty = () => {
    if (!props.agent) return 'Open a conversation to see its agent’s results.'
    if (failed()) return 'Results are not available right now.'
    if (filtering()) return 'No results match.'
    return `${props.agent.name} has no results yet.`
  }

  return (
    <div
      ref={(element) => (root = element)}
      class="flex min-h-0 flex-1 flex-col"
      data-agent-results=""
    >
      <span class="sr-only" role="status" data-result-filter-result="">
        {filtering() && results()
          ? shown().length > 0
            ? `${shown().length} of ${results()!.length} results`
            : 'No results match'
          : ''}
      </span>
      <Show when={props.agent && (results()?.length ?? 0) > 0}>
        <div class="flex flex-col gap-2 px-3 pb-2">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <InputGroup class="min-w-40 flex-1">
              <InputGroupAddon align="inline-start">
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                placeholder="Search results"
                aria-label="Search results"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </InputGroup>
            <Show when={projectOptions().length > 0}>
              <Select<ProjectOption>
                options={[...projectOptions()]}
                value={shownProject()}
                onChange={(option) => setProjectId(option?.value ?? 'all')}
                optionValue="value"
                optionTextValue="label"
                itemComponent={(item) => (
                  <SelectItem item={item.item}>
                    <span class="block max-w-64 truncate" title={item.item.rawValue.label}>
                      {item.item.rawValue.label}
                    </span>
                  </SelectItem>
                )}
              >
                <SelectTrigger class="w-auto max-w-full min-w-32" aria-label="Project">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent class="w-auto min-w-(--anchor-width)" />
              </Select>
            </Show>
          </div>
          <Show when={groups().length > 1}>
            <ToggleGroup
              aria-label="Kind"
              size="sm"
              class="flex-wrap"
              value={shownGroup()}
              onChange={(value: string | null) =>
                setGroup((value as ResultGroup | 'all' | null) ?? 'all')
              }
            >
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <For each={groups()}>
                {(entry) => (
                  <ToggleGroupItem value={entry}>{RESULT_GROUP_LABELS[entry]}</ToggleGroupItem>
                )}
              </For>
            </ToggleGroup>
          </Show>
        </div>
      </Show>
      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-3">
        <Show
          when={!props.agent || failed() || results() !== undefined}
          fallback={<LoadingSkeleton label="Loading results" count={3} />}
        >
          <Show
            when={shown().length > 0}
            fallback={<EmptyDescription data-agent-results-empty="">{empty()}</EmptyDescription>}
          >
            <Show when={byWeek().thisWeek.length > 0}>
              <ResultGroupSection
                label="This week"
                items={byWeek().thisWeek}
                open={weekOpen()}
                onToggle={() => setWeekOpen((open) => !open)}
                onOpenTask={props.onOpenTask}
                onOpenConversation={props.onOpenConversation}
              />
            </Show>
            <Show when={byWeek().earlier.length > 0}>
              <ResultGroupSection
                label="Earlier"
                items={byWeek().earlier}
                open={earlierOpen()}
                onToggle={() => setEarlierOpen((open) => !open)}
                onOpenTask={props.onOpenTask}
                onOpenConversation={props.onOpenConversation}
              />
            </Show>
          </Show>
          <Show when={props.agent && read()?.next !== undefined}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="self-start"
              disabled={loadingOlder()}
              data-agent-results-older=""
              onClick={() => void loadOlder()}
            >
              Show older
            </Button>
          </Show>
        </Show>
      </div>
    </div>
  )
}

function ResultGroupSection(props: {
  label: string
  items: readonly AgentResult[]
  open: boolean
  onToggle: () => void
  onOpenTask?: (taskId: string) => void
  onOpenConversation?: (channelId: string) => void
}) {
  const id = () => `agent-results-${props.label.toLowerCase().replaceAll(' ', '-')}`
  return (
    <section aria-labelledby={`${id()}-label`} data-result-group={props.label}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        id={`${id()}-label`}
        aria-expanded={props.open ? 'true' : 'false'}
        aria-controls={id()}
        onClick={() => props.onToggle()}
      >
        <span class="text-muted-foreground">{props.label}</span>
        <Show when={props.open} fallback={<ChevronRight aria-hidden="true" />}>
          <ChevronDown aria-hidden="true" />
        </Show>
      </Button>
      <Show when={props.open}>
        <ul id={id()} class="m-0 flex list-none flex-col p-0">
          <For each={props.items} keyed={(item) => item.key}>
            {(result) => (
              <ResultRow
                result={result()}
                onOpenTask={props.onOpenTask}
                onOpenConversation={props.onOpenConversation}
              />
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}
