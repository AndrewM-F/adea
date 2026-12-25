/*
 * The source control app view: take an agent's branch from push to merged
 * without leaving Adea. The workspace frame supplies the rail and top bar;
 * this view fills the frame with the contextual sidebar (accounts and
 * projects), the main area (inbox or pull request), the optional details
 * panel, and a status bar. Everything reaches GitHub through the Dev Runtime
 * channel; the UI never talks to a provider directly.
 */
import { foldSearchText } from '@adea-ai/ui/lib/text'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { workspaceStore, useWorkspaceState } from '@adea-ai/state'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { StatusBar, StatusBarItem, StatusBarSpacer } from '@adea-ai/ui/components/layout/status-bar'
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
import { Button } from '@adea-ai/ui/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  Kbd,
  KbdGroup,
  platformModifierKey,
  searchShortcutKeyshortcuts,
} from '@adea-ai/ui/components/ui/kbd'
import { Popover, PopoverAnchor, PopoverContent } from '@adea-ai/ui/components/ui/popover'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'
import { Toaster, toast } from '@adea-ai/ui/components/ui/toast'
import { createFocusKeeper, focusStart, focusWasDropped } from '../focus-return'
import { subscribeShortcuts, toastRegionHotkey } from '../shortcuts'
import { RefreshCw, Search } from '@lucide/solid'
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'

import type { DevProjectNames, DevRuntimeService } from '../platform'
import { createRuntimeAnswered, runtimeStoppedText } from '../runtime-answered'
import { createScmClient, errorText } from './client'
import type { AppActions } from './components/actions'
import { LoadingRows, StateMessage } from './components/bits'
import { NewPullRequestDialog, ProvidersDialog } from './components/dialogs'
import {
  pendingPullRequest,
  resolvePullRequestRequest,
  settlePullRequestRequest,
} from './open-request'
import { ProjectInbox, ShortcutInbox } from './components/inbox'
import { PullRequestDetail } from './components/pr-detail'
import { SourceControlSidebar } from './components/sidebar'
import { plural, prRef, relativeTime, shortSha } from './model/format'
import { searchNeedle, searchable } from './model/inbox'
import { mergeMethodLabel, preferredMethod } from './model/merge-dock'
import { createAppStorage, type KeyValueStorage } from './model/persistence'
import { tildePath } from './model/local-clones'
import type { TreeProject } from './model/tree'
import {
  hostNameOf,
  providerLabel,
  termsFor,
  termsOf,
  type ChangeTerms,
  type LinkedSession,
  type PullRequestView,
  type ScmProvider,
} from './model/types'
import { createSourceControlState, type SourceControlState } from './state'
// The contextual sidebar's own width rule (`.dev-sidebar`) lives in the Dev view's sheet.
import '@adea-ai/app-ui/dev-view.css'
import './source-control-app.css'

export type SourceControlAppProps = Readonly<{
  runtime: DevRuntimeService
  /** Top bar mount for the search, sync state, and sync control. */
  toolbarMount?: HTMLElement
  /** Defaults to the browser's local storage when available. */
  storage?: KeyValueStorage
  /** Switch the workspace to the Dev view (after selecting a session). */
  onOpenDev?: () => void
  /**
   * The host mounts the workspace's default toast stack. This app then sends its
   * notices to that stack and mounts no stack of its own, so embedded use never
   * shows two. Standalone use leaves it unset and keeps its own named stack.
   */
  hostToaster?: boolean
  now?: () => number
  /** Cloud project names keyed by project id; the register stores none. */
  projectNames?: DevProjectNames
  /** Opens Settings › Overrides, where git-only hosts get credentials. */
  onOpenGitHosting?: () => void
}>

function defaultStorage(): KeyValueStorage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined
  } catch {
    return undefined
  }
}

const TOAST_REGION = 'source-control'

/**
 * Error toasts leave on their own: a failed "check again" is one of a stream
 * of retries, so the toast takes a timer above the region's 5 s default —
 * long enough to read, short enough that it does not sit on screen until it
 * is dismissed. Published `toast.error` defaults to persistent (an error the
 * user missed is a failure unreported) and takes the override since
 * @adea-ai/ui 0.113.1, so the funnel states its timer right on the call.
 */
const ERROR_TOAST_DURATION_MS = 7000

function notifyOf(message: string, tone: 'success' | 'error', region: string | undefined): number {
  if (tone === 'error')
    return toast.error(message, {
      region,
      persistent: false,
      duration: ERROR_TOAST_DURATION_MS,
    })
  return toast.success(message, { region })
}

/** The pull-request search: the field plus its results popover. The host
 *  decides where it lives — centered in the top bar's title slot in the
 *  workspace shell, or leading the toolbar group in bare integrations. */
/** The change noun for what the main area shows: the open pull or merge
 *  request's provider, else the selected repository's, else the mix in use. */
function contextTerms(state: SourceControlState): ChangeTerms {
  const route = state.route()
  if (route.view === 'pr') return termsOf(route.pullRequestId)
  const selection = state.selection()
  if (selection?.kind === 'project') {
    const project = state.projectFor(selection.repoId)
    if (project) return termsFor(project.provider)
  }
  return state.terms()
}

/** The results open while the person types, so focus stays in the field. The content part takes
 *  this, but its type leaves it out. An `onOpenAutoFocus` that prevents would focus the field again
 *  and select its text, and the next key would replace it. */
const leaveFocus: object = { initialFocus: 'none' }

function TopBarSearch(props: { state: SourceControlState; actions: AppActions }): JSX.Element {
  const [query, setQuery] = createSignal('')
  /** A press outside the results puts them away and keeps what was typed. */
  const [away, setAway] = createSignal(false)
  const matches = createMemo(() => {
    const needle = searchNeedle(query())
    if (!searchable(query())) return []
    return props.state
      .everyOpen()
      .filter(
        ({ pr }) =>
          foldSearchText(pr.title).includes(needle) ||
          foldSearchText(pr.headRef).includes(needle) ||
          String(pr.number) === needle ||
          pr.headSha.startsWith(needle)
      )
      .slice(0, 8)
  })
  let field: HTMLInputElement | undefined
  let results: HTMLElement | undefined
  /** Down goes from the field into the results; Down and Up move on them, and back to the field. */
  const step = (by: 1 | -1) => {
    const buttons = [...(results?.querySelectorAll('button') ?? [])]
    const at = buttons.findIndex((button) => button === document.activeElement)
    const next = at + by
    if (next < 0) field?.focus()
    else buttons[Math.min(next, buttons.length - 1)]?.focus()
  }
  return (
    <Popover
      open={!away() && matches().length > 0}
      onOpenChange={(open) => setAway(!open)}
      placement="bottom-start"
      gutter={4}
    >
      <PopoverAnchor>
        <InputGroup class="w-full min-w-0" data-scm-search="">
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            placeholder="Search"
            aria-label={`Search ${props.state.terms().nouns} and branches`}
            aria-keyshortcuts={searchShortcutKeyshortcuts}
            ref={(element) => (field = element)}
            value={query()}
            onInput={(event) => {
              setAway(false)
              setQuery(event.currentTarget.value)
            }}
            onClick={() => setAway(false)}
            onKeyDown={(event) => {
              if (
                event.key === 'ArrowDown' &&
                !event.isComposing &&
                !away() &&
                matches().length > 0
              ) {
                event.preventDefault()
                step(1)
              }
              if (event.key === 'Escape') setQuery('')
              if (event.key === 'Enter' && !event.isComposing && matches()[0]) {
                props.actions.openPullRequest(matches()[0]!.pr)
                setQuery('')
              }
            }}
          />
          <InputGroupAddon align="end">
            {/* The chord binds Meta and Ctrl alike (the rail owns the global
                handler), so the caps draw the modifier the running OS renders.
                A spelled-out Ctrl cannot ride KbdChord's one-cap-per-character
                split — the shared group draws one cap per entry. */}
            <KbdGroup size="compact" aria-hidden="true">
              <Kbd size="compact">{platformModifierKey()}</Kbd>
              <Kbd size="compact">K</Kbd>
            </KbdGroup>
          </InputGroupAddon>
        </InputGroup>
      </PopoverAnchor>
      <p role="status" class="sr-only">
        {matches().length === 0
          ? query().trim().length < 2
            ? ''
            : 'No results'
          : plural(matches().length, 'result')}
      </p>
      <PopoverContent hideArrow aria-label="Search results" {...leaveFocus}>
        <div
          class="dev-scm-picker"
          ref={(element) => (results = element)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              step(event.key === 'ArrowDown' ? 1 : -1)
            } else if (event.key === 'Escape') {
              event.stopPropagation()
              field?.focus()
              setQuery('')
            }
          }}
        >
          <For each={matches()}>
            {({ pr, project }) => (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="w-full justify-start"
                onClick={() => {
                  props.actions.openPullRequest(pr)
                  setQuery('')
                }}
              >
                <span class="dev-scm-truncate">{pr.title}</span>
                <span class="dev-scm-caption">
                  {project.name} {prRef(pr)}
                </span>
              </Button>
            )}
          </For>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function TopBarControls(props: { state: SourceControlState; actions: AppActions }): JSX.Element {
  const synced = () => {
    const at = props.state.syncedAt()
    return at === undefined
      ? 'Not synced yet'
      : `Synced ${relativeTime(new Date(at).toISOString(), props.state.tick())}`
  }
  // The button is gone while a sync runs; it takes its place back if nothing else has it.
  let syncPressed = false
  const syncReturned = (element: HTMLElement) => {
    if (!syncPressed) return
    syncPressed = false
    queueMicrotask(() => {
      if (focusWasDropped()) element.focus()
    })
  }
  return (
    <div class="dev-scm-topbar">
      {/* The search leads the group so it reads left of the sync status,
          lined up after the leading section's divider exactly like the Dev
          view's pane actions; the stylesheet lets the field shrink with the
          leading track instead of overflowing it. */}
      <TopBarSearch state={props.state} actions={props.actions} />
      <span class="dev-scm-topbar__synced">
        <StatusChip
          tone={
            props.state.syncing()
              ? 'info'
              : props.state.syncedAt() === undefined
                ? 'unknown'
                : 'success'
          }
          label={props.state.syncing() ? 'Syncing' : synced()}
        />
      </span>
      {/* While a sync runs the chip says so; the control comes back after. */}
      <Show when={!props.state.syncing()}>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip={`Sync ${contextTerms(props.state).nouns} now`}
          aria-label="Sync now"
          ref={syncReturned}
          onClick={() => {
            syncPressed = true
            void props.state.sync(true)
          }}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
      </Show>
    </div>
  )
}

export function SourceControlApp(props: SourceControlAppProps): JSX.Element {
  const scope = () => props.runtime.preferenceScope?.()
  const answered = createRuntimeAnswered(untrack(() => props.runtime))
  return (
    <Show
      when={props.runtime.state().status === 'ready' && scope()}
      fallback={
        <main class="dev-scm relative" aria-label="Source control">
          <Show
            when={answered() && props.runtime.state().status === 'unavailable'}
            fallback={<LoadingBar label="Connecting to the runtime" />}
          >
            <StateMessage
              title={
                runtimeStoppedText(props.runtime)
                  ? 'Source control isn’t available'
                  : 'Source control needs ADEA Desktop'
              }
              description={
                runtimeStoppedText(props.runtime) ??
                'Open ADEA Desktop to review pull and merge requests.'
              }
            />
          </Show>
        </main>
      }
    >
      {(activeScope) => <ConnectedApp {...props} scope={activeScope()} />}
    </Show>
  )
}

function ConnectedApp(
  props: SourceControlAppProps & {
    scope: NonNullable<ReturnType<NonNullable<DevRuntimeService['preferenceScope']>>>
  }
) {
  const now = props.now ?? Date.now
  // The client, its storage and its cache are built for the scope this app opened in, once, as
  // they always were: the scope is read here deliberately, not followed.
  const scope = untrack(() => props.scope)
  const client = createScmClient(props.runtime, scope)
  const storage = createAppStorage(props.storage ?? defaultStorage(), scope)
  const state = createSourceControlState({
    client,
    storage,
    now,
    cacheKey: `${scope.accountId}:${scope.workspaceId}:${scope.runtimeNodeId}`,
    projectNames: () => props.projectNames,
  })
  const sidebarOpen = useWorkspaceState((store) => store.mobileSidebarOpen)
  const [revision, setRevision] = createSignal(0)
  // The toast stack's focus keys follow Settings › Keyboard shortcuts.
  const [toastHotkey, setToastHotkey] = createSignal(toastRegionHotkey())
  onCleanup(subscribeShortcuts(() => setToastHotkey(toastRegionHotkey())))
  const [providersOpen, setProvidersOpen] = createSignal(false)
  const [newPr, setNewPr] = createSignal<{
    repoId: string
    headRef?: string
  }>()
  const [mergeTarget, setMergeTarget] = createSignal<PullRequestView>()
  const [updateTarget, setUpdateTarget] = createSignal<{
    pr: PullRequestView
    method: 'merge' | 'rebase'
  }>()

  const notify = (message: string, tone: 'success' | 'error' = 'success'): number =>
    notifyOf(message, tone, props.hostToaster ? undefined : TOAST_REGION)

  /** Re-check one provider from the Git providers dialog and say what
   *  happened: the row chip flips with the state, and a toast carries the
   *  signed-in identity or the typed refusal — a bare loading flicker left
   *  "Check again" looking like a no-op. */
  const checkProviderWithFeedback = async (provider: ScmProvider) => {
    const result = await state.checkProvider(provider)
    if (result.status === 'connected')
      notify(`Connected to ${providerLabel[provider]} as ${result.account.login}`)
    else notify(`${providerLabel[provider]}: ${result.reason}`, 'error')
  }

  // Opening the dialog answers "which is it?" for every listed provider:
  // both are checked immediately, so a row reads Connected/Not connected with
  // a reason instead of an indefinite "not checked".
  createEffect(providersOpen, (open) => {
    if (!open) return
    void state.checkProvider('github')
    void state.checkProvider('gitlab')
  })

  const actions: AppActions = {
    openPullRequest: (pr, tab = 'conversation') =>
      state.setRoute({ view: 'pr', pullRequestId: pr.id, repoId: pr.repoId, tab }),
    openSession: (session: LinkedSession) => {
      const store = workspaceStore.getState()
      store.setSelectedDevProjectId(session.projectId)
      store.setSelectedRuntimeSessionId(session.runtimeSessionId)
      props.onOpenDev?.()
    },
    requestMerge: (pr) => setMergeTarget(pr),
    requestUpdateBranch: (pr, method) => setUpdateTarget({ pr, method }),
    newPullRequest: (repoId, headRef) => setNewPr({ repoId, ...(headRef ? { headRef } : {}) }),
    notify,
  }

  // The polls are owned by this component, so they start in its body: they create their own
  // effects and cleanups, which onSettled does not allow. Neither runs before its first interval.
  state.startPolling()
  onSettled(() => {
    void state.sync()
  })

  // A pull request asked for from outside (Home's Pull requests widget) opens once its
  // repository's pulls have synced; one never found after a full sync is dropped.
  createEffect(
    () => {
      const request = pendingPullRequest()
      return request
        ? resolvePullRequestRequest(request, state.pulls(), {
            syncing: state.syncing(),
            syncedAt: state.syncedAt(),
          })
        : undefined
    },
    (found) => {
      if (!found) return
      settlePullRequestRequest()
      if (found !== 'missing') state.setRoute({ view: 'pr', ...found, tab: 'conversation' })
    }
  )

  const disconnected = () => state.disconnected()
  /** The status bar's summary across the providers in use. */
  const connection = () => {
    const states = state
      .providers()
      .map((provider) => ({ provider, account: state.account(provider) }))
    const names = (filter: (entry: (typeof states)[number]) => boolean) =>
      states
        .filter(filter)
        .map((entry) => providerLabel[entry.provider])
        .join(' and ')
    if (states.some((entry) => entry.account.status === 'loading'))
      return { tone: 'default' as const, text: `Checking ${names(() => true)}` }
    const off = names((entry) => entry.account.status !== 'connected')
    return off
      ? { tone: 'warning' as const, text: `${off} not connected` }
      : { tone: 'success' as const, text: `${names(() => true)} connected` }
  }
  const route = () => state.route()
  // Opening a pull request, going back and switching tabs from inside the page all remove the
  // control that did it. Going back returns to the pull request's row; else the new view's title.
  let mainColumn: HTMLElement | undefined
  let leftPullRequest: string | undefined
  const focusKeeper = createFocusKeeper(() => {
    const row = leftPullRequest
      ? mainColumn?.querySelector<HTMLElement>(
          `[data-pr-id="${CSS.escape(leftPullRequest)}"] button`
        )
      : undefined
    if (row) row.focus()
    else focusStart(mainColumn?.querySelector<HTMLElement>('h1') ?? mainColumn)
  })
  createEffect(
    () => state.route(),
    (next, previous) => {
      leftPullRequest =
        next.view === 'inbox' && previous?.view === 'pr' ? previous.pullRequestId : undefined
      focusKeeper.settle()
    },
    { defer: true }
  )
  const selectedProject = () => {
    const current = state.selection()
    return current?.kind === 'project' ? state.projectFor(current.repoId) : undefined
  }
  const statusProject = () => {
    const current = route()
    if (current.view === 'pr') return state.projectFor(current.repoId)
    return selectedProject()
  }
  /** The status bar's count of open requests. Nothing when no read is on its way: the provider is
   *  not connected, or the read failed and the list says so. */
  const openRequests = () => {
    const project = statusProject()
    if (!project || project.remote) return undefined
    const terms = termsFor(project.provider)
    const count = project.openCount
    if (count !== undefined)
      return `${count}${project.openCountMore ? '+' : ''} open ${count === 1 ? terms.noun : terms.nouns}`
    const coming =
      !project.local &&
      !state.pulls().has(project.repoId) &&
      ['loading', 'connected'].includes(state.account(project.provider).status)
    return coming ? `Loading ${terms.nouns}` : undefined
  }
  const statusPr = () => {
    const current = route()
    return current.view === 'pr'
      ? state.openPulls(current.repoId).find((pr) => pr.id === current.pullRequestId)
      : undefined
  }

  const [merging, setMerging] = createSignal(false)
  const mergeMethod = () => {
    const pr = mergeTarget()
    return pr ? preferredMethod(pr.mergeMethods, state.preferences().mergeMethod) : undefined
  }
  const confirmMerge = async () => {
    const pr = mergeTarget()
    const method = mergeMethod()
    if (!pr || !method) return
    setMerging(true)
    try {
      const result = await client.merge(
        pr.id,
        pr.headSha,
        method,
        state.preferences().deleteBranch && !pr.crossRepository
      )
      notify(
        result.headBranchDeleted
          ? `Merged ${prRef(pr)} and deleted ${pr.headRef}.`
          : `Merged ${prRef(pr)}.`
      )
      setMergeTarget(undefined)
      void state.loadRepo(pr.repoId)
      setRevision((value) => value + 1)
    } catch (error) {
      notify(errorText(error), 'error')
    } finally {
      setMerging(false)
    }
  }

  const [updating, setUpdating] = createSignal(false)
  const confirmUpdate = async () => {
    const target = updateTarget()
    if (!target) return
    setUpdating(true)
    try {
      const summary = await client.syncBranch(target.pr.id, target.pr.headSha, target.method)
      state.absorb(summary)
      notify(
        `Updated ${target.pr.headRef} from ${target.pr.baseRef}. Checks re-run on the new head.`
      )
      setUpdateTarget(undefined)
      setRevision((value) => value + 1)
    } catch (error) {
      notify(errorText(error), 'error')
    } finally {
      setUpdating(false)
    }
  }

  const [cloning, setCloning] = createSignal(false)
  const cloneSelected = async (project: TreeProject) => {
    setCloning(true)
    try {
      const cloned = await state.cloneRemote(project)
      notify(
        cloned
          ? `Cloned ${project.remote?.nameWithOwner ?? project.name}.`
          : `Cloned ${project.remote?.nameWithOwner ?? project.name}. It shows here after the next sync.`
      )
    } catch (error) {
      notify(errorText(error), 'error')
    } finally {
      setCloning(false)
    }
  }

  // A repository already cloned on this device opens by adding that checkout, once per row:
  // no Clone step, and a failure stays on screen with a retry instead of looping.
  const [adopting, setAdopting] = createSignal<string>()
  const [adoptError, setAdoptError] = createSignal<{ repoId: string; message: string }>()
  const adoptSelected = async (project: TreeProject) => {
    if (adopting()) return
    setAdopting(project.repoId)
    setAdoptError(undefined)
    try {
      const added = await state.adoptLocal(project)
      if (!added) notify(`Added ${project.name}. It shows here after the next sync.`)
    } catch (error) {
      console.warn('[source-control] adding a checkout on this device failed', error)
      setAdoptError({ repoId: project.repoId, message: errorText(error) })
    } finally {
      setAdopting(undefined)
    }
  }
  const triedAdopt = new Set<string>()
  createEffect(
    // One add at a time: a row picked while another is being added waits for it, rather than
    // being marked tried and left showing a button.
    () => {
      const project = selectedProject()
      return project?.local && !adopting() ? project : undefined
    },
    (project) => {
      if (!project || triedAdopt.has(project.repoId)) return
      triedAdopt.add(project.repoId)
      void adoptSelected(project)
    }
  )

  const newPrProject = () => {
    const target = newPr()
    return target ? state.projectFor(target.repoId) : undefined
  }

  return (
    <main class="dev-scm" aria-label="Source control">
      <Show when={props.toolbarMount}>
        {(mount) => (
          <Portal mount={mount()}>
            <TopBarControls state={state} actions={actions} />
          </Portal>
        )}
      </Show>
      <div class="dev-scm__body">
        <SourceControlSidebar
          state={state}
          open={sidebarOpen()}
          onOpenChange={(open) => workspaceStore.getState().setMobileSidebarOpen(open)}
          onConnect={() => setProvidersOpen(true)}
          {...(props.onOpenGitHosting ? { onGitHosting: props.onOpenGitHosting } : {})}
        />
        <div
          class="dev-scm__main"
          ref={(element) => {
            mainColumn = element
            focusKeeper.watch(element)
          }}
        >
          <Switch>
            <Match when={disconnected()}>
              {(account) => (
                <StateMessage
                  title={
                    account().code === 'capability_unavailable'
                      ? `Install the ${providerLabel[account().provider]} CLI to connect ${providerLabel[account().provider]}`
                      : `Connect ${providerLabel[account().provider]}`
                  }
                  description={account().reason}
                >
                  <Button type="button" onClick={() => setProvidersOpen(true)}>
                    Connect account
                  </Button>
                </StateMessage>
              )}
            </Match>
            <Match when={state.catalogError()}>
              {(message) => (
                <StateMessage title="Projects could not be loaded" description={message()}>
                  <Button type="button" variant="outline" onClick={() => void state.sync()}>
                    Try again
                  </Button>
                </StateMessage>
              )}
            </Match>
            <Match
              when={
                route().view === 'pr' &&
                (route() as Extract<ReturnType<typeof route>, { view: 'pr' }>)
              }
            >
              {(current) => (
                <PullRequestDetail
                  pullRequestId={current().pullRequestId}
                  repoId={current().repoId}
                  tab={current().tab}
                  revision={revision()}
                  state={state}
                  actions={actions}
                  onTab={(tab) => state.setRoute({ ...current(), tab })}
                />
              )}
            </Match>
            <Match when={state.selection()?.kind === 'shortcut' && state.selection()}>
              {(selection) => (
                <ShortcutInbox
                  id={(selection() as { id: 'needs_you' | 'ready' }).id}
                  state={state}
                  actions={actions}
                />
              )}
            </Match>
            <Match when={selectedProject()?.local && selectedProject()}>
              {(project) => (
                <StateMessage
                  title={
                    adoptError()?.repoId === project().repoId
                      ? `${project().name} couldn’t be added`
                      : `Adding ${project().name}`
                  }
                  description={
                    adoptError()?.repoId === project().repoId
                      ? adoptError()!.message
                      : `Cloned at ${tildePath(project().local!.path)}`
                  }
                >
                  {/* The checkout is added as soon as the row opens; only a failure asks. */}
                  <Show
                    when={adoptError()?.repoId === project().repoId}
                    fallback={<Spinner size="sm" label={`Adding ${project().name}`} />}
                  >
                    <ActionButton
                      type="button"
                      disabled={adopting() !== undefined}
                      onClick={() => void adoptSelected(project())}
                    >
                      Try again
                    </ActionButton>
                  </Show>
                </StateMessage>
              )}
            </Match>
            <Match when={selectedProject()?.remote && selectedProject()}>
              {(project) => (
                <StateMessage
                  title={`${project().name} isn’t cloned yet`}
                  description={`Clone ${project().remote!.nameWithOwner} to see its ${termsFor(project().provider).nouns} and CI.`}
                >
                  <ActionButton
                    type="button"
                    busy={cloning()}
                    busyLabel="Cloning"
                    onClick={() => void cloneSelected(project())}
                  >
                    Clone
                  </ActionButton>
                </StateMessage>
              )}
            </Match>
            <Match when={selectedProject()}>
              {(project) => <ProjectInbox project={project()} state={state} actions={actions} />}
            </Match>
            <Match when={state.catalogLoaded()}>
              <StateMessage
                title="No GitHub or GitLab projects yet"
                description="Add a GitHub or GitLab project in Dev to see its PRs and MRs."
              />
            </Match>
            {/* The catalog is still being read: the inbox's rows, never the empty state. */}
            <Match when={true}>
              <LoadingRows label="Loading projects" />
            </Match>
          </Switch>
        </div>
      </div>
      <StatusBar>
        <StatusBarItem dot tone={connection().tone}>
          {connection().text}
        </StatusBarItem>
        <Show when={statusProject()}>
          {(project) => (
            <StatusBarItem class="min-w-0 shrink">
              <span class="dev-scm-truncate">
                {project().owner}/{project().name}
              </span>
            </StatusBarItem>
          )}
        </Show>
        <Show when={statusPr()}>{(pr) => <StatusBarItem>{prRef(pr())}</StatusBarItem>}</Show>
        <StatusBarSpacer />
        <Show when={statusPr()}>
          {(pr) => (
            <>
              <StatusBarItem class="min-w-0 shrink">
                <span class="dev-scm-truncate">Head {shortSha(pr().headSha)}</span>
              </StatusBarItem>
              <StatusBarItem class="min-w-0 shrink">
                <span class="dev-scm-truncate" title={pr().baseRef}>
                  Base {pr().baseRef}
                  {pr().baseSha ? ` ${shortSha(pr().baseSha!)}` : ''}
                </span>
              </StatusBarItem>
            </>
          )}
        </Show>
        <Show when={!statusPr() && openRequests()}>
          {(text) => (
            <StatusBarItem class="min-w-0 shrink">
              <span class="dev-scm-truncate">{text()}</span>
            </StatusBarItem>
          )}
        </Show>
      </StatusBar>

      <ProvidersDialog
        open={providersOpen()}
        accounts={{ github: state.account('github'), gitlab: state.account('gitlab') }}
        settledAccounts={{
          github: state.settledAccount('github'),
          gitlab: state.settledAccount('gitlab'),
        }}
        projectCounts={{
          github: state.activeProjects().filter((row) => row.provider === 'github').length,
          gitlab: state.activeProjects().filter((row) => row.provider === 'gitlab').length,
        }}
        onCheck={(provider) => void checkProviderWithFeedback(provider)}
        onClose={() => setProvidersOpen(false)}
      />
      <Show when={newPr()}>
        {(target) => (
          <NewPullRequestDialog
            open
            repoId={target().repoId}
            repoLabel={newPrProject() ? `${newPrProject()!.owner} / ${newPrProject()!.name}` : ''}
            {...(state.repoMeta().get(target().repoId)?.defaultBranch
              ? { defaultBranch: state.repoMeta().get(target().repoId)!.defaultBranch }
              : {})}
            {...(target().headRef ? { headRef: target().headRef! } : {})}
            {...(state.preferences().mergeMethod
              ? { mergeMethod: state.preferences().mergeMethod! }
              : {})}
            {...(state.pulls().get(target().repoId)?.items[0]
              ? { mergeMethods: state.pulls().get(target().repoId)!.items[0]!.mergeMethods }
              : {})}
            {...(state.viewer(state.repoProvider(target().repoId))
              ? { viewer: state.viewer(state.repoProvider(target().repoId))! }
              : {})}
            providerName={providerLabel[state.repoProvider(target().repoId) ?? 'github']}
            provider={state.repoProvider(target().repoId) ?? 'github'}
            client={client}
            onClose={() => setNewPr(undefined)}
            onCreated={(pullRequestId) => {
              const repoId = target().repoId
              setNewPr(undefined)
              void state.loadRepo(repoId)
              actions.openPullRequest({ id: pullRequestId, repoId })
            }}
            notify={notify}
          />
        )}
      </Show>

      <AlertDialog
        open={mergeTarget() !== undefined}
        onOpenChange={(open) => !open && !merging() && setMergeTarget(undefined)}
      >
        <AlertDialogContent>
          <Show when={mergeTarget()}>
            {(pr) => (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {mergeMethod() ? mergeMethodLabel[mergeMethod()!] : 'Merge'} {prRef(pr())}?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    “{pr().title}” merges {pr().headRef} into {pr().baseRef} at{' '}
                    {shortSha(pr().headSha)}. {hostNameOf(pr().id)} re-checks every requirement
                    first.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <Show when={!pr().crossRepository}>
                  <Toggle
                    checked={state.preferences().deleteBranch}
                    onChange={(deleteBranch: boolean) =>
                      state.setPreferences((prefs) => ({ ...prefs, deleteBranch }))
                    }
                    label={`Delete ${pr().headRef} on ${hostNameOf(pr().id)} after merging`}
                  />
                </Show>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    as={Button}
                    type="button"
                    variant="outline"
                    disabled={merging()}
                  >
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    as={ActionButton}
                    type="button"
                    busy={merging()}
                    busyLabel="Merging"
                    disabled={merging() || !mergeMethod()}
                    closeOnClick={false}
                    onClick={(event: MouseEvent) => {
                      event.preventDefault()
                      void confirmMerge()
                    }}
                  >
                    {mergeMethod() ? mergeMethodLabel[mergeMethod()!] : 'Merge'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </>
            )}
          </Show>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={updateTarget() !== undefined}
        onOpenChange={(open) => !open && !updating() && setUpdateTarget(undefined)}
      >
        <AlertDialogContent>
          <Show when={updateTarget()}>
            {(target) => (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {/* One line: only the branch name gives way. */}
                    <span class="flex min-w-0 whitespace-pre" title={target().pr.headRef}>
                      <span>Update </span>
                      <span class="dev-scm-truncate">{target().pr.headRef}</span>
                      <span>{` with ${target().method === 'rebase' ? 'a rebase' : 'a merge'}?`}</span>
                    </span>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {target().method === 'rebase'
                      ? `${hostNameOf(target().pr.id)} rebases the branch onto ${target().pr.baseRef} and rewrites its history. Anyone with the branch checked out, including an agent's worktree, must reset to the new head.`
                      : `${hostNameOf(target().pr.id)} merges ${target().pr.baseRef} into the branch with a new commit.`}{' '}
                    Checks re-run on the new head.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    as={Button}
                    type="button"
                    variant="outline"
                    disabled={updating()}
                  >
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    as={ActionButton}
                    type="button"
                    busy={updating()}
                    busyLabel="Updating"
                    disabled={updating()}
                    onClick={(event: MouseEvent) => {
                      event.preventDefault()
                      void confirmUpdate()
                    }}
                  >
                    Update branch
                  </AlertDialogAction>
                </AlertDialogFooter>
              </>
            )}
          </Show>
        </AlertDialogContent>
      </AlertDialog>
      {/* The toast stack portals to the document root: the published Toaster
          rides the top rung of the named overlay scale (--z-toast, above
          menus and tooltips), and rendering it at the root keeps that rung
          meaningful no matter which stacking context the view that owns the
          notification happens to sit in. An open dialog must never bury an
          error toast — the Git providers dialog is exactly where one fires.
          Embedded (hostToaster), the host's default stack carries these instead. */}
      <Show when={!props.hostToaster}>
        <Portal>
          <Toaster region={TOAST_REGION} position="bottom-right" shortcut={toastHotkey()} />
        </Portal>
      </Show>
    </main>
  )
}
