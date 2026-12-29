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
const searchResultKey = (result: SearchResult) =>
  encodeURIComponent(`${result.kind}:${result.id}`).replaceAll('_', '_5F').replaceAll('%', '_')

const quickResultLimit = 30
/** How many in-memory destinations lead the results once message search joins in. */
const destinationLimitWithMessages = 10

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
  const matches: SearchResult[] = []
  const match = fuzzyMatcher(query)
  for (const result of all) {
    if (!match(matchText(result))) continue
    matches.push(result)
    if (matches.length === limit) break
  }
  return matches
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
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  // Conversations go by the names the sidebar gives them: an Agent's own conversation is titled
  // "Direct conversation" for every Agent.
  const conversationNames = createMemo(
    () =>
      new Map(
        props.channels.map((channel) => [
          channel.id,
          conversationDisplayLabel(channel, agentById()),
        ])
      )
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
                const task = untrack(() => props.tasks).find(({ id }) => id === match.taskId)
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

  // Every in-memory destination. Filtering runs over the whole list and only the shown rows are
  // capped, so a match past the first screenful (or the palette actions at the end) stays findable.
  const quickResults = createMemo(() => {
    const all: SearchResult[] = [
      ...props.projects.map((project) => ({
        id: project.id,
        kind: 'project' as const,
        label: project.name,
        secondary: 'Project',
        workspaceId: props.workspaceId,
      })),
      ...props.channels.map((channel) => ({
        id: channel.id,
        kind: 'channel' as const,
        label: conversationNames().get(channel.id) ?? channel.title,
        secondary:
          channel.kind === 'project'
            ? 'Project conversation'
            : channel.kind === 'direct_agent'
              ? 'Direct Agent conversation'
              : 'Group conversation',
        workspaceId: props.workspaceId,
      })),
      ...props.agents.map((agent) => ({
        id: agent.id,
        kind: 'agent' as const,
        label: agent.name,
        secondary: agent.roleSummary ?? 'Agent',
        workspaceId: props.workspaceId,
      })),
      ...props.tasks.map((task) => ({
        id: task.id,
        kind: 'task' as const,
        label: task.title,
        secondary:
          task.objective ??
          (task.objectiveContentRefId
            ? 'Private objective unavailable on this device'
            : 'Objective unavailable'),
        workspaceId: props.workspaceId,
      })),
      ...props.artifacts.map((artifact) => ({
        id: artifact.id,
        kind: 'artifact' as const,
        label: artifact.filename,
        secondary: artifact.mediaType,
        taskId: artifact.taskId,
        workspaceId: props.workspaceId,
      })),
      {
        id: 'mark-all-read',
        kind: 'action' as const,
        label: 'Mark all conversations read',
        secondary: shortcutText('agent.mark-all-read')
          ? `Marks every conversation read · ${shortcutText('agent.mark-all-read')}`
          : 'Marks every conversation read',
        workspaceId: props.workspaceId,
      },
      {
        id: 'workspace-settings',
        kind: 'settings' as const,
        label: 'Workspace settings',
        secondary: 'Account, appearance, input, privacy, and capabilities',
        workspaceId: props.workspaceId,
      },
    ]
    return all
  })

  // The server knows a conversation by its title alone, so one listed here keeps its own name. One
  // that is not listed (just deleted) cannot be opened.
  const remoteResults = () =>
    (settledData(remote)?.results ?? []).flatMap((result) => {
      if (result.kind !== 'channel') return [result]
      const name = conversationNames().get(result.id)
      return name === undefined ? [] : [{ ...result, label: name }]
    })

  /** Typing has not paused yet: messages and server matches are still those of the last search. */
  const typing = () => query().trim() !== debouncedQuery()
  /**
   * Matches found for the text typed before stay listed while the new search runs only when they
   * match the new text too, so Enter right after typing never opens one that does not.
   */
  const stillMatching = (matches: readonly SearchResult[], searchingAgain: boolean) => {
    if (!searchingAgain) return matches
    const text = normalText(query().trim())
    return matches.filter((result) => matchText(result).includes(text))
  }

  const results = createMemo(() => {
    const debounced = debouncedQuery()
    // Destinations, actions and settings are matched in memory, so they follow every keystroke;
    // only the slower message and server search waits for typing to pause. Otherwise Enter pressed
    // right after typing would open whatever the previous query had highlighted.
    const live = query().trim()
    // The two palette entries sit at the end of the destinations; they are read from there
    // directly rather than by filtering every destination again.
    const match = fuzzyMatcher(live)
    const paletteMatches = scoped()
      ? []
      : quickResults()
          .slice(-2)
          .filter(
            (result) =>
              (result.kind === 'action' || result.kind === 'settings') && match(matchText(result))
          )
    const commandMatches = scoped()
      ? []
      : matchQuickResults(
          [...sessionCommands(props.workspaceId), ...appCommands(props.workspaceId)],
          live
        )
    // Settings the query names, each opening its section and flashing its row.
    const settingMatches: readonly SearchResult[] = scoped()
      ? []
      : searchSettings(live).map((entry) => ({
          id: settingResultId(entry),
          kind: 'settings' as const,
          label: entry.title,
          secondary: `Settings · ${settingsSectionName(entry.section)}`,
          workspaceId: props.workspaceId,
        }))
    if (debounced.length >= 2) {
      const opened = openedResults()
      const openedIds = new Set(opened.map(({ id }) => id))
      // The Projects, conversations and Agents the query names stay at the top while messages
      // and the server's matches join below them; the server's copy of one is not shown twice.
      const destinations = scoped()
        ? []
        : matchQuickResults(quickResults().slice(0, -2), live, destinationLimitWithMessages)
      return mergeSearchResults(
        paletteMatches,
        commandMatches,
        destinations,
        settingMatches,
        stillMatching(opened, typing()),
        stillMatching(roamSearch.results(), typing() || roamSearch.searching()),
        stillMatching(
          localResults().filter((result) => !result.messageId || !openedIds.has(result.messageId)),
          typing()
        ),
        scoped() ? [] : stillMatching(remoteResults(), typing() || remote.isFetching)
      )
    }
    if (scoped()) return []
    const quick = matchQuickResults(quickResults(), live)
    // Before anything is typed the destinations come first.
    return live
      ? mergeSearchResults(commandMatches, quick)
      : mergeSearchResults(quick, commandMatches)
  })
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
  const resultRows = keyedRows(results, searchResultKey)
  const selectedRow = () =>
    resultRows().find((entry) => entry.key === selectedKey()) ?? resultRows()[0]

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
          const index = resultRows().findIndex((entry) => entry.key === value)
          if (index < 0) return
          setSelectedKey(index === 0 ? undefined : value)
          const result = resultRows()[index]?.item()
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
