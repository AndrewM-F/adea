/*
 * Source control app state: the provider accounts, the runtime catalog (projects,
 * repositories, worktrees, sessions), each repository's open pull requests
 * and default-branch CI, and the selection/route. Sync polls on an interval
 * and on window focus; webhooks are a later improvement. Every pull request
 * read through here is linked to its Adea session before the UI sees it.
 */
import type {
  GitHubAccount,
  GitHubPullRequestSummary,
  GitHubRepository,
} from '@adea-ai/types/dev-runtime'
import { createMemo, onCleanup } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import { devProjectDisplayName, type DevProjectNames } from '../platform'
import { createPoll } from '../polling'

import { errorText, OPEN_PAGES, readRequestPages, refused, type ScmClient } from './client'
import { classifyPullRequest, emptyInboxFilter, needsViewer, type InboxView } from './model/inbox'
import type { AppPreferences, AppStorage, PrTab, Selection } from './model/persistence'
import { keepEqual } from './model/keep-equal'
import { indexSessions, linkPullRequest } from './model/sessions'
import { filterOpenMembership } from './model/open-membership'
import { buildTree, type RemoteRepoFact, type RepoStats, type TreeProject } from './model/tree'
import { discoverLocalClones, discoveryRoots, type LocalClone } from './model/local-clones'
import { managedCloneBodyFor } from '../sidebar/github-import-model'
import { isRootAlreadyBound } from '../sidebar/project-picker-model'
import {
  providerOf,
  termsFor,
  type LinkedSession,
  type PullRequestView,
  type ScmProvider,
} from './model/types'

const SYNC_INTERVAL_MS = 60_000
// Each repository costs two provider reads (its open pull requests and its
// metadata); six in flight fills a ten-project sidebar in two rounds.
const CONCURRENCY = 6
// The account's repository listing changes rarely and costs a few provider
// pages: it is re-read at most this often, and on a manual sync.
const REMOTES_TTL_MS = 10 * 60_000
// Checkouts on disk change about as rarely: the folders are re-listed at most this often, and
// on a manual sync.
const LOCAL_CLONES_TTL_MS = 5 * 60_000
const FOCUS_RESYNC_MS = 30_000

type RemoteListing = Readonly<{
  items: readonly RemoteRepoFact[]
  loadedAt: number
}>

/**
 * What the last sync read, kept for the life of the app window per runtime
 * scope. Opening Source control again paints the accounts, projects and pull
 * requests from here at once and re-syncs behind them, instead of starting
 * from an empty sidebar and waiting on every provider read again. Nothing is
 * written to disk: a fresh launch always reads the providers.
 */
type Snapshot = Readonly<{
  accounts: ReadonlyMap<ScmProvider, AccountState>
  projects: Awaited<ReturnType<ScmClient['projects']>>
  repos: Awaited<ReturnType<ScmClient['repos']>>
  sessionIndex: ReadonlyMap<string, LinkedSession>
  pulls: ReadonlyMap<string, RepoPulls>
  repoMeta: ReadonlyMap<string, GitHubRepository>
  remotes: ReadonlyMap<ScmProvider, RemoteListing>
  localClones: LocalCloneListing | undefined
  syncedAt: number | undefined
}>

type LocalCloneListing = Readonly<{ items: readonly LocalClone[]; loadedAt: number }>
const snapshots = new Map<string, Snapshot>()

/** Drop every remembered sync (sign-out, tests). */
export function clearSourceControlSnapshots(): void {
  snapshots.clear()
}

const repoProviderPairs = (repoList: Snapshot['repos']) =>
  repoList.flatMap((repo) =>
    repo.remote?.provider === 'github' || repo.remote?.provider === 'gitlab'
      ? [[repo.id, repo.remote.provider] as const]
      : []
  )

export type AccountState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'connected'; account: GitHubAccount }>
  | Readonly<{ status: 'disconnected'; reason: string; code: string }>

export type RepoPulls = Readonly<{
  items: readonly GitHubPullRequestSummary[]
  more: boolean
  error?: string
  loadedAt?: number
}>

export type Route =
  | Readonly<{ view: 'inbox' }>
  | Readonly<{ view: 'pr'; pullRequestId: string; repoId: string; tab: PrTab }>

/** One pull request's newest state folded into a repository's open list. Another checkout of
 *  its repository lists it too, under its own `repoId`; only its own list gains a new row. */
function foldInto(
  repoId: string,
  items: readonly GitHubPullRequestSummary[],
  summary: GitHubPullRequestSummary
): readonly GitHubPullRequestSummary[] {
  if (!items.some((item) => item.id === summary.id))
    return summary.state === 'open' && summary.repoId === repoId ? [summary, ...items] : items
  return summary.state === 'open'
    ? items.map((item) => (item.id === summary.id ? { ...summary, repoId, body: undefined } : item))
    : items.filter((item) => item.id !== summary.id)
}

export function createSourceControlState(options: {
  client: ScmClient
  storage: AppStorage
  now: () => number
  /**
   * Names the runtime scope whose last sync this state may start from and
   * remembers its own under. Absent, every state starts empty.
   */
  cacheKey?: string
  /** Cloud project names keyed by project id; absent names show the short id. */
  projectNames?: () => DevProjectNames | undefined
}) {
  const { client, storage } = options
  const cached = options.cacheKey === undefined ? undefined : snapshots.get(options.cacheKey)
  // The client is new with this state: it needs the remembered routing too.
  if (cached) client.setRepoProviders(repoProviderPairs(cached.repos))
  const [accounts, setAccounts] = createCurrentSignal<ReadonlyMap<ScmProvider, AccountState>>(
    cached?.accounts ?? new Map()
  )
  // A check flips an account to an explicit `loading` state first so the UI
  // never reads a stale verdict as current. Rendering that flip literally
  // would tear the affected row down — the Git providers dialog's sign-in
  // help would vanish and return around every re-check, which reads as the
  // menu flickering. This memo accumulates the last settled state per
  // provider: a check overlays its loading state on this, and the check
  // always settles, so the overlay is brief by construction.
  const settledAccounts = createMemo<ReadonlyMap<ScmProvider, AccountState>>((previous) => {
    const next = new Map(previous)
    for (const [provider, state] of accounts())
      if (state.status !== 'loading') next.set(provider, state)
    return next
  })
  const [projects, setProjects] = createCurrentSignal<Awaited<ReturnType<ScmClient['projects']>>>(
    cached?.projects ?? []
  )
  const [repos, setRepos] = createCurrentSignal<Awaited<ReturnType<ScmClient['repos']>>>(
    cached?.repos ?? []
  )
  const [sessionIndex, setSessionIndex] = createCurrentSignal<ReadonlyMap<string, LinkedSession>>(
    cached?.sessionIndex ?? new Map()
  )
  const [pulls, setPulls] = createCurrentSignal<ReadonlyMap<string, RepoPulls>>(
    cached?.pulls ?? new Map()
  )
  const [repoMeta, setRepoMeta] = createCurrentSignal<ReadonlyMap<string, GitHubRepository>>(
    cached?.repoMeta ?? new Map()
  )
  const [remotes, setRemotes] = createCurrentSignal<ReadonlyMap<ScmProvider, RemoteListing>>(
    cached?.remotes ?? new Map()
  )
  const [localClones, setLocalClones] = createCurrentSignal<LocalCloneListing | undefined>(
    cached?.localClones
  )
  const [catalogError, setCatalogError] = createCurrentSignal<string>()
  const [catalogLoaded, setCatalogLoaded] = createCurrentSignal(cached !== undefined)
  const [syncing, setSyncing] = createCurrentSignal(false)
  const [syncedAt, setSyncedAt] = createCurrentSignal<number | undefined>(cached?.syncedAt)
  const [preferences, setPreferencesSignal] = createCurrentSignal<AppPreferences>(
    storage.loadPreferences()
  )
  const [route, setRoute] = createCurrentSignal<Route>({ view: 'inbox' })
  const [inboxViews, setInboxViews] = createCurrentSignal<ReadonlyMap<string, InboxView>>(new Map())
  const [tick, setTick] = createCurrentSignal(options.now())

  /** Where the person left a repository's list: its scope and filter, each repository its own. */
  const inboxView = (repoId: string): InboxView =>
    inboxViews().get(repoId) ?? { scope: 'inbox', filter: emptyInboxFilter, historyPages: 1 }
  const setInboxView = (repoId: string, change: Partial<InboxView>) =>
    setInboxViews((current) => new Map(current).set(repoId, { ...inboxView(repoId), ...change }))

  const setPreferences = (update: (current: AppPreferences) => AppPreferences) => {
    const next = update(preferences())
    setPreferencesSignal(next)
    storage.savePreferences(next)
  }

  /** A provider's account; GitHub unless asked. */
  const account = (provider: ScmProvider = 'github'): AccountState =>
    accounts().get(provider) ?? { status: 'loading' }

  /** A provider's last settled account, or undefined before the first check
   *  settles. Loading reads as the previous verdict so rows render through a
   *  re-check in place instead of collapsing and rebuilding. */
  const settledAccount = (provider: ScmProvider = 'github'): AccountState | undefined =>
    settledAccounts().get(provider)

  /** The signed-in login on a provider. */
  const viewer = (provider: ScmProvider = 'github') => {
    const state = account(provider)
    return state.status === 'connected' ? state.account.login : undefined
  }

  /** The provider of each repository with a supported remote. */
  const repoProvider = (repoId: string): ScmProvider | undefined => {
    const remote = repos().find((repo) => repo.id === repoId)?.remote
    return remote?.provider === 'github' || remote?.provider === 'gitlab'
      ? remote.provider
      : undefined
  }

  /** Providers the catalog's repositories use; GitHub when there are none. */
  const providers = createMemo((): readonly ScmProvider[] => {
    const used = new Set<ScmProvider>()
    for (const repo of repos())
      if (repo.remote?.provider === 'github' || repo.remote?.provider === 'gitlab')
        used.add(repo.remote.provider)
    return used.size === 0 ? ['github'] : (['github', 'gitlab'] as const).filter((p) => used.has(p))
  })

  /** How lists that span every project name a change: the one provider's
   *  word when only one is in use, both otherwise. */
  const terms = createMemo(() => {
    const used = providers()
    return termsFor(used.length === 1 ? used[0] : 'mixed')
  })

  /** Disconnected only when no provider in use is connected; the first such
   *  provider's state explains why. */
  const disconnected = createMemo(() => {
    const states = providers().map((provider) => ({ provider, state: account(provider) }))
    if (states.some((entry) => entry.state.status !== 'disconnected')) return undefined
    const first = states[0]!
    return first.state.status === 'disconnected'
      ? { provider: first.provider, ...first.state }
      : undefined
  })

  /** The viewer for a pull request, on its own provider. */
  const viewerFor = (pullRequestId: string) => viewer(providerOf(pullRequestId))

  /** Checkout roots the registry already holds without a remote (registered before their
   *  remote could be read, e.g. a checkout whose remotes are not named `origin`). */
  const remotelessRoots = createMemo(
    () =>
      new Set(
        repos().flatMap((repo) =>
          !repo.remote && repo.layout !== 'bare_managed' && typeof repo.canonicalRoot === 'string'
            ? [repo.canonicalRoot.toLowerCase()]
            : []
        )
      )
  )
  /** Checkouts on this device no registered repository already holds: a registered one is
   *  never offered as a new project (adding it again is refused as already bound). */
  const unclaimedClones = createMemo(() =>
    (localClones()?.items ?? []).filter((clone) => !remotelessRoots().has(clone.path.toLowerCase()))
  )

  /** The tree's inputs with open-membership (EpicGames) repositories left out
   *  unless the viewer chose to show them. */
  const openMembership = createMemo(() =>
    filterOpenMembership(
      projects().map((project) => ({
        id: project.id,
        name: devProjectDisplayName(project.id, options.projectNames?.()),
        repoIds: project.repoIds,
        archived: project.lifecycle === 'archived',
      })),
      repos().flatMap((repo) =>
        repo.remote
          ? [
              {
                id: repo.id,
                provider: repo.remote.provider,
                host: repo.remote.host,
                ownerPath: repo.remote.ownerPath,
                displayUrl: repo.remote.displayUrl,
                ...(repo.layout === 'bare_managed' ? {} : { canonicalRoot: repo.canonicalRoot }),
                ...(repo.lifecycle === 'unavailable' ? { unavailable: true } : {}),
              },
            ]
          : []
      ),
      [...remotes().values()].flatMap((listing) => listing.items),
      preferences().showOpenMembership,
      unclaimedClones()
    )
  )
  const hiddenOrganizations = createMemo(() => openMembership().hiddenOrganizations, {
    equals: (left, right) =>
      left.length === right.length && left.every((name, at) => name === right[at]),
  })
  const openMembershipShown = createMemo(() => openMembership().shown)
  const setShowOpenMembership = (show: boolean) =>
    setPreferences((current) => ({ ...current, showOpenMembership: show }))

  // Kept structurally: a sync re-reads every repository one at a time, and
  // each read used to hand the keyed sidebar all-new rows to rebuild.
  const tree = createMemo<ReturnType<typeof buildTree>>((previous) => {
    const stats = new Map<string, RepoStats>()
    for (const [repoId, entry] of pulls())
      stats.set(repoId, {
        openCount: entry.error ? undefined : entry.items.length,
        openCountMore: entry.more,
        ...(repoMeta().get(repoId)?.defaultBranchHead
          ? { ci: repoMeta().get(repoId)!.defaultBranchHead!.checks }
          : {}),
      })
    for (const [repoId, meta] of repoMeta())
      if (!stats.has(repoId) && meta.defaultBranchHead)
        stats.set(repoId, { ci: meta.defaultBranchHead.checks })
    const input = openMembership()
    const built = buildTree(
      input.projects,
      input.repos,
      stats,
      {
        ...(viewer('github') ? { github: viewer('github')! } : {}),
        ...(viewer('gitlab') ? { gitlab: viewer('gitlab')! } : {}),
      },
      input.remotes,
      input.clones
    )
    return keepEqual(previous, built)
  })

  const activeProjects = createMemo(() => tree().owners.flatMap((owner) => owner.projects))

  /**
   * Repositories collapsed below the sidebar's show-more line. Hiding is a
   * display preference, never an unlink: hidden repositories stay adopted
   * and registered (their rows remain reachable from the collapsed group),
   * and every newly adopted repository is visible by default — auto-adopt
   * lands above the line because membership is an explicit set.
   */
  const hiddenRepoIds = createMemo(() => new Set(preferences().hiddenRepoIds))
  // Every repository starts above its group's line, cloned or not: the viewer moves the ones they
  // don't want below it.
  // An archived repository the provider lists starts below its group's line (Andrew, Dec 11): it
  // moves above only when the viewer moves it (`shownRepoIds`).
  const archivedRemoteIds = createMemo(
    () =>
      new Set(
        tree().owners.flatMap((owner) =>
          owner.projects.filter((row) => row.remote && row.archived).map((row) => row.repoId)
        )
      )
  )
  const shownRepoIds = createMemo(() => new Set(preferences().shownRepoIds))
  const isRepoHidden = (repoId: string): boolean =>
    hiddenRepoIds().has(repoId) || (archivedRemoteIds().has(repoId) && !shownRepoIds().has(repoId))

  const setRepoHidden = (repoId: string, hidden: boolean) =>
    setPreferences((current) => ({
      ...current,
      hiddenRepoIds: hidden
        ? [...new Set([...current.hiddenRepoIds, repoId])]
        : current.hiddenRepoIds.filter((entry) => entry !== repoId),
      shownRepoIds: hidden
        ? current.shownRepoIds.filter((entry) => entry !== repoId)
        : [...new Set([...current.shownRepoIds, repoId])],
    }))

  /** Active Adea projects above the show-more lines: what the shortcuts count. */
  const visibleProjects = createMemo(() =>
    activeProjects().filter((row) => !row.remote && !hiddenRepoIds().has(row.repoId))
  )

  const projectFor = (repoId: string): TreeProject | undefined =>
    activeProjects().find((row) => row.repoId === repoId) ??
    tree().archived.find((row) => row.repoId === repoId)

  // One linked view per pull request object and session index: the inbox
  // lists are keyed by object, so re-linking on every read remounted each row.
  const linked = new WeakMap<
    GitHubPullRequestSummary,
    { sessions: ReadonlyMap<string, LinkedSession>; view: PullRequestView }
  >()
  const link = (pr: GitHubPullRequestSummary): PullRequestView => {
    const sessions = sessionIndex()
    const known = linked.get(pr)
    if (known?.sessions === sessions) return known.view
    const view = linkPullRequest(pr, sessions)
    linked.set(pr, { sessions, view })
    return view
  }

  /** Linked views of a repository's open pull requests. */
  const openPulls = (repoId: string): readonly PullRequestView[] =>
    (pulls().get(repoId)?.items ?? []).map(link)

  /** Every open pull request across visible projects, for the shortcuts.
   *  Hidden repositories are a display preference and are excluded from the
   *  counts; they keep their rows in the collapsed group. A repository
   *  checked out twice lists each pull request once, under the checkout
   *  whose session works on it when there is one. */
  const everyOpen = createMemo(() => {
    const byId = new Map<string, { pr: PullRequestView; project: TreeProject }>()
    for (const project of visibleProjects())
      for (const pr of openPulls(project.repoId)) {
        const id = pr.id.toLowerCase()
        const listed = byId.get(id)
        if (!listed || (pr.session && !listed.pr.session)) byId.set(id, { pr, project })
      }
    return [...byId.values()]
  })

  const shortcutCounts = createMemo(() => {
    let needsYou = 0
    let ready = 0
    for (const { pr } of everyOpen()) {
      if (classifyPullRequest(pr, viewerFor(pr.id)).group === 'ready') ready += 1
      if (needsViewer(pr, viewerFor(pr.id))) needsYou += 1
    }
    return { needsYou, ready }
  })

  const selection = createMemo((): Selection | undefined => {
    const stored = preferences().selection
    if (stored?.kind === 'shortcut') return stored
    if (stored?.kind === 'project' && projectFor(stored.repoId)) return stored
    // A hidden repository is never the default: the first visible row wins.
    const first = visibleProjects()[0] ?? activeProjects().find((row) => !row.remote)
    return first ? { kind: 'project', repoId: first.repoId, projectId: first.projectId } : stored
  })

  const select = (next: Selection) => {
    setPreferences((current) => ({ ...current, selection: next }))
    setRoute({ view: 'inbox' })
  }

  /** Orders list reads against each other and against `absorb`: a read that started before a
   *  newer answer must not put back what that answer replaced. */
  let order = 0
  const landedLists = new Map<string, number>()
  /** How many pages of a repository's open list to read, once the person asked for older ones. */
  const openPages = new Map<string, number>()
  const absorbed = new Map<string, { at: number; summary: GitHubPullRequestSummary }>()

  /** Read one repository's open list and facts. `fresh` reads past the host's caches: a fresh
   *  repository read drops the cached list too, so the list is asked for after it. */
  async function loadRepo(repoId: string, fresh = false): Promise<void> {
    const started = ++order
    const facts = client.repository(repoId, fresh)
    if (fresh) await facts.catch(() => undefined)
    const [summaries, meta] = await Promise.allSettled([
      readRequestPages(client, repoId, 'open', openPages.get(repoId) ?? OPEN_PAGES),
      facts,
    ])
    if ((landedLists.get(repoId) ?? 0) > started) return
    landedLists.set(repoId, started)
    let listed = summaries.status === 'fulfilled' ? summaries.value.items : []
    for (const change of absorbed.values())
      if (change.at > started) listed = foldInto(repoId, listed, change.summary)
    setPulls((current) => {
      const next = new Map(current)
      if (summaries.status === 'fulfilled')
        next.set(repoId, {
          // An unchanged pull request keeps its object (and so its row).
          items: keepEqual(current.get(repoId)?.items, listed),
          more: summaries.value.more,
          loadedAt: options.now(),
        })
      else
        next.set(repoId, {
          items: current.get(repoId)?.items ?? [],
          more: current.get(repoId)?.more ?? false,
          error: errorText(summaries.reason),
        })
      return next
    })
    if (meta.status === 'fulfilled')
      setRepoMeta((current) => new Map(current).set(repoId, meta.value))
  }

  /** Reads further back in a repository's open list, and keeps doing so on every sync. */
  function loadOlder(repoId: string): Promise<void> {
    openPages.set(repoId, (openPages.get(repoId) ?? OPEN_PAGES) + OPEN_PAGES)
    return loadRepo(repoId)
  }

  async function loadCatalog(): Promise<void> {
    const [projectList, repoList, worktrees, sessions] = await Promise.all([
      client.projects(),
      client.repos(),
      client.worktrees().catch(() => []),
      client.sessions().catch(() => []),
    ])
    client.setRepoProviders(repoProviderPairs(repoList))
    setProjects(projectList)
    setRepos(repoList)
    setSessionIndex((current) =>
      keepEqual(
        current,
        indexSessions(
          worktrees.map((worktree) => ({
            id: worktree.id,
            ...(worktree.repoId ? { repoId: worktree.repoId } : {}),
            ...(worktree.headRef ? { headRef: worktree.headRef } : {}),
            ...(worktree.canonicalRoot ? { path: worktree.canonicalRoot } : {}),
            archived: worktree.archived,
          })),
          sessions.map((session) => ({
            id: session.id,
            projectId: session.projectId,
            worktreeId: session.worktreeId,
            ...(session.displayName ? { displayName: session.displayName } : {}),
            lifecycle: session.lifecycle,
            archived: session.archived,
          }))
        )
      )
    )
    setCatalogError(undefined)
    setCatalogLoaded(true)
  }

  /** Keep what is on screen for the next time this scope opens Source control. */
  function remember(): void {
    if (options.cacheKey === undefined || !catalogLoaded() || catalogError() !== undefined) return
    snapshots.set(options.cacheKey, {
      accounts: settledAccounts(),
      projects: projects(),
      repos: repos(),
      sessionIndex: sessionIndex(),
      pulls: pulls(),
      repoMeta: repoMeta(),
      remotes: remotes(),
      localClones: localClones(),
      syncedAt: syncedAt(),
    })
  }

  let inFlight: Promise<void> | undefined
  let inFlightFresh = false
  async function loadAccount(provider: ScmProvider, explicit = false): Promise<void> {
    // An explicit check flips to a checking state first: the providers
    // dialog's rows and chips read this, and "checking" must never render as
    // "not checked". A background sync keeps the settled verdict on screen
    // until the new one lands, so the status bar does not flash "Checking"
    // every minute.
    if (explicit || !accounts().has(provider))
      setAccounts((current) => new Map(current).set(provider, { status: 'loading' }))
    let next: AccountState
    try {
      next = { status: 'connected', account: await client.account(provider, explicit) }
    } catch (error) {
      // A background check that got no answer keeps the account: each repository says on its own
      // why its list may be old. Only a refusal, or a check the person asked for, disconnects it.
      if (!explicit && !refused(error) && accounts().get(provider)?.status === 'connected') return
      const code = (error as { code?: string }).code ?? 'unavailable'
      next = { status: 'disconnected', reason: errorText(error), code }
    }
    setAccounts((current) => new Map(current).set(provider, next))
  }

  /** Re-check one provider right now and report the resulting state, so the
   *  Check-again action can explain what happened instead of silently
   *  flickering. The check always settles, so the result is connected or
   *  disconnected — never the pre-check loading state. */
  async function checkProvider(
    provider: ScmProvider
  ): Promise<Extract<AccountState, { status: 'connected' | 'disconnected' }>> {
    await loadAccount(provider, true)
    const settled = account(provider)
    if (settled.status === 'loading') throw new Error('account check did not settle')
    return settled
  }

  /** Re-read each connected provider's repository listing when it is stale
   *  (or on a manual sync). A failed listing keeps the last one: the sidebar
   *  only loses rows when the provider says they are gone. */
  async function loadRemotes(force: boolean): Promise<void> {
    const due = (['github', 'gitlab'] as const).filter((provider) => {
      if (account(provider).status !== 'connected') return false
      const last = remotes().get(provider)?.loadedAt
      return force || last === undefined || options.now() - last > REMOTES_TTL_MS
    })
    await Promise.all(
      due.map(async (provider) => {
        try {
          const items = await client.accountRepositories(provider)
          const facts: RemoteRepoFact[] = []
          for (const item of items) {
            let host: string
            try {
              host = new URL(item.url).host.toLowerCase()
            } catch {
              continue
            }
            facts.push({
              provider,
              host,
              nameWithOwner: item.nameWithOwner,
              ...(item.archived === true ? { archived: true } : {}),
            })
          }
          setRemotes((current) =>
            new Map(current).set(provider, {
              items: keepEqual(current.get(provider)?.items, facts),
              loadedAt: options.now(),
            })
          )
        } catch {
          // Keep the last listing.
        }
      })
    )
  }

  /**
   * Find the checkouts already on this device (around every registered checkout and in the
   * usual code folders) when the last look is stale, or on a manual sync. Listing is read-only
   * and bounded; a failed look keeps the last one, and logs why.
   */
  async function loadLocalClones(force: boolean): Promise<void> {
    const last = localClones()?.loadedAt
    if (!force && last !== undefined && options.now() - last <= LOCAL_CLONES_TTL_MS) return
    const known = repos().flatMap((repo) =>
      repo.layout === 'bare_managed' ||
      repo.lifecycle === 'unavailable' ||
      typeof repo.canonicalRoot !== 'string'
        ? []
        : [repo.canonicalRoot]
    )
    try {
      const items = await discoverLocalClones(client.browse, discoveryRoots(known))
      setLocalClones((current) => ({
        items: keepEqual(current?.items, items),
        loadedAt: options.now(),
      }))
    } catch (error) {
      console.warn('[source-control] finding checkouts on this device failed', error)
    }
  }

  /** Registered checkouts already re-proven this session, so a refused refresh is not retried. */
  const reproven = new Set<string>()

  /**
   * Re-prove registered checkouts the registry holds without a remote while their folder has
   * remotes (the runtime now reads a remote not named `origin`), so they list under their
   * provider. Resolves whether any record changed.
   */
  async function reproveRemoteless(): Promise<boolean> {
    const withRemotes = new Set(
      (localClones()?.items ?? [])
        .filter((clone) => clone.remotes.length > 0)
        .map((clone) => clone.path.toLowerCase())
    )
    const stale = repos().filter(
      (repo) =>
        !repo.remote &&
        repo.kind === 'git' &&
        repo.layout !== 'bare_managed' &&
        repo.lifecycle !== 'unavailable' &&
        !reproven.has(repo.id) &&
        withRemotes.has(repo.canonicalRoot.toLowerCase())
    )
    let changed = false
    for (const repo of stale) {
      reproven.add(repo.id)
      try {
        const next = await client.refreshRepo(repo.id, repo.version)
        if (next.remote) changed = true
      } catch (error) {
        console.warn('[source-control] re-reading a checkout’s remote failed', error)
      }
    }
    return changed
  }

  /**
   * Add a repository already cloned on this device (a `local` row) as a new ADEA project from
   * its checkout, re-sync, and select its row. Resolves the new row, or undefined when the
   * import landed but the catalog does not list it yet.
   */
  async function adoptLocal(row: TreeProject): Promise<TreeProject | undefined> {
    const local = row.local
    if (!local || !row.remote) return row
    try {
      await client.importCheckout(local.path, crypto.randomUUID())
    } catch (error) {
      // A project already holds this folder: re-read that checkout's remote so it lists under
      // its provider, and open it, rather than adding it twice.
      if (
        !(error instanceof Error) ||
        !isRootAlreadyBound({ code: (error as { code?: string }).code, message: error.message })
      )
        throw error
      const holder = repos().find(
        (repo) => repo.canonicalRoot.toLowerCase() === local.path.toLowerCase()
      )
      if (holder && !holder.remote) {
        reproven.add(holder.id)
        await client.refreshRepo(holder.id, holder.version).catch(() => undefined)
      }
    }
    if (inFlight) await inFlight
    // The import adopts the repository in the background: read the catalog until it lists it.
    const path = row.remote.nameWithOwner.toLowerCase()
    const find = () =>
      activeProjects().find(
        (candidate) =>
          !candidate.remote &&
          candidate.provider === row.provider &&
          `${candidate.owner}/${candidate.name}`.toLowerCase() === path
      ) ??
      activeProjects().find(
        (candidate) =>
          !candidate.remote &&
          repos().some(
            (repo) =>
              repo.id === candidate.repoId &&
              repo.canonicalRoot.toLowerCase() === local.path.toLowerCase()
          )
      )
    let added: TreeProject | undefined
    for (let attempt = 0; attempt < 5 && !added; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      await sync()
      added = find()
    }
    if (added) select({ kind: 'project', repoId: added.repoId, projectId: added.projectId })
    return added
  }

  /** Re-read the accounts, catalog, and every active repository. A manual
   *  sync (`force`) also re-reads the account repository listings, reads past
   *  the host's caches, and runs after a background sync already under way. */
  function sync(force = false): Promise<void> {
    if (inFlight) return force && !inFlightFresh ? inFlight.then(() => sync(true)) : inFlight
    inFlightFresh = force
    inFlight = (async () => {
      setSyncing(true)
      try {
        const github = loadAccount('github')
        const gitlab = loadAccount('gitlab')
        try {
          await loadCatalog()
        } catch (error) {
          // One background read that failed keeps the page that is open: the next sync tries again.
          if (force || !catalogLoaded() || catalogError() !== undefined) {
            setCatalogError(errorText(error))
            setCatalogLoaded(true)
          }
          await Promise.all([github, gitlab])
          return
        }
        await Promise.all([github, gitlab])
        // The listing runs beside the repository reads, never ahead of them.
        const listings = Promise.all([loadRemotes(force), loadLocalClones(force)])
        // A provider that is not signed in explains itself on its projects.
        setPulls((current) => {
          const next = new Map(current)
          for (const row of activeProjects()) {
            if (row.remote) continue
            const state = account(row.provider)
            if (state.status !== 'disconnected') continue
            const kept = refused(state) ? undefined : current.get(row.repoId)
            next.set(row.repoId, {
              items: kept?.items ?? [],
              more: kept?.more ?? false,
              error: state.reason,
            })
          }
          return next
        })
        const queue = activeProjects()
          .filter((row) => !row.remote && account(row.provider).status === 'connected')
          .map((row) => row.repoId)
        // The open project first: its inbox is what the viewer is looking at.
        const current = selection()
        const first = current?.kind === 'project' ? current.repoId : undefined
        const unique = [...new Set(queue)].toSorted(
          (left, right) => Number(right === first) - Number(left === first)
        )
        const workers = Array.from({ length: Math.min(CONCURRENCY, unique.length) }, async () => {
          for (let next = unique.shift(); next !== undefined; next = unique.shift())
            await loadRepo(next, force)
        })
        await Promise.all([...workers, listings])
        // A checkout registered without a remote lists under its provider once re-read.
        if (await reproveRemoteless()) await loadCatalog().catch(() => undefined)
        setSyncedAt(options.now())
        remember()
      } finally {
        setSyncing(false)
        inFlight = undefined
      }
    })()
    return inFlight
  }

  /**
   * Clone an account repository that is not in ADEA yet into a new managed
   * project, re-sync, and select its row. Resolves the new project's row, or
   * undefined when the clone landed but the catalog does not list it yet.
   */
  async function cloneRemote(row: TreeProject): Promise<TreeProject | undefined> {
    const remote = row.remote
    if (!remote) return row
    const body = managedCloneBodyFor(remote, crypto.randomUUID(), row.provider)
    if (!body || body.remote.host !== row.host)
      throw new Error(
        `${remote.nameWithOwner} is on ${row.host}, which ADEA cannot clone from here.`
      )
    await client.cloneRepository(body)
    // A sync already running read the catalog before the clone: wait it out,
    // then read again.
    if (inFlight) await inFlight
    await sync()
    const path = remote.nameWithOwner.toLowerCase()
    const cloned = activeProjects().find(
      (candidate) =>
        !candidate.remote &&
        candidate.provider === row.provider &&
        `${candidate.owner}/${candidate.name}`.toLowerCase() === path
    )
    if (cloned)
      select({
        kind: 'project',
        repoId: cloned.repoId,
        projectId: cloned.projectId,
      })
    return cloned
  }

  /** Re-read one pull request after a mutation and fold it into its list. */
  function absorb(summary: GitHubPullRequestSummary): void {
    absorbed.set(summary.id, { at: ++order, summary })
    setPulls((current) => {
      const next = new Map(current)
      for (const [repoId, entry] of current) {
        const items = foldInto(repoId, entry.items, summary)
        if (items !== entry.items) next.set(repoId, { ...entry, items })
      }
      return next
    })
    remember()
  }

  /** Re-sync on focus unless the last sync is recent: every sync spawns two
   *  provider reads per repository, so switching windows must not repeat it. */
  const onFocus = () => {
    const last = syncedAt()
    if (last === undefined || options.now() - last > FOCUS_RESYNC_MS) void sync()
  }

  /**
   * Background sync and the relative-time clock. Both pause while the window
   * is hidden (focus already re-syncs, and nobody reads the clock), and catch
   * up once when it comes back.
   */
  function startPolling(): void {
    createPoll(sync, SYNC_INTERVAL_MS, { immediate: false })
    createPoll(() => setTick(options.now()), 15_000, { immediate: false })
    window.addEventListener('focus', onFocus)
    onCleanup(() => window.removeEventListener('focus', onFocus))
  }

  return {
    client,
    storage,
    account,
    settledAccount,
    viewer,
    viewerFor,
    repoProvider,
    providers,
    terms,
    disconnected,
    tree,
    hiddenOrganizations,
    openMembershipShown,
    setShowOpenMembership,
    activeProjects,
    visibleProjects,
    isRepoHidden,
    setRepoHidden,
    projectFor,
    openPulls,
    everyOpen,
    link,
    shortcutCounts,
    selection,
    select,
    route,
    setRoute,
    preferences,
    setPreferences,
    repoMeta,
    pulls,
    catalogError,
    catalogLoaded,
    syncing,
    syncedAt,
    tick,
    sync,
    checkProvider,
    loadRepo,
    loadOlder,
    inboxView,
    setInboxView,
    cloneRemote,
    adoptLocal,
    absorb,
    startPolling,
  }
}

export type SourceControlState = ReturnType<typeof createSourceControlState>
