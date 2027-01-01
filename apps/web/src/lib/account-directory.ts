// The account-wide directory and inbox seam (M11.03, #1174).
//
// Everything here consumes only the account-scoped client and query options
// the wiring slice published (#1203): the pages are keyed outside the
// per-workspace prefix, so the selected workspace never scopes, hides, or
// evicts them. This module keeps the URL/search patches, the cursor-paged
// query composition, and the account-identity cache guard in one place so the
// surface component stays presentational.
import type { AccountDirectoryApiClient } from '@adea-ai/api-client/account-directory'
import type {
  AccountConversationInboxEntry,
  AccountDirectoryAgent,
  AccountDirectoryPageInput,
} from '@adea-ai/types/account-directory'
import type { WorkspaceSummary } from '@adea-ai/types'
import {
  accountQueryKeys,
  accountQueryOptions,
  attendedRefetchInterval,
  useQueries,
} from '@adea-ai/data'
import { clearPrincipalScopedQueryData } from '@adea-ai/data/events'
import { QueryClient, useQueryClient } from '@tanstack/solid-query'
import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'
import { ApiClientError } from '@adea-ai/api-client'

/** Page size requested for every account-wide page. The server clamps 1..100. */
const ACCOUNT_DIRECTORY_PAGE_SIZE = 25

/**
 * While the inbox is open, its pages follow the same slow poll as the account
 * summary, so unread badges move as data refreshes without a faster lane.
 */
const ACCOUNT_INBOX_REFETCH_INTERVAL_MS = 60_000

/**
 * Prefixes of the account-wide page keys in `@adea-ai/data`. Invalidation is
 * prefix-based, and the shared key builder folds the page input in as a third
 * element, so the prefix is the first two elements of that key.
 */
const DIRECTORY_KEY_PREFIX = accountQueryKeys.directoryAll
const INBOX_KEY_PREFIX = accountQueryKeys.inboxAll

/**
 * The workspace label shown on a directory or inbox row. Only names of
 * workspaces the account can still see resolve; a revoked or unknown id keeps
 * a neutral placeholder instead of leaking a name.
 */
export function accountWorkspaceLabel(
  workspaces: readonly WorkspaceSummary[],
  workspaceId: string
): string {
  for (const workspace of workspaces) {
    if (workspace.id === workspaceId) return workspace.name
  }
  return 'Unavailable workspace'
}

/** A workspace-id to visible-label lookup built once for a list of rows. */
export type AccountWorkspaceLabelLookup = (workspaceId: string) => string

/**
 * Builds the row label lookup from the currently visible workspaces. The map
 * is intentionally caller-scoped and never cached across calls: authorization
 * can shrink the visible workspace list, and a stale lookup would keep
 * resolving a revoked name. Build a new lookup whenever `workspaces` changes.
 * The first entry wins for a duplicate id, matching `accountWorkspaceLabel`.
 */
export function createAccountWorkspaceLabelLookup(
  workspaces: readonly WorkspaceSummary[]
): AccountWorkspaceLabelLookup {
  const labels = new Map<string, string>()
  for (const workspace of workspaces) {
    const id = workspace.id
    if (!labels.has(id)) labels.set(id, workspace.name)
  }
  return (workspaceId) => labels.get(workspaceId) ?? 'Unavailable workspace'
}

/**
 * The search patch that opens one account inbox conversation: the conversation's
 * own workspace becomes active, and the existing channel deep link
 * (`?workspace=…&channel=…`) selects it once that switch lands and the
 * workspace's conversation lists load. Stale single-surface params are cleared
 * so exactly the linked conversation is selected.
 */
export function conversationOpenPatch(entry: AccountConversationInboxEntry) {
  return {
    directory: undefined,
    task: undefined,
    thread: undefined,
    message: undefined,
    channel: entry.id,
    workspace: entry.workspaceId,
  }
}

/**
 * One conversation row's unread facts, straight from the entry's own counts.
 * The API computes them against the caller's read frontiers; this only shapes
 * them for rendering and accessible names.
 */
export function inboxUnreadModel(entry: AccountConversationInboxEntry) {
  return {
    /** Unread top-level plus thread messages. */
    count: entry.topLevelUnreadCount + entry.threadUnreadCount,
    /** Unread top-level messages that mention the caller. */
    mentions: entry.unreadMentions,
    /** The API's own unread verdict (includes a manual mark). */
    unread: entry.unread,
  }
}

/** Badge text for a count; past two digits the badge reads "99+". */
export function unreadBadgeText(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/** The one-word kind of a conversation, for the row's kind chip. */
export function inboxKindLabel(entry: AccountConversationInboxEntry): string {
  if (entry.kind === 'direct_agent') return 'Direct'
  if (entry.kind === 'group') return 'Group'
  return 'Project'
}

/**
 * The row's accessible name: visible title first (WCAG 2.5.3), then the
 * lifecycle, unread facts and the workspace, so a screen reader hears what the
 * badges show.
 */
export function inboxEntryLabel(
  entry: AccountConversationInboxEntry,
  workspaceName: string
): string {
  const unreadCount = entry.topLevelUnreadCount + entry.threadUnreadCount
  const mentions = entry.unreadMentions
  const parts = [entry.title]
  if (entry.lifecycleState !== 'active') parts.push('archived')
  if (mentions > 0) parts.push(`${mentions} ${mentions === 1 ? 'mention' : 'mentions'}`)
  if (unreadCount > 0) parts.push(`${unreadCount} unread`)
  else if (entry.unread) parts.push('unread')
  parts.push(`in ${workspaceName}`)
  return parts.join(', ')
}

export type DirectoryAgentStatus = Readonly<{
  label: string
  tone: 'success' | 'warning' | 'neutral' | 'unknown'
  detail: string
}>

const DIRECTORY_STATUS_ARCHIVED: DirectoryAgentStatus = {
  label: 'Archived',
  tone: 'neutral',
  detail: 'Archived Agent.',
}
const DIRECTORY_STATUS_CONFIGURATION_ERROR: DirectoryAgentStatus = {
  label: 'Needs configuration',
  tone: 'warning',
  detail: 'Review configuration.',
}
const PROFILE_VERSION_DETAIL_SUFFIX =
  " Choose an approved, compatible version in the Agent's workspace."
function profileVersionStatus(state: string): DirectoryAgentStatus {
  return {
    label: 'Needs configuration',
    tone: 'warning',
    detail: `This profile version is ${state}.${PROFILE_VERSION_DETAIL_SUFFIX}`,
  }
}
const DIRECTORY_STATUS_BY_PROFILE_STATE: Readonly<
  Record<AccountDirectoryAgent['profile']['state'], DirectoryAgentStatus>
> = {
  available: {
    label: 'Configured',
    tone: 'success',
    detail: 'The selected profile version is configured.',
  },
  unavailable: {
    label: 'Needs configuration',
    tone: 'warning',
    detail: 'Couldn’t check your profile. Refresh to retry.',
  },
  deprecated: profileVersionStatus('deprecated'),
  missing: profileVersionStatus('missing'),
  revoked: profileVersionStatus('revoked'),
  incompatible: profileVersionStatus('incompatible'),
  unapproved: profileVersionStatus('unapproved'),
}

/**
 * Configuration status of one directory Agent — the same axis the workspace
 * roster's status chips report, derived from lifecycle and profile state only.
 * Runtime availability is never inferred.
 */
export function directoryAgentStatus(agent: AccountDirectoryAgent): DirectoryAgentStatus {
  if (agent.lifecycleState === 'archived') return DIRECTORY_STATUS_ARCHIVED
  if (agent.lifecycleState === 'configuration_error') return DIRECTORY_STATUS_CONFIGURATION_ERROR
  const status = DIRECTORY_STATUS_BY_PROFILE_STATE[agent.profile.state]
  return status ?? profileVersionStatus(agent.profile.state)
}

/** Non-leaking copy for a failed account-wide page request. */
export function directoryErrorCopy(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return 'Your session expired. Sign in again to continue.'
    if (error.status === 403) return 'You don’t have access to this directory.'
    if (error.status === 404) return 'This directory is no longer available.'
    if (error.status === 400) return 'The request was not valid. Retry from the directory.'
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine)
    return 'Offline. Retry when you’re back online.'
  return 'Couldn’t load this. Nothing changed.'
}

/** Equality for the walk's constant fields, ignoring the per-page cursor. */
function samePageInputFields(
  left: AccountDirectoryPageInput,
  right: AccountDirectoryPageInput
): boolean {
  return (
    left.q === right.q &&
    left.includeArchived === right.includeArchived &&
    left.limit === right.limit
  )
}

/** Value equality for the full page input; never serializes to JSON. */
function samePageInput(left: AccountDirectoryPageInput, right: AccountDirectoryPageInput): boolean {
  return left.after === right.after && samePageInputFields(left, right)
}

type PageOptions<Page> = {
  queryKey: readonly unknown[]
  queryFn: () => Promise<Page>
  refetchInterval?: () => number
}

export type AccountListPages<Row> = Readonly<{
  /** Rows of every settled page in page order, deduplicated by id. */
  rows: Accessor<readonly Row[]>
  /** True while the first page has not settled. */
  isLoading: Accessor<boolean>
  /** True while any page of the current walk is in flight (refresh, resume). */
  isFetching: Accessor<boolean>
  /** The first page error in page order, when any loaded page failed. */
  error: Accessor<unknown>
  /** True once the last loaded page ends without a continuation cursor. */
  exhausted: Accessor<boolean>
  /** True when another page may still be fetched by cursor. */
  canLoadMore: Accessor<boolean>
  /** True while a "load more" page is in flight. */
  isFetchingNextPage: Accessor<boolean>
  /** Appends the next cursor-bounded page. One page per cursor, ever. */
  loadMore: () => void
  /** Refreshes loaded pages and rebuilds successor cursors from predecessors. */
  refresh: () => void
}>

/**
 * Cursor-paged account-wide list over `createQueries`.
 *
 * Each "load more" appends ONE page input whose key carries the cursor, so
 * every loaded page is a normal cache entry under the `['account', …]` prefix:
 * invalidation refreshes the loaded walk and re-keys successor pages if an
 * earlier boundary changes, a workspace switch never touches them, and no
 * code path can fetch without bound — additional depth only comes from an
 * explicit load-more of the last settled page's cursor.
 *
 * `baseInput` is the walk's constant part — the authoritative search term and
 * the archive scope. Because it participates in every page's key, cached pages
 * are scoped to the search that produced them; changing it starts a NEW walk
 * from the first page, so rows from the previous term can never sit under the
 * new one, and load-more can never continue a cursor minted under another
 * term. The comparison is by the documented field values, not object identity
 * or JSON key order.
 */
function createAccountPages<
  Row extends Readonly<{ id: string }>,
  Page extends { nextCursor?: string },
>(
  keyPrefix: readonly [string, string],
  baseInput: Accessor<AccountDirectoryPageInput>,
  optionsFor: (input: AccountDirectoryPageInput) => PageOptions<Page>,
  rowsOf: (page: Page) => readonly Row[],
  queryClient: QueryClient
): AccountListPages<Row> {
  // The base input, changing only when its content does (a search term retyped to the same
  // value is no new walk). Compared by known field values, not JSON serialization.
  const base = createMemo(baseInput, { equals: samePageInput })
  const [pageInputs, setPageInputs] = createSignal<readonly AccountDirectoryPageInput[]>([base()])
  // An account change (or any cache clear) removes the account-scoped page
  // entries while this surface still observes them. A removed query keeps
  // feeding its observer the pre-clear rows, and a refresh — which
  // invalidates what the CACHE holds — would find nothing to refetch, so the
  // surface would keep showing the previous identity's data until a remount.
  // A removal of one of this surface's pages therefore re-observes from the
  // first page: the fresh query has no data, refetches immediately, and rides
  // the client's CURRENT credential (see the desktop session seam). Loaded
  // pages are dropped with it — their rows described the previous identity.
  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'removed') return
    if (event.query.queryKey[0] === keyPrefix[0] && event.query.queryKey[1] === keyPrefix[1]) {
      setPageInputs([base()])
    }
  })
  onCleanup(unsubscribeCache)
  // `defer` alone skips the mount run — Solid passes `previous === undefined`
  // on the FIRST change too, so guarding on it would swallow the very first
  // restart (the search term's initial typing) instead of only the mount.
  createEffect(
    base,
    (input) => {
      setPageInputs([input])
    },
    { defer: true }
  )
  const queries = useQueries<Page>(
    () => ({
      queries: pageInputs().map((input) => optionsFor(input)),
    }),
    () => queryClient
  )
  // A keyset cursor belongs to the last row of its predecessor. Prefix
  // invalidation refetches all currently loaded keys independently, but if an
  // insertion or rename changes an earlier page boundary, the old successor
  // cursor can skip rows that moved across that boundary. Re-key each loaded
  // successor as its predecessor settles. Keep the existing page count while
  // a replacement page is loading, then continue the walk from its refreshed
  // cursor. If a refreshed predecessor has no next cursor, the walk is truly
  // exhausted and its now-unreachable suffix is removed.
  //
  // Only changed successor objects are allocated: an unchanged refresh reads
  // the settled boundaries and returns nothing, so the page-input walk keeps
  // its existing object graph instead of copying every input.
  createEffect(
    (): AccountDirectoryPageInput[] | undefined => {
      const inputs = pageInputs()
      if (inputs.length < 2) return undefined
      const currentBase = base()
      if (inputs[0] !== currentBase && !samePageInput(inputs[0]!, currentBase)) return undefined
      const baseQ = currentBase.q
      const baseIncludeArchived = currentBase.includeArchived
      const baseLimit = currentBase.limit

      for (let pageIndex = 0; pageIndex < inputs.length - 1; pageIndex += 1) {
        const predecessor = queries[pageIndex]
        // A pending, refetching, or failed page has no authoritative refreshed
        // boundary yet. Refetching queries can still expose cached success data,
        // including an old exhausted cursor, so retain loaded depth until the
        // fresh response settles and rebuild from that result.
        if (!predecessor || predecessor.isFetching || !predecessor.isSuccess || !predecessor.data) {
          return undefined
        }

        const cursor = predecessor.data.nextCursor
        if (!cursor) return inputs.slice(0, pageIndex + 1)

        const current = inputs[pageIndex + 1]!
        if (
          current.after === cursor &&
          current.q === baseQ &&
          current.includeArchived === baseIncludeArchived &&
          current.limit === baseLimit
        )
          continue

        // This page is now keyed to the refreshed boundary. Keep the later
        // inputs mounted at their current depth; each will be rebuilt after its
        // newly keyed predecessor returns.
        return [
          ...inputs.slice(0, pageIndex + 1),
          { ...currentBase, after: cursor },
          ...inputs.slice(pageIndex + 2),
        ]
      }
      return undefined
    },
    (nextInputs) => {
      if (nextInputs) setPageInputs(nextInputs)
    }
  )
  // Rows are projected incrementally across the loaded pages: unchanged
  // refreshes keep the previous array and its id set, while appending a page
  // only visits that page's rows instead of re-deduplicating the whole walk.
  let rowsSnapshot:
    | {
        entries: readonly (readonly Row[] | null)[]
        rows: readonly Row[]
        seen: Set<string>
      }
    | undefined
  const rows = createMemo<readonly Row[]>(() => {
    const entries: (readonly Row[] | null)[] = []
    for (const query of queries) {
      entries.push(query && query.isSuccess && query.data ? rowsOf(query.data) : null)
    }
    const previous = rowsSnapshot
    if (previous) {
      const commonLength = Math.min(previous.entries.length, entries.length)
      let firstDifference = 0
      while (
        firstDifference < commonLength &&
        previous.entries[firstDifference] === entries[firstDifference]
      ) {
        firstDifference += 1
      }
      if (firstDifference === previous.entries.length && firstDifference === entries.length) {
        return previous.rows
      }
      // A page appended (or filled in after pending) only adds rows after an
      // unchanged prefix. Reuse the previous rows and id set when every
      // dropped/replaced previous slot was pending and therefore held no rows.
      let prefixOnlyAdds = true
      for (let index = firstDifference; index < previous.entries.length; index += 1) {
        if (previous.entries[index] !== null) {
          prefixOnlyAdds = false
          break
        }
      }
      if (prefixOnlyAdds) {
        const seen = previous.seen
        let additions: Row[] | undefined
        for (let index = firstDifference; index < entries.length; index += 1) {
          const pageRows = entries[index]
          if (!pageRows) continue
          for (const row of pageRows) {
            if (seen.has(row.id)) continue
            seen.add(row.id)
            if (!additions) additions = []
            additions.push(row)
          }
        }
        const nextRows = additions ? [...previous.rows, ...additions] : previous.rows
        rowsSnapshot = { entries, rows: nextRows, seen }
        return nextRows
      }
    }
    const seen = new Set<string>()
    const collected: Row[] = []
    for (const pageRows of entries) {
      if (!pageRows) continue
      for (const row of pageRows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        collected.push(row)
      }
    }
    rowsSnapshot = { entries, rows: collected, seen }
    return collected
  })
  const lastQuery = createMemo(() => queries[queries.length - 1])
  const error = createMemo<unknown>(
    () => queries.find((query) => query.isError)?.error ?? undefined
  )
  const exhausted = createMemo(() => {
    const last = lastQuery()
    return Boolean(last?.isSuccess && last.data && last.data.nextCursor === undefined)
  })
  const isFetchingNextPage = createMemo(
    () => queries.length > 1 && Boolean(lastQuery()?.isFetching)
  )
  return {
    rows,
    isLoading: createMemo(() => Boolean(queries[0]?.isPending)),
    isFetching: createMemo(() => queries.some((query) => Boolean(query.isFetching))),
    error,
    exhausted,
    canLoadMore: createMemo(() => {
      if (error() !== undefined) return false
      const last = lastQuery()
      return Boolean(last?.isSuccess && last.data?.nextCursor)
    }),
    isFetchingNextPage,
    loadMore: () => {
      const last = lastQuery()
      if (error() !== undefined || !last?.isSuccess || !last.data?.nextCursor) return
      const cursor = last.data.nextCursor
      // One page per cursor: a doubled click cannot append the same page twice,
      // and the continuation always rides the CURRENT walk's constant part.
      setPageInputs((inputs) =>
        inputs.some((input) => input.after === cursor)
          ? inputs
          : [...inputs, { ...base(), after: cursor }]
      )
    },
    refresh: () => {
      void queryClient.invalidateQueries({ queryKey: [...keyPrefix] })
    },
  }
}

/** Construction options shared by both account-wide list factories. */
export type AccountListPagesOptions = Readonly<{
  /**
   * The walk's constant part (authoritative search term, archive scope).
   * Changing it by value restarts the walk from the first page. Defaults to an
   * unfiltered walk.
   */
  baseInput?: Accessor<AccountDirectoryPageInput>
  /** QueryClient to observe; defaults to the mounted context's client. */
  queryClient?: QueryClient
}>

/** The account-wide Agents directory, cursor-paged. */
export function createAccountDirectoryPages(
  client: AccountDirectoryApiClient,
  options: AccountListPagesOptions = {}
): AccountListPages<AccountDirectoryAgent> {
  const baseInput = options.baseInput ?? (() => ({}))
  return createAccountPages(
    DIRECTORY_KEY_PREFIX,
    baseInput,
    (input) =>
      accountQueryOptions.directory(client, { limit: ACCOUNT_DIRECTORY_PAGE_SIZE, ...input }),
    (page) => page.agents,
    options.queryClient ?? useQueryClient()
  )
}

/** The account-wide conversation inbox, cursor-paged, polled while open. */
export function createAccountInboxPages(
  client: AccountDirectoryApiClient,
  options: AccountListPagesOptions = {}
): AccountListPages<AccountConversationInboxEntry> {
  const baseInput = options.baseInput ?? (() => ({}))
  return createAccountPages(
    INBOX_KEY_PREFIX,
    baseInput,
    (input) => ({
      ...accountQueryOptions.inbox(client, { limit: ACCOUNT_DIRECTORY_PAGE_SIZE, ...input }),
      refetchInterval: attendedRefetchInterval(ACCOUNT_INBOX_REFETCH_INTERVAL_MS),
    }),
    (page) => page.conversations,
    options.queryClient ?? useQueryClient()
  )
}

/**
 * Erases every account-scoped cache entry (summary, directory pages, inbox
 * pages). The cached rows are authorization-shaped: they only describe what
 * the previous evaluation of the caller's own memberships allowed, so an
 * identity change must drop them instead of risking a leak across accounts.
 */
export function clearAccountScopedCache(queryClient: QueryClient): void {
  void queryClient.cancelQueries({ queryKey: accountQueryKeys.all })
  queryClient.removeQueries({ queryKey: accountQueryKeys.all })
}

/**
 * Where the current principal is remembered: on the QueryClient the entries
 * live on, not in the guard's closure. The guard mounts and unmounts with the
 * navigation, but the app-level QueryClient outlives it. Keeping the marker on
 * that client lets a remounted guard compare the new principal with the owner
 * of the resident account and workspace queries. The key stays outside every
 * cleared prefix so reconciliation remains correct after each transition.
 *
 * The marker is also immune to entry garbage collection for the client's
 * whole lifetime (`gcTime: Infinity` defaults installed below). Without that,
 * the default five-minute entry GC collects the marker — it is never
 * observed, only read and written — while actively observed account rows
 * (the inbox polls while open) stay alive indefinitely. Active queries would
 * then outlive the owner marker, and the next remount would read a missing
 * marker as a fresh baseline and adopt the new account over the previous
 * account's rows without clearing. `setQueryDefaults` persists on the client
 * itself (it survives `clear()` and every remount), so this is ownership for
 * exactly the QueryClient's lifetime: a fresh client starts unowned.
 */
const PRINCIPAL_IDENTITY_OWNER_KEY = ['principal-identity', 'owner', 2] as const
/** Clients whose immortally-owned marker defaults are already installed. */
const identityOwnerDefaultsInstalled = new WeakSet<QueryClient>()

type PrincipalIdentityOwner =
  | Readonly<{ kind: 'anonymous' }>
  | Readonly<{ kind: 'unknown' }>
  | Readonly<{ kind: 'principal'; principalId: string }>

function principalIdentityOwner(principalId: string | null | undefined): PrincipalIdentityOwner {
  if (principalId === undefined) return { kind: 'unknown' }
  if (principalId === null) return { kind: 'anonymous' }
  return { kind: 'principal', principalId }
}

function samePrincipalIdentity(left: PrincipalIdentityOwner, right: PrincipalIdentityOwner) {
  return (
    left.kind === right.kind &&
    (left.kind !== 'principal' ||
      (right.kind === 'principal' && left.principalId === right.principalId))
  )
}

/**
 * Records the principal as the cache owner and clears principal-shaped data
 * when that owner changes. An absent marker means a fresh QueryClient, so its
 * first observation is the baseline. `undefined` marks an unresolved identity;
 * explicit `null` marks a known anonymous state, and transitions between them
 * clear data too.
 */
function reconcilePrincipalCacheOwner(
  queryClient: QueryClient,
  identity: PrincipalIdentityOwner,
  onIdentityChanged?: () => void
): void {
  const owner = queryClient.getQueryData<PrincipalIdentityOwner>(PRINCIPAL_IDENTITY_OWNER_KEY)
  if (owner !== undefined && samePrincipalIdentity(owner, identity)) return
  queryClient.setQueryData(PRINCIPAL_IDENTITY_OWNER_KEY, identity)
  if (owner !== undefined) {
    clearPrincipalScopedQueryData(queryClient)
    onIdentityChanged?.()
  }
}

/**
 * Watches the current principal and clears account- and workspace-shaped
 * query data when the identity changes. The first observed value is a baseline
 * for a fresh client; every later transition clears, including transitions to
 * or from an unresolved identity.
 *
 * The baseline is the CLIENT's memory, not the guard's: it is recorded on the
 * QueryClient and reconciled SYNCHRONOUSLY at mount, so it survives the
 * navigation's own unmount/remount (sign-out drops the navigation; the
 * app-level provider keeps the client) and runs before the remounted subtree's
 * observers can read the previous account's entries. The first observation
 * takes effect before the first effect flush for the same reason.
 *
 * Workspace switches alone do not clear the account-wide keys. A principal
 * change clears both those account lists and the workspace query root because
 * workspace-only keys can still hold principal-filtered rows.
 */
export function watchAccountIdentity(
  queryClient: QueryClient,
  principalId: Accessor<string | null | undefined>,
  onIdentityChanged?: () => void
): void {
  // QueryClient-lifetime ownership: the marker must outlive every entry-GC
  // sweep for as long as the client itself lives. Installed (idempotently)
  // on every mount so clients built before this guard ever ran are covered.
  if (!identityOwnerDefaultsInstalled.has(queryClient)) {
    queryClient.setQueryDefaults(PRINCIPAL_IDENTITY_OWNER_KEY, { gcTime: Infinity })
    identityOwnerDefaultsInstalled.add(queryClient)
  }
  // The mount's own reading, reconciled at once; the effect below follows every later change.
  let previous = principalIdentityOwner(untrack(principalId))
  reconcilePrincipalCacheOwner(queryClient, previous)
  createEffect(
    () => principalIdentityOwner(principalId()),
    (identity) => {
      if (samePrincipalIdentity(identity, previous)) return
      previous = identity
      reconcilePrincipalCacheOwner(queryClient, identity, onIdentityChanged)
    }
  )
}

/**
 * An empty supplemental list is only "no results" once every page was read.
 * While more pages exist the rows loaded so far may simply all be filtered out
 * (search miss, or this workspace's own rows), so say so and keep paging.
 */
export function emptyAccountListCopy(input: {
  search: string
  canLoadMore: boolean
  noun: string
  exhaustedSearch: string
  exhaustedEmpty: string
}): string {
  if (input.canLoadMore) {
    return input.search
      ? `No ${input.noun} matches in the results loaded so far. Load more to keep looking.`
      : `No ${input.noun}s from other workspaces in the results loaded so far. Load more to keep looking.`
  }
  return input.search ? input.exhaustedSearch : input.exhaustedEmpty
}
