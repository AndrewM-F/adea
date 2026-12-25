/*
 * Pull request detail: the header, the four tabs, the merge dock under the
 * conversation, and the details panel (open by default on Conversation,
 * closed elsewhere, remembered per tab). After any mutation the pull request
 * is re-read and folded back into the inbox.
 */
import type { GitHubPullRequestSummary, GitHubTimelineItem } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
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
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { ChevronLeft, PanelRightClose, PanelRightOpen } from '@lucide/solid'
import { Match, Show, Switch, createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { createReadResource } from '../resource'
import { createFocusKeeper, focusStart } from '../../focus-return'
import { errorText } from '../client'
import { prRef, repoPathOf } from '../model/format'
import { mergeDock, preferredMethod } from '../model/merge-dock'
import type { PrTab } from '../model/persistence'
import { checksFailing } from '../model/status'
import { capabilitiesOf, providerOf, termsOf, type PullRequestView } from '../model/types'
import type { SourceControlState } from '../state'
import type { AppActions } from './actions'
import { ChangeCounts, LoadingRows, Person, StateMessage } from './bits'
import { ChecksView, CommitsList } from './checks'
import { Conversation } from './conversation'
import { DetailsPanel } from './details'
import { FilesChanged } from './files'
import { MergeDockView } from './merge-dock'

type Thread = Extract<GitHubTimelineItem, { kind: 'thread' }>

const stateBadge: Record<
  string,
  { label: string; variant: 'success' | 'secondary' | 'info' | 'destructive' }
> = {
  open: { label: 'Open', variant: 'success' },
  draft: { label: 'Draft', variant: 'secondary' },
  merged: { label: 'Merged', variant: 'info' },
  closed: { label: 'Closed', variant: 'destructive' },
}

function tabCount(count: number): JSX.Element {
  return count > 0 ? <span class="text-xs text-muted-foreground tabular-nums">{count}</span> : null
}

// A re-read of the same pull request (a revision bump, a mutation, a new head) keeps the detail
// shown; opening another one loads it as a first read does.
const samePullRequest = { identity: (source: { readonly id: string }) => source.id }

/** The details panel docks beside the pull request from this width, in the view's text size. */
const DETAILS_DOCK_EM = 50

export function PullRequestDetail(props: {
  pullRequestId: string
  repoId: string
  tab: PrTab
  revision: number
  state: SourceControlState
  actions: AppActions
  onTab(tab: PrTab): void
}): JSX.Element {
  const client = props.state.client
  const cached = () =>
    props.state.openPulls(props.repoId).find((pr) => pr.id === props.pullRequestId)
  const [busy, setBusy] = createSignal<string>()
  const [confirmClose, setConfirmClose] = createSignal(false)
  const [localRevision, setLocalRevision] = createSignal(0)

  const [summary, { mutate: setSummary }] = createReadResource(
    () => ({ id: props.pullRequestId, revision: props.revision + localRevision() }),
    async (source) => client.summary(source.id, source.revision > 0),
    samePullRequest
  )
  // A fresh read folds back into the inbox so the row matches the detail.
  createEffect(summary, (fresh) => {
    if (fresh) untrack(() => props.state).absorb(fresh)
  })
  const pr = createMemo((): PullRequestView | undefined => {
    const fresh = summary()
    return fresh ? props.state.link(fresh) : cached()
  })

  const [timeline, { mutate: setTimeline, refetch: refetchTimeline }] = createReadResource(
    () => ({ id: props.pullRequestId, revision: props.revision + localRevision() }),
    async (source) => client.timeline(source.id),
    samePullRequest
  )
  // Commits and files are re-read when the pull request or its head moves, not
  // on every summary re-read: a fresh summary with the same head (after any
  // mutation, or a re-linked session) is no change to their source.
  // Before the head is known (no cached row, summary in flight) nothing is read:
  // the read would be repeated as soon as the head arrives.
  const atHead = createMemo(
    () => {
      const head = pr()?.headSha
      return head === undefined ? undefined : { id: props.pullRequestId, head }
    },
    { equals: (left, right) => left?.id === right?.id && left?.head === right?.head }
  )
  const [commits] = createReadResource(
    () => (props.tab === 'commits' || props.tab === 'checks' ? atHead() : undefined),
    async (source) => (await client.commits(source.id)).items,
    samePullRequest
  )
  const [files] = createReadResource(
    () => (props.tab === 'files' ? atHead() : undefined),
    async (source) => client.files(source.id),
    samePullRequest
  )

  const headCommit = createMemo(() => {
    const head = pr()?.headSha
    const commit = (timeline() ?? []).find(
      (item): item is Extract<GitHubTimelineItem, { kind: 'commit' }> =>
        item.kind === 'commit' && item.sha === head
    )
    return commit ? { sha: commit.sha, committedAt: commit.createdAt } : undefined
  })
  const threads = createMemo(() =>
    (timeline() ?? []).filter((item): item is Thread => item.kind === 'thread')
  )
  const method = () => {
    const current = pr()
    return current
      ? preferredMethod(current.mergeMethods, props.state.preferences().mergeMethod)
      : undefined
  }
  const capabilities = () => capabilitiesOf(providerOf(props.pullRequestId))
  const terms = () => termsOf(props.pullRequestId)
  const viewer = () => props.state.viewerFor(props.pullRequestId)
  const viewerAvatar = () => {
    const account = props.state.account(providerOf(props.pullRequestId))
    return account.status === 'connected' ? account.account.avatarUrl : undefined
  }
  const dock = createMemo(() => {
    const current = pr()
    return current
      ? mergeDock(current, props.state.viewerFor(current.id), method(), capabilities())
      : undefined
  })
  // With no room beside the pull request the panel would cover it, so there it starts closed and
  // opens on request; the remembered choice is for the docked panel.
  const [body, setBody] = createSignal<HTMLElement>()
  const [narrow, setNarrow] = createSignal(false)
  const [overlayOpen, setOverlayOpen] = createSignal(false)
  createEffect(body, (element) => {
    if (!element || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const textSize = Number.parseFloat(getComputedStyle(element).fontSize)
      setNarrow(element.clientWidth < DETAILS_DOCK_EM * textSize)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  })
  const detailsOpen = () =>
    narrow() ? overlayOpen() : props.state.preferences().details[props.tab]
  const setDetailsOpen = (open: boolean) => {
    if (narrow()) {
      setOverlayOpen(open)
      return
    }
    props.state.setPreferences((current) => ({
      ...current,
      details: { ...current.details, [props.tab]: open },
    }))
  }

  // The merge dock's buttons turn off while one runs, and its outcome can remove them.
  const focusKeeper = createFocusKeeper(() => focusStart(body()?.querySelector<HTMLElement>('h1')))
  createEffect(
    () => [busy(), pr()?.state, pr()?.draft, dock()?.merge.kind, dock()?.branch.canUpdate],
    () => focusKeeper.settle(),
    { defer: true }
  )

  createEffect(
    () => props.pullRequestId,
    () => {
      setBusy(undefined)
      setConfirmClose(false)
      setOverlayOpen(false)
    },
    { defer: true }
  )

  const absorb = (next: GitHubPullRequestSummary) => {
    setSummary(next)
    props.state.absorb(next)
  }

  const replaceItem = (item: GitHubTimelineItem) =>
    setTimeline((current) => {
      const list = current ?? []
      const exists = list.some((entry) => entry.id === item.id)
      return exists ? list.map((entry) => (entry.id === item.id ? item : entry)) : [...list, item]
    })

  async function run(label: string, task: () => Promise<unknown>, success?: string) {
    setBusy(label)
    try {
      await task()
      if (success) props.actions.notify(success, 'success')
    } catch (error) {
      props.actions.notify(errorText(error), 'error')
    } finally {
      setBusy(undefined)
      setLocalRevision((value) => value + 1)
    }
  }

  const stateChip = () => {
    const current = pr()
    if (!current) return null
    const badge = stateBadge[current.state === 'open' && current.draft ? 'draft' : current.state]!
    return (
      <Badge size="sm" variant={badge.variant}>
        {badge.label}
      </Badge>
    )
  }
  const detailsToggle = () => (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip={detailsOpen() ? 'Hide details panel' : 'Show details panel'}
      aria-label={detailsOpen() ? 'Hide details panel' : 'Show details panel'}
      aria-pressed={detailsOpen() ? 'true' : 'false'}
      onClick={() => setDetailsOpen(!detailsOpen())}
    >
      <Show when={detailsOpen()} fallback={<PanelRightOpen aria-hidden="true" />}>
        <PanelRightClose aria-hidden="true" />
      </Show>
    </ActionButton>
  )

  // Under an open overlay the header's toggle is covered; the panel carries its own.
  const headerToggle = () => <Show when={!(narrow() && overlayOpen())}>{detailsToggle()}</Show>

  return (
    <Show
      when={pr()}
      fallback={
        <Show when={summary.error} fallback={<LoadingRows label={`Loading the ${terms().noun}`} />}>
          <StateMessage
            title={`The ${terms().noun} could not be loaded`}
            description={errorText(summary.error)}
          />
        </Show>
      }
    >
      {(current) => (
        <div
          class="dev-scm__body flex-1"
          ref={(element) => {
            setBody(element)
            focusKeeper.watch(element)
          }}
        >
          <div class="dev-scm__main">
            <div class="dev-scm-header">
              {/* Every tab leads with the way back to the repository's list:
                  `< adea-ai/ade/adea!34`, in the accent colour. */}
              <div class="dev-scm-pr__crumbs">
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  class="h-auto"
                  aria-label={`Back to ${repoPathOf(current().id)}${prRef(current())}`}
                  onClick={() => props.state.setRoute({ view: 'inbox' })}
                >
                  <ChevronLeft aria-hidden="true" />
                  <span>
                    {repoPathOf(current().id)}
                    {prRef(current())}
                  </span>
                </Button>
              </div>
              <Show
                when={props.tab === 'conversation'}
                fallback={
                  <div class="dev-scm-header__row dev-scm-header__row--compact">
                    {stateChip()}
                    <Heading
                      as="h1"
                      size="subsection"
                      data-scm-pr-title="compact"
                      title={current().title}
                    >
                      {current().title} <span class="dev-scm-pr__number">{prRef(current())}</span>
                    </Heading>
                    <Badge size="sm" variant="outline">
                      <span class="dev-scm-mono dev-scm-truncate" title={current().headRef}>
                        {current().headRef}
                      </span>
                    </Badge>
                    <span class="dev-scm-spacer" />
                    {headerToggle()}
                  </div>
                }
              >
                <div class="dev-scm-header__row dev-scm-header__row--compact">
                  <Heading as="h1" size="section" data-scm-pr-title title={current().title}>
                    {current().title} <span class="dev-scm-pr__number">{prRef(current())}</span>
                  </Heading>
                  <span class="dev-scm-spacer" />
                  {headerToggle()}
                </div>
                <div class="dev-scm-header__row">
                  {stateChip()}
                  <Person actor={current().author} agent={current().authorIsAgent} />
                  <span class="dev-scm-caption">
                    wants to merge{' '}
                    {current().commitCount === 1 ? '1 commit' : `${current().commitCount} commits`}{' '}
                    into
                  </span>
                  <Badge size="sm" variant="outline">
                    <span class="dev-scm-mono dev-scm-truncate" title={current().baseRef}>
                      {current().baseRef}
                    </span>
                  </Badge>
                  <span class="dev-scm-caption">from</span>
                  <Badge size="sm" variant="outline">
                    <span class="dev-scm-mono dev-scm-truncate" title={current().headRef}>
                      {current().headRef}
                    </span>
                  </Badge>
                </div>
              </Show>
              <div class="dev-scm-pr__tabs">
                <Tabs value={props.tab} onChange={(value) => props.onTab(value as PrTab)}>
                  <TabsList scrollable aria-label={`${terms().Noun} sections`}>
                    <TabsTrigger value="conversation">
                      Conversation{' '}
                      {tabCount(
                        (timeline() ?? []).filter(
                          (item) => item.kind === 'comment' || item.kind === 'thread'
                        ).length
                      )}
                    </TabsTrigger>
                    <TabsTrigger value="commits">
                      Commits {tabCount(current().commitCount)}
                    </TabsTrigger>
                    <TabsTrigger value="checks">
                      Checks{' '}
                      <Show
                        when={checksFailing(current().checks)}
                        fallback={tabCount(current().checks.total)}
                      >
                        <Badge size="sm" variant="destructive">
                          {current().checks.failing} failing
                        </Badge>
                      </Show>
                    </TabsTrigger>
                    <TabsTrigger value="files">
                      Files changed {tabCount(current().changedFiles)}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
                <span class="dev-scm-spacer" />
                {/* Files changed carries its own totals in its toolbar. */}
                <Show when={props.tab !== 'files'}>
                  <ChangeCounts additions={current().additions} deletions={current().deletions} />
                </Show>
              </div>
            </div>

            <Switch>
              <Match when={props.tab === 'conversation'}>
                <div class="dev-scm__scroll">
                  <Conversation
                    pr={current()}
                    items={timeline()}
                    loading={timeline.loading}
                    {...(timeline.error ? { error: errorText(timeline.error) } : {})}
                    client={client}
                    {...(viewer() ? { viewer: viewer()! } : {})}
                    {...(viewerAvatar() ? { viewerAvatarUrl: viewerAvatar()! } : {})}
                    now={props.state.tick()}
                    actions={props.actions}
                    onItem={replaceItem}
                  />
                </div>
                <Show when={dock()}>
                  {(value) => (
                    <MergeDockView
                      pr={current()}
                      dock={value()}
                      {...(method() ? { method: method()! } : {})}
                      {...(busy() ? { busy: busy()! } : {})}
                      canDraft={capabilities().draft}
                      updateMethods={capabilities().updateMethods}
                      onMethod={(next) =>
                        props.state.setPreferences((prefs) => ({ ...prefs, mergeMethod: next }))
                      }
                      onReview={() => props.onTab('files')}
                      onViewChecks={() => props.onTab('checks')}
                      onUpdateBranch={(strategy) =>
                        props.actions.requestUpdateBranch(current(), strategy)
                      }
                      onMerge={() => props.actions.requestMerge(current())}
                      onAutoMerge={(enabled) =>
                        void run(
                          'auto-merge',
                          async () =>
                            absorb(
                              await client.autoMerge(
                                current().id,
                                current().headSha,
                                enabled,
                                method()
                              )
                            ),
                          enabled ? 'Auto-merge enabled.' : 'Auto-merge cancelled.'
                        )
                      }
                      onDraft={(draft) =>
                        void run(
                          'draft',
                          () => client.update(current().id, { draft }),
                          draft ? 'Converted to a draft.' : 'Marked ready for review.'
                        )
                      }
                      onClose={() => setConfirmClose(true)}
                      onReopen={() =>
                        void run(
                          'reopen',
                          () => client.update(current().id, { state: 'open' }),
                          `${terms().Noun} reopened.`
                        )
                      }
                    />
                  )}
                </Show>
              </Match>
              <Match when={props.tab === 'commits'}>
                <div class="dev-scm__scroll">
                  <CommitsList
                    commits={commits()}
                    loading={commits.loading}
                    {...(commits.error ? { error: errorText(commits.error) } : {})}
                    now={props.state.tick()}
                  />
                </div>
              </Match>
              <Match when={props.tab === 'checks'}>
                <ChecksView
                  pr={current()}
                  commits={commits()}
                  client={client}
                  capabilities={capabilities()}
                  now={props.state.tick()}
                  actions={props.actions}
                />
              </Match>
              <Match when={props.tab === 'files'}>
                <FilesChanged
                  pr={current()}
                  files={files()}
                  loading={files.loading}
                  {...(files.error ? { error: errorText(files.error) } : {})}
                  threads={threads()}
                  client={client}
                  storage={props.state.storage}
                  canRequestChanges={capabilities().requestChanges}
                  {...(viewer() ? { viewer: viewer()! } : {})}
                  now={props.state.tick()}
                  layout={props.state.preferences().diffLayout}
                  actions={props.actions}
                  onLayout={(diffLayout) =>
                    props.state.setPreferences((prefs) => ({ ...prefs, diffLayout }))
                  }
                  onThread={replaceItem}
                  onSubmitted={() => {
                    void refetchTimeline()
                    setLocalRevision((value) => value + 1)
                  }}
                />
              </Match>
            </Switch>
          </div>
          <Show when={detailsOpen()}>
            <DetailsPanel
              pr={current()}
              client={client}
              actions={props.actions}
              deleteBranch={props.state.preferences().deleteBranch}
              {...(headCommit() ? { headCommit: headCommit()! } : {})}
              now={props.state.tick()}
              onDeleteBranch={(deleteBranch) =>
                props.state.setPreferences((prefs) => ({ ...prefs, deleteBranch }))
              }
              onUpdated={absorb}
              {...(narrow() ? { onClose: () => setOverlayOpen(false) } : {})}
            />
          </Show>
          <AlertDialog open={confirmClose()} onOpenChange={setConfirmClose}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Close this {terms().noun}?</AlertDialogTitle>
                <AlertDialogDescription>
                  {prRef(current())} closes without merging. The branch stays, and you can reopen it
                  later.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel as={Button} type="button" variant="outline">
                  Keep it open
                </AlertDialogCancel>
                <AlertDialogAction
                  as={Button}
                  type="button"
                  variant="destructive"
                  onClick={() =>
                    void run(
                      'close',
                      () => client.update(current().id, { state: 'closed' }),
                      `${terms().Noun} closed.`
                    )
                  }
                >
                  Close {terms().noun}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
    </Show>
  )
}
