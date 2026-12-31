import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  messageQueryOptions,
  searchOpenedMessages,
  settledData,
  useWorkspaceSearchQuery,
} from '@adea-ai/data'
import type {
  AgentSummary,
  ArtifactSummary,
  ChannelSummary,
  ProjectSummary,
  TaskSummary,
  WorkspaceSearchResult,
} from '@adea-ai/types'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSearchOps } from '@adea-ai/types/roam/search'
import {
  Bot,
  CheckCheck,
  DoorOpen,
  FileText,
  Hash,
  ListTodo,
  MessageSquare,
  MessagesSquare,
  Settings,
  SquareChevronRight,
} from '@lucide/solid'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { keyedRows } from './keyed-rows'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { staticIcon } from './static-icon'

import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { shortcutText } from '@adea-ai/dev-view/shortcuts'
import { conversationDisplayLabel } from './workspace-model'
import { fuzzyMatcher, normalText } from './workspace-text-match'
import {
  searchSettings,
  settingForResultId,
  settingResultId,
  settingsSectionName,
  type SettingsSearchEntry,
} from './settings-search'
import type { PrivateContentResolver } from './platform'
import { appCommands, type AppCommandResult } from './app-commands'
import { sessionCommands, type SessionCommandResult } from './roam/commands/session-commands'
import { createRoamSearch, type RoamSearchResult } from './roam/search/roam-search'
import {
  Command,
  CommandHint,
  CommandInput,
  CommandItem,
  CommandList,
  CommandStatus,
} from '@adea-ai/ui/components/ui/command'

type SearchResult =
  | WorkspaceSearchResult
  | RoamSearchResult
  | SessionCommandResult
  | AppCommandResult

// Drawn once per kind and copied into each result row (see static-icon).
const resultIcons = {
  action: staticIcon(CheckCheck),
  agent: staticIcon(Bot),
  'app-command': staticIcon(SquareChevronRight),
  artifact: staticIcon(FileText),
  channel: staticIcon(Hash),
  message: staticIcon(MessageSquare),
  project: staticIcon(DoorOpen),
  'roam-message': staticIcon(MessageSquare),
  'roam-session': staticIcon(MessagesSquare),
  'session-command': staticIcon(SquareChevronRight),
  settings: staticIcon(Settings),
  task: staticIcon(ListTodo),
} satisfies Record<SearchResult['kind'], () => JSX.Element>
const searchResultIcon = (kind: SearchResult['kind']) => resultIcons[kind]()

/**
 * cmdk resolves `aria-activedescendant` through an `encodeURIComponent()`d
 * `data-value` selector while items register their value raw, so the key has
 * to survive `encodeURIComponent` unchanged or the combobox loses its active
 * option for any result whose id contains a reserved character. Escape literal
 * underscores first so an encoded colon (`_3A`) cannot collide with `_3A` in an id.
 */
const searchResultKeys = new WeakMap<SearchResult, string>()
const searchResultKey = (result: SearchResult) => {
  const cached = searchResultKeys.get(result)
  if (cached !== undefined) return cached
  const key = encodeURIComponent(`${result.kind}:${result.id}`)
    .replaceAll('_', '_5F')
    .replaceAll('%', '_')
  searchResultKeys.set(result, key)
  return key
}

const quickResultLimit = 30
/** How many in-memory destinations lead the results once message search joins in. */
const destinationLimitWithMessages = 10

function sameList<T>(previous: readonly T[], next: readonly T[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1)
    if (previous[index] !== next[index]) return false
  return true
}

function resultsById(
  results: readonly SearchResult[] | undefined
): Map<string, SearchResult> | undefined {
  if (!results || results.length === 0) return undefined
  const byId = new Map<string, SearchResult>()
  for (const result of results) byId.set(result.id, result)
  return byId
}

function sameStringMap(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>
): boolean {
  if (previous === next) return true
  if (previous.size !== next.size) return false
  for (const [key, value] of previous) if (next.get(key) !== value) return false
  return true
}

// Projections are keyed by the source record so a remount of the palette (or a refresh that
// returns fresh record objects with the same values) reuses the result objects and their folded
// match text instead of rebuilding every destination and folding it again.
const projectProjections = new WeakMap<ProjectSummary, SearchResult>()
const channelProjections = new WeakMap<
  ChannelSummary,
  Readonly<{ names: ReadonlyMap<string, string>; result: SearchResult }>
>()
const agentProjections = new WeakMap<AgentSummary, SearchResult>()
const taskProjections = new WeakMap<TaskSummary, SearchResult>()
const artifactProjections = new WeakMap<ArtifactSummary, SearchResult>()
const settingProjections = new Map<string, SearchResult>()
const EMPTY_IDS: ReadonlySet<string> = new Set()

const channelSecondary = (kind: ChannelSummary['kind']): string =>
  kind === 'project'
    ? 'Project conversation'
    : kind === 'direct_agent'
      ? 'Direct Agent conversation'
      : 'Group conversation'

/** The matched range of a list, sharing one folded matcher across the palette's result groups. */
function matchRange(
  all: readonly SearchResult[],
  match: (text: string) => boolean,
  limit: number,
  end = all.length
): readonly SearchResult[] {
  const matches: SearchResult[] = []
  const stop = Math.min(end, all.length)
  for (let index = 0; index < stop; index += 1) {
    const result = all[index]!
    if (!match(matchText(result))) continue
    matches.push(result)
    if (matches.length === limit) break
  }
  return matches
}

/** Joins result lists in order, keeping the first of any result that appears twice. */
export function mergeSearchResults(
  ...lists: readonly (readonly SearchResult[])[]
): readonly SearchResult[] {
  const seen = new Set<string>()
  const merged: SearchResult[] = []
  for (const list of lists)
    for (const result of list) {
      const key = searchResultKey(result)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(result)
    }
  return merged
}
/** How long a private match's message metadata is reused before it is read again. */
const PRIVATE_MATCH_STALE_MS = 60_000

// Each destination's lower-cased match text, made once per result object rather than per keystroke.
const matchTexts = new WeakMap<SearchResult, string>()
const matchText = (result: SearchResult) => {
  let text = matchTexts.get(result)
  if (text === undefined) {
    text = normalText(`${result.label} ${result.secondary}`)
    matchTexts.set(result, text)
  }
  return text
}

/** Filters the in-memory destinations first and caps only what is shown. */
export function matchQuickResults(
  all: readonly SearchResult[],
  query: string,
  limit = quickResultLimit
): readonly SearchResult[] {
  if (!query) return all.slice(0, limit)
  return matchRange(all, fuzzyMatcher(query), limit)
}

export function WorkspaceSearchDialog(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  channels: readonly ChannelSummary[]
  client: AgentHqApiClient
  /** Fires on hover/focus of a result — prefetch its destination. */
  onChannelIntent?: (channelId: string) => void
  onClose: () => void
  online: boolean
  onSelect: (result: SearchResult, setting?: SettingsSearchEntry) => void
  open: boolean
  privateContent?: PrivateContentResolver
  projects: readonly ProjectSummary[]
  /** Sessions and messages of this workspace's Roam join the results when it is in use. */
  roam?: RoamConnection<RoamSearchOps>
  scopeChannelId?: string
  /** When set, scopes search to messages inside this Pi Roam session. */
  scopeRoamSessionId?: string
  tasks: readonly TaskSummary[]
  workspaceId: string
}) {
  const scoped = () => Boolean(props.scopeChannelId || props.scopeRoamSessionId)
  const [query, setQuery] = createSignal('')
  const [debouncedQuery, setDebouncedQuery] = createSignal('')
  // The row the person moved to, or none while the first row leads: a slower answer can add rows
  // above it, so the highlight follows the row, not its place.
  const [selectedKey, setSelectedKey] = createSignal<string>()
  // Kept with the query they answer: the previous query's matches are not the next one's.
  const [localAnswer, setLocalAnswer] = createSignal<
    Readonly<{ term: string; results: readonly SearchResult[] }>
  >({ term: '', results: [] })
  const localResults = () => (localAnswer().term === debouncedQuery() ? localAnswer().results : [])
  const [localSearching, setLocalSearching] = createSignal(false)
  let lastChannelIntent: string | undefined

  function prefetchChannel(channelId: string): void {
    if (lastChannelIntent === channelId) return
    lastChannelIntent = channelId
    props.onChannelIntent?.(channelId)
  }

  createEffect(query, (value) => {
    const timeout = window.setTimeout(() => setDebouncedQuery(value.trim()), 180)
    return () => window.clearTimeout(timeout)
  })

  // The server matches names only, so a search inside one conversation is all local.
  const remote = useWorkspaceSearchQuery(
    props.client,
    () => props.workspaceId,
    debouncedQuery,
    () => !scoped()
  )
  // Why the search cannot answer is a toast: the results list keeps its place.
  const searching = () => props.open && debouncedQuery().length >= 2
  createNoticeToast(
    () =>
      searching() && !props.online ? 'Offline. Search resumes when you reconnect.' : undefined,
    { key: 'workspace-search-offline', tone: 'warning' }
  )
  createNoticeToast(
    () =>
      props.open && remote.isError && !(searching() && !props.online)
        ? 'Search is temporarily unavailable. Your query was not lost.'
        : undefined,
    { key: 'workspace-search-unavailable' }
  )
  // A conversation's own search stays inside that conversation.
  const roamSearch = createRoamSearch(() => ({
    roam: props.scopeChannelId ? undefined : props.roam,
    query: debouncedQuery(),
    workspaceId: props.workspaceId,
    ...(props.scopeRoamSessionId ? { sessionId: props.scopeRoamSessionId } : {}),
  }))
  createNoticeToast(
    () => props.open && roamSearch.failed() && 'Some sessions could not be searched. Try again.',
    { key: 'workspace-search-roam', tone: 'warning' }
  )
  const queryClient = useQueryClient()
  const agentById = createMemo<ReadonlyMap<string, AgentSummary>>(
    () => {
      const byId = new Map<string, AgentSummary>()
      for (const agent of props.agents) byId.set(agent.id, agent)
      return byId
    },
    {
      // Only the Agent's name is read from this map (conversationDisplayLabel), so a refreshed
      // record with the same name does not invalidate every conversation label.
      equals: (previous, next) => {
        if (previous === next) return true
        if (previous.size !== next.size) return false
        for (const [id, agent] of previous) {
          const other = next.get(id)
          if (!other || other.name !== agent.name) return false
        }
        return true
      },
    }
  )
  // Conversations go by the names the sidebar gives them: an Agent's own conversation is titled
  // "Direct conversation" for every Agent.
  const conversationNames = createMemo<ReadonlyMap<string, string>>(
    () => {
      const agents = agentById()
      const names = new Map<string, string>()
      for (const channel of props.channels)
        names.set(channel.id, conversationDisplayLabel(channel, agents))
      return names
    },
    { equals: sameStringMap }
  )
  // Message bodies are searched here, over the history this client has opened.
  const openedResults = createMemo((): readonly SearchResult[] => {
    if (props.scopeRoamSessionId) return []
    const workspaceId = props.workspaceId
    const names = conversationNames()
    return searchOpenedMessages(queryClient, workspaceId, debouncedQuery(), {
      // A deleted conversation's messages can still be cached, but it cannot be opened.
      ...(props.scopeChannelId
        ? { channelId: props.scopeChannelId }
        : { inChannel: (channelId) => names.has(channelId) }),
      limit: 20,
    }).map(({ message, snippet }) => ({
      channelId: message.channelId,
      id: message.id,
      kind: 'message',
      label: snippet,
      messageId: message.id,
      secondary: `${names.get(message.channelId) ?? 'Conversation'} · ${
        message.threadRootMessageId ? 'Thread reply' : 'Message'
      }`,
      ...(message.taskId ? { taskId: message.taskId } : {}),
      ...(message.threadRootMessageId ? { threadRootMessageId: message.threadRootMessageId } : {}),
      workspaceId,
    }))
  })

  const openedIds = createMemo<ReadonlySet<string>>(() => {
    const opened = openedResults()
    if (opened.length === 0) return EMPTY_IDS
    const ids = new Set<string>()
    for (const result of opened) ids.add(result.id)
    return ids
  })

  createEffect(
    () => ({
      workspaceId: props.workspaceId,
      privateContent: props.privateContent,
      scopeChannelId: props.scopeChannelId,
      scopeRoamSessionId: props.scopeRoamSessionId,
      client: props.client,
      term: debouncedQuery(),
    }),
    ({ workspaceId, privateContent, scopeChannelId, scopeRoamSessionId, client, term }) => {
      let active = true
      if (!privateContent?.search || scopeRoamSessionId || term.length < 2) {
        setLocalAnswer({ term, results: [] })
        setLocalSearching(false)
        return
      }
      setLocalSearching(true)
      void privateContent
        .search({ limit: 20, query: term, workspaceId })
        .then(async (matches) => {
          let tasksById: Map<string, TaskSummary> | undefined
          const taskFor = (id: string) => {
            if (!tasksById) {
              tasksById = new Map()
              for (const task of untrack(() => props.tasks))
                if (!tasksById.has(task.id)) tasksById.set(task.id, task)
            }
            return tasksById.get(id)
          }
          const resolved = await Promise.all(
            matches.map(async (match): Promise<SearchResult | null> => {
              if (match.messageId) {
                try {
                  // Through the query cache: a message already read, or matched by an earlier
                  // query in this palette, is not fetched again.
                  const { message } = await queryClient.fetchQuery({
                    ...messageQueryOptions.detail(client, workspaceId, match.messageId),
                    staleTime: PRIVATE_MATCH_STALE_MS,
                  })
                  if (scopeChannelId && message.channelId !== scopeChannelId) return null
                  return {
                    channelId: message.channelId,
                    id: match.contentId,
                    kind: 'message',
                    label: match.snippet,
                    messageId: message.id,
                    secondary: 'Private message · this device only',
                    ...(message.taskId ? { taskId: message.taskId } : {}),
                    ...(message.threadRootMessageId
                      ? { threadRootMessageId: message.threadRootMessageId }
                      : {}),
                    workspaceId,
                  }
                } catch {
                  return null
                }
              }
              if (match.taskId) {
                // Read when the matches land: a task-list refresh while the palette is open
                // does not search the device again.
                const task = taskFor(match.taskId)
                return task
                  ? {
                      id: task.id,
                      kind: 'task',
                      label: task.title,
                      secondary: `${match.snippet} · private task content on this device`,
                      taskId: task.id,
                      workspaceId,
                    }
                  : null
              }
              return null
            })
          )
          if (active)
            setLocalAnswer({
              term,
              results: resolved.filter((result): result is SearchResult => Boolean(result)),
            })
        })
        .catch(() => {
          if (active) setLocalAnswer({ term, results: [] })
        })
        .finally(() => {
          if (active) setLocalSearching(false)
        })
      return () => {
        active = false
      }
    }
  )

  // Every in-memory destination. Each source list is projected once per change, and unchanged
  // records (even refreshed under fresh objects) keep their result object and folded match text.
  const projectResults = createMemo<readonly SearchResult[]>(
    (previousResults) => {
      const workspaceId = props.workspaceId
      const previous = resultsById(previousResults)
      const list = props.projects
      const results: SearchResult[] = []
      for (let index = 0; index < list.length; index += 1) {
        const project = list[index]!
        const identity = projectProjections.get(project)
        if (identity && identity.workspaceId === workspaceId) {
          results.push(identity)
          continue
        }
        const id = project.id
        const label = project.name
        const cached = previous?.get(id)
        if (
          cached &&
          cached.id === id &&
          cached.label === label &&
          cached.secondary === 'Project' &&
          cached.workspaceId === workspaceId
        ) {
          results.push(cached)
          continue
        }
        const result: SearchResult = {
          id,
          kind: 'project',
          label,
          secondary: 'Project',
          workspaceId,
        }
        projectProjections.set(project, result)
        results.push(result)
      }
      return results
    },
    { equals: sameList }
  )
  const channelResults = createMemo<readonly SearchResult[]>(
    (previousResults) => {
      const workspaceId = props.workspaceId
      const names = conversationNames()
      const previous = resultsById(previousResults)
      const list = props.channels
      const results: SearchResult[] = []
      for (let index = 0; index < list.length; index += 1) {
        const channel = list[index]!
        const identity = channelProjections.get(channel)
        if (identity && identity.names === names && identity.result.workspaceId === workspaceId) {
          results.push(identity.result)
          continue
        }
        const id = channel.id
        const label = names.get(id) ?? channel.title
        const secondary = channelSecondary(channel.kind)
        const cached = previous?.get(id)
        if (
          cached &&
          cached.id === id &&
          cached.label === label &&
          cached.secondary === secondary &&
          cached.workspaceId === workspaceId
        ) {
          results.push(cached)
          continue
        }
        const result: SearchResult = { id, kind: 'channel', label, secondary, workspaceId }
        channelProjections.set(channel, { names, result })
        results.push(result)
      }
      return results
    },
    { equals: sameList }
  )
  const agentResults = createMemo<readonly SearchResult[]>(
    (previousResults) => {
      const workspaceId = props.workspaceId
      const previous = resultsById(previousResults)
      const list = props.agents
      const results: SearchResult[] = []
      for (let index = 0; index < list.length; index += 1) {
        const agent = list[index]!
        const identity = agentProjections.get(agent)
        if (identity && identity.workspaceId === workspaceId) {
          results.push(identity)
          continue
        }
        const id = agent.id
        const label = agent.name
        const secondary = agent.roleSummary ?? 'Agent'
        const cached = previous?.get(id)
        if (
          cached &&
          cached.id === id &&
          cached.label === label &&
          cached.secondary === secondary &&
          cached.workspaceId === workspaceId
        ) {
          results.push(cached)
          continue
        }
        const result: SearchResult = { id, kind: 'agent', label, secondary, workspaceId }
        agentProjections.set(agent, result)
        results.push(result)
      }
      return results
    },
    { equals: sameList }
  )
  const taskResults = createMemo<readonly SearchResult[]>(
    (previousResults) => {
      const workspaceId = props.workspaceId
      const previous = resultsById(previousResults)
      const list = props.tasks
      const results: SearchResult[] = []
      for (let index = 0; index < list.length; index += 1) {
        const task = list[index]!
        const identity = taskProjections.get(task)
        if (identity && identity.workspaceId === workspaceId) {
          results.push(identity)
          continue
        }
        const id = task.id
        const label = task.title
        const secondary =
          task.objective ??
          (task.objectiveContentRefId
            ? 'Private objective unavailable on this device'
            : 'Objective unavailable')
        const cached = previous?.get(id)
        if (
          cached &&
          cached.id === id &&
          cached.label === label &&
          cached.secondary === secondary &&
          cached.workspaceId === workspaceId
        ) {
          results.push(cached)
          continue
        }
        const result: SearchResult = { id, kind: 'task', label, secondary, workspaceId }
        taskProjections.set(task, result)
        results.push(result)
      }
      return results
    },
    { equals: sameList }
  )
  const artifactResults = createMemo<readonly SearchResult[]>(
    (previousResults) => {
      const workspaceId = props.workspaceId
      const previous = resultsById(previousResults)
      const list = props.artifacts
      const results: SearchResult[] = []
      for (let index = 0; index < list.length; index += 1) {
        const artifact = list[index]!
        const identity = artifactProjections.get(artifact)
        if (identity && identity.workspaceId === workspaceId) {
          results.push(identity)
          continue
        }
        const id = artifact.id
        const label = artifact.filename
        const secondary = artifact.mediaType
        const taskId = artifact.taskId
        const cached = previous?.get(id)
        if (
          cached?.kind === 'artifact' &&
          cached.id === id &&
          cached.label === label &&
          cached.secondary === secondary &&
          cached.taskId === taskId &&
          cached.workspaceId === workspaceId
        ) {
          results.push(cached)
          continue
        }
        const result: SearchResult = {
          id,
          kind: 'artifact',
          label,
          secondary,
          taskId,
          workspaceId,
        }
        artifactProjections.set(artifact, result)
        results.push(result)
      }
      return results
    },
    { equals: sameList }
  )
  const paletteResults = createMemo<readonly SearchResult[]>(() => {
    const workspaceId = props.workspaceId
    const markAllReadShortcut = shortcutText('agent.mark-all-read')
    return [
      {
        id: 'mark-all-read',
        kind: 'action',
        label: 'Mark all conversations read',
        secondary: markAllReadShortcut
          ? `Marks every conversation read · ${markAllReadShortcut}`
          : 'Marks every conversation read',
        workspaceId,
      },
      {
        id: 'workspace-settings',
        kind: 'settings',
        label: 'Workspace settings',
        secondary: 'Account, appearance, input, privacy, and capabilities',
        workspaceId,
      },
    ]
  })
  const quickResults = createMemo(
    () => [
      ...projectResults(),
      ...channelResults(),
      ...agentResults(),
      ...taskResults(),
      ...artifactResults(),
      ...paletteResults(),
    ],
    { equals: sameList }
  )
  const commandResults = createMemo<readonly SearchResult[]>(() => [
    ...sessionCommands(props.workspaceId),
    ...appCommands(props.workspaceId),
  ])

  // The server knows a conversation by its title alone, so one listed here keeps its own name. One
  // that is not listed (just deleted) cannot be opened.
  const remoteResults = createMemo<readonly SearchResult[]>(() => {
    const results = settledData(remote)?.results ?? []
    const mapped: SearchResult[] = []
    let names: ReadonlyMap<string, string> | undefined
    for (const result of results) {
      if (result.kind !== 'channel') {
        mapped.push(result)
        continue
      }
      names ??= conversationNames()
      const name = names.get(result.id)
      if (name !== undefined) mapped.push({ ...result, label: name })
    }
    return mapped
  })

  // Settings the query names, each opening its section and flashing its row. The search is only
  // needed once the typed query has settled to a searched length, and keep each result object
  // stable while the same setting remains matched.
  const settingMatches = createMemo<readonly SearchResult[]>(
    () => {
      const live = query().trim()
      if (scoped() || debouncedQuery().length < 2 || !live) return []
      const workspaceId = props.workspaceId
      return searchSettings(live).map((entry) => {
        const id = settingResultId(entry)
        const label = entry.title
        const secondary = `Settings · ${settingsSectionName(entry.section)}`
        const cached = settingProjections.get(id)
        if (
          cached &&
          cached.label === label &&
          cached.secondary === secondary &&
          cached.workspaceId === workspaceId
        )
          return cached
        const result: SearchResult = { id, kind: 'settings', label, secondary, workspaceId }
        settingProjections.set(id, result)
        return result
      })
    },
    { equals: sameList }
  )

  /** Typing has not paused yet: messages and server matches are still those of the last search. */
  const typing = () => query().trim() !== debouncedQuery()

  const results = createMemo<readonly SearchResult[]>(
    () => {
      const debounced = debouncedQuery()
      // Destinations, actions and settings are matched in memory, so they follow every keystroke;
      // only the slower message and server search waits for typing to pause. Otherwise Enter pressed
      // right after typing would open whatever the previous query had highlighted.
      const live = query().trim()
      const scopedNow = scoped()
      if (scopedNow && debounced.length < 2) return []
      const match = live ? fuzzyMatcher(live) : undefined
      const commandMatches = scopedNow
        ? []
        : match
          ? matchRange(commandResults(), match, quickResultLimit)
          : commandResults().slice(0, quickResultLimit)
      if (debounced.length >= 2) {
        const opened = openedResults()
        const ids = openedIds()
        let paletteMatches: readonly SearchResult[] = []
        let destinations: readonly SearchResult[] = []
        if (!scopedNow) {
          const palettes = paletteResults()
          const allQuick = quickResults()
          const destinationCount = allQuick.length - palettes.length
          paletteMatches = match ? matchRange(palettes, match, palettes.length) : palettes.slice()
          destinations = match
            ? matchRange(allQuick, match, destinationLimitWithMessages, destinationCount)
            : allQuick.slice(0, Math.min(destinationLimitWithMessages, destinationCount))
        }
        const settingMatchesNow = scopedNow ? [] : settingMatches()
        const stillTyping = typing()
        const roamMatches = roamSearch.results()
        const localRaw = localResults()
        const localMatches =
          localRaw.length === 0
            ? localRaw
            : localRaw.filter((result) => !result.messageId || !ids.has(result.messageId))
        // Matches found for the text typed before stay listed while the new search runs only when
        // they match the new text too, so Enter right after typing never opens a stale row.
        let foldedLive: string | undefined
        const stillMatching = (matches: readonly SearchResult[], searchingAgain: boolean) => {
          if (!searchingAgain || matches.length === 0) return matches
          foldedLive ??= normalText(live)
          return matches.filter((result) => matchText(result).includes(foldedLive!))
        }
        return mergeSearchResults(
          paletteMatches,
          commandMatches,
          destinations,
          settingMatchesNow,
          stillMatching(opened, stillTyping),
          stillMatching(roamMatches, stillTyping || roamSearch.searching()),
          stillMatching(localMatches, stillTyping),
          scopedNow ? [] : stillMatching(remoteResults(), stillTyping || remote.isFetching)
        )
      }
      const quick = match
        ? matchRange(quickResults(), match, quickResultLimit)
        : quickResults().slice(0, quickResultLimit)
      // Before anything is typed the destinations come first.
      return live
        ? mergeSearchResults(commandMatches, quick)
        : mergeSearchResults(quick, commandMatches)
    },
    { equals: sameList }
  )
  // The search for what is typed has run: only then can it have missed. A search in one
  // conversation needs two characters.
  const searched = () => {
    const term = query().trim()
    return (
      term.length >= (scoped() ? 2 : 1) &&
      !typing() &&
      !remote.isFetching &&
      !localSearching() &&
      !roamSearch.searching()
    )
  }
  // Result sets churn per keystroke; keying rows keeps DOM (and selection
  // scroll position) stable for results that survive the merge.
  const resultRows = keyedRows(results, searchResultKey, (previous, next) => previous === next)
  const selectedRow = () => {
    const rows = resultRows()
    const key = selectedKey()
    return key === undefined ? rows[0] : (rows.find((entry) => entry.key === key) ?? rows[0])
  }

  createEffect(
    () =>
      [query().trim(), debouncedQuery(), props.scopeChannelId, props.scopeRoamSessionId] as const,
    () => {
      setSelectedKey(undefined)
    }
  )

  const select = (result: SearchResult) => {
    props.onSelect(result, result.kind === 'settings' ? settingForResultId(result.id) : undefined)
    props.onClose()
  }

  return (
    <ModalDialog
      modal={false}
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title={scoped() ? 'Search this conversation' : 'Search workspace'}
      description={
        scoped()
          ? 'Messages in this conversation.'
          : props.roam
            ? 'Projects, conversations, messages, Agents, and Tasks. Not documents or files.'
            : 'Search everything.'
      }
    >
      {/* The host owns ranking across quick destinations, local private hits,
          and remote hits; cmdk only owns selection and keyboard behavior. */}
      <Command
        class="h-auto"
        label={scoped() ? 'Search this conversation' : 'Search workspace'}
        shouldFilter={false}
        vimBindings={false}
        value={selectedRow()?.key ?? ''}
        onValueChange={(value) => {
          const rows = resultRows()
          const index = rows.findIndex((entry) => entry.key === value)
          if (index < 0) return
          setSelectedKey(index === 0 ? undefined : value)
          const result = rows[index]?.item()
          if (result?.kind === 'channel') prefetchChannel(result.id)
        }}
      >
        <CommandInput
          value={query()}
          onValueChange={setQuery}
          placeholder={scoped() ? 'Find a message' : 'Find a Project, conversation, Agent, or Task'}
          autofocus
        />
        <CommandList class="max-h-72" aria-label="Search results">
          <For each={resultRows()}>
            {(entry) => {
              const result = entry.item
              const channelId = () => {
                const item = result()
                return item.kind === 'channel' ? item.id : undefined
              }
              return (
                <CommandItem
                  value={entry.key}
                  title={result().label}
                  onSelect={() => select(result())}
                  onPointerEnter={() => {
                    const id = channelId()
                    if (id) prefetchChannel(id)
                  }}
                  onPointerLeave={() => {
                    const id = channelId()
                    if (id && lastChannelIntent === id) lastChannelIntent = undefined
                  }}
                >
                  {searchResultIcon(result().kind)}
                  <span class="flex min-w-0 flex-1 items-baseline gap-1.5">
                    <strong class="truncate font-semibold">{result().label}</strong>{' '}
                    <small class="min-w-1/4 flex-1 truncate text-xs text-muted-foreground">
                      {result().secondary}
                    </small>
                  </span>
                </CommandItem>
              )
            }}
          </For>
        </CommandList>
      </Command>
      <Show
        when={
          (remote.isFetching || localSearching() || roamSearch.searching()) &&
          debouncedQuery().length >= 2
        }
      >
        <CommandStatus>
          <Spinner size="sm" label="Searching" />
        </CommandStatus>
      </Show>
      <Show when={debouncedQuery().length >= 2}>
        <CommandStatus role="status">
          {props.scopeRoamSessionId
            ? 'Searches messages in this conversation.'
            : props.roam && !props.scopeChannelId
              ? "Searches your sessions and messages you've opened on this device."
              : "Searches messages you've opened on this device."}
        </CommandStatus>
      </Show>
      {/* Nothing typed is not a miss: an empty scoped search has no results yet. */}
      <Show when={searched() && !results().length}>
        <CommandStatus>
          {scoped() ? 'No message matches' : 'No workspace item matches'} “{query()}”.
        </CommandStatus>
      </Show>
      <CommandHint>↑↓ move · Enter open · Esc close</CommandHint>
    </ModalDialog>
  )
}

export type { SearchResult }
