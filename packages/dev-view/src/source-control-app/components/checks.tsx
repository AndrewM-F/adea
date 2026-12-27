/*
 * Checks: the branch's commits with their check state, the check runs for
 * the selected commit, the selected run's log (Failures or Full log), and
 * re-running failed jobs. Logs are untrusted text, sanitised by the host and
 * rendered as text nodes.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { GitHubCheck, GitHubCommitSummary } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { Empty, EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { writeClipboardText } from '@adea-ai/ui/lib/clipboard'
import { RefreshCw } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { focusReturn, focusStart } from '../../focus-return'
import { createReadResource } from '../resource'
import { errorText, type ScmClient } from '../client'
import { failed, hasCheckLog, rerunTargets, runTiming } from '../model/checks'
import { duration, relativeTime, shortSha } from '../model/format'
import { failureLines, logLines } from '../model/log'
import { providerOf, type ProviderCapabilities, type PullRequestView } from '../model/types'
import type { AppActions } from './actions'
import { RollupChip, StateMessage, rollupLabel } from './bits'

function checkTone(check: GitHubCheck): { tone: StatusTone; label: string } {
  if (check.status !== 'completed')
    return { tone: 'pending', label: check.status === 'queued' ? 'Queued' : 'Running' }
  switch (check.conclusion) {
    case 'success':
      return { tone: 'success', label: 'Passed' }
    case 'neutral':
      return { tone: 'neutral', label: 'Neutral' }
    case 'skipped':
      return { tone: 'neutral', label: 'Skipped' }
    case 'cancelled':
      return { tone: 'warning', label: 'Cancelled' }
    case 'action_required':
      return { tone: 'warning', label: 'Action required' }
    case 'stale':
      return { tone: 'unknown', label: 'Stale' }
    case 'timed_out':
      return { tone: 'danger', label: 'Timed out' }
    default:
      return { tone: 'danger', label: 'Failed' }
  }
}

/** Failing first, then running, then the rest: what needs attention leads. */
function checkRank(check: GitHubCheck): number {
  if (failed(check)) return 0
  if (check.status !== 'completed') return 1
  return check.conclusion === 'skipped' || check.conclusion === 'neutral' ? 3 : 2
}

export function CommitsList(props: {
  commits: readonly GitHubCommitSummary[] | undefined
  loading: boolean
  error?: string
  now: number
}): JSX.Element {
  return (
    <div class="dev-scm-conversation">
      <Show when={props.error}>
        <StateMessage title="Commits could not be loaded" description={props.error} />
      </Show>
      <Show
        when={props.commits}
        fallback={
          <Show when={props.loading}>
            <LoadingSkeleton label="Loading commits" count={4} class="m-3" />
          </Show>
        }
      >
        {(commits) => (
          <div class="dev-scm-rows">
            <For each={commits()}>
              {(commit) => (
                <div class="dev-scm-commit-line px-3 py-1">
                  <span class="dev-scm-mono dev-scm-muted">{shortSha(commit.sha)}</span>
                  <span class="flex min-w-0 flex-col">
                    {/* The row-title scale every other list row uses (the
                       sidebar's commit rows ride Button sm's text-xs), not the
                       app's 16px base. */}
                    <span class="dev-scm-truncate text-xs" title={commit.headline}>
                      {commit.headline}
                    </span>
                    <span class="dev-scm-caption">
                      {commit.authorLogin ?? commit.authorName ?? 'Unknown author'} ·{' '}
                      {relativeTime(commit.committedAt, props.now)}
                    </span>
                  </span>
                  <RollupChip state={commit.checks} />
                </div>
              )}
            </For>
          </div>
        )}
      </Show>
    </div>
  )
}

export function ChecksView(props: {
  pr: PullRequestView
  commits: readonly GitHubCommitSummary[] | undefined
  client: ScmClient
  capabilities: ProviderCapabilities
  now: number
  actions: AppActions
}): JSX.Element {
  const [sha, setSha] = createSignal(untrack(() => props.pr.headSha))
  const [selected, setSelected] = createSignal<string>()
  const [mode, setMode] = createSignal<'failures' | 'full'>('failures')
  const [rerunning, setRerunning] = createSignal(false)
  // A copy's outcome is a toast; switching the log drops a copy still in flight.
  let copyGeneration = 0
  createEffect(
    () => [sha(), selected(), mode()],
    () => {
      copyGeneration++
    }
  )
  onCleanup(() => copyGeneration++)
  createEffect(
    () => props.pr.headSha,
    (head) => {
      setSha(head)
    },
    { defer: true }
  )

  const [checks, { refetch }] = createReadResource(
    () => ({ pr: props.pr.id, sha: sha() }),
    async (source) =>
      (await props.client.checks(source.pr, source.sha)).toSorted(
        (left, right) => checkRank(left) - checkRank(right) || left.name.localeCompare(right.name)
      ),
    // A new head (a push) or another commit re-reads the same pull request's checks: the list stays
    // shown until the read lands.
    { identity: (source) => source.pr }
  )
  const timingCaption = () => {
    const timing = runTiming(checks() ?? [], props.now)
    return timing ? ` · ${timing}` : ''
  }
  const summary = createMemo(() => {
    const list = checks() ?? []
    const counts = { failing: 0, passing: 0, running: 0, skipped: 0 }
    for (const check of list) {
      if (check.status !== 'completed') counts.running += 1
      else if (failed(check)) counts.failing += 1
      else if (check.conclusion === 'skipped') counts.skipped += 1
      else counts.passing += 1
    }
    return counts
  })
  createEffect(checks, (list) => {
    if (!list) return
    if (list.some((check) => check.id === untrack(selected))) return
    setSelected((list.find(failed) ?? list[0])?.id)
  })
  const selectedCheck = () => (checks() ?? []).find((check) => check.id === selected())
  const logged = (check: GitHubCheck) =>
    props.capabilities.checkLogs && hasCheckLog(check, providerOf(props.pr.id))
  const loggedCheck = () => {
    const check = selectedCheck()
    return check && logged(check) ? check : undefined
  }
  const [log] = createReadResource(
    () => (loggedCheck() ? { pr: props.pr.id, id: selected()! } : undefined),
    async (source) => props.client.checkLog(source.pr, source.id),
    { identity: (source) => `${source.pr}\n${source.id}` }
  )
  const lines = createMemo(() => (log() ? logLines(log()!.text) : []))
  const shown = createMemo(() => (mode() === 'failures' ? failureLines(lines()) : lines()))
  const commit = () => (props.commits ?? []).find((entry) => entry.sha === sha())

  const rerunnable = () => rerunTargets(checks() ?? [], providerOf(props.pr.id))
  let summaryHeading: HTMLElement | undefined
  const rerun = async () => {
    const targets = rerunnable()
    if (targets.length === 0) return
    // Off while it runs, and gone once nothing is failing.
    const keepPlace = focusReturn(() => {
      focusStart(summaryHeading)
      return undefined
    })
    setRerunning(true)
    try {
      for (const target of targets) await props.client.rerunFailedJobs(props.pr.id, target.id)
      props.actions.notify('Failed jobs are re-running.', 'success')
    } catch (error) {
      props.actions.notify(errorText(error), 'error')
    } finally {
      // Also after a refusal: the runs before it have started. The view shows a failed read itself.
      await refetch().catch(() => undefined)
      setRerunning(false)
      keepPlace()
    }
  }

  return (
    <div class="dev-scm-checks">
      <nav class="dev-scm-checks__commits" aria-label="Commits on this branch">
        <Text as="h2" variant="overline" class="mx-2 mb-1">
          Commits on this branch
        </Text>
        <For each={(props.commits ?? []).toReversed()}>
          {(entry) => (
            <Button
              type="button"
              variant={entry.sha === sha() ? 'secondary' : 'ghost'}
              size="sm"
              class="h-auto w-full justify-start"
              aria-current={entry.sha === sha() ? 'true' : undefined}
              onClick={() => setSha(entry.sha)}
            >
              <RollupChip state={entry.checks} compact />
              <span class="flex min-w-0 flex-col items-start">
                <span class="dev-scm-truncate">{entry.headline}</span>
                <span class="dev-scm-caption dev-scm-truncate">
                  {shortSha(entry.sha)} · {relativeTime(entry.committedAt, props.now)} ·{' '}
                  {rollupLabel[entry.checks]}
                </span>
              </span>
            </Button>
          )}
        </For>
      </nav>
      <div class="dev-scm-checks__run">
        <div class="dev-scm-header__row">
          <div class="flex min-w-0 flex-1 flex-col">
            <Heading
              as="h2"
              size="subsection"
              data-scm-title=""
              ref={(element: HTMLElement) => (summaryHeading = element)}
            >
              {[
                summary().failing ? `${summary().failing} failing` : '',
                summary().passing ? `${summary().passing} passing` : '',
                summary().running ? `${summary().running} running` : '',
                summary().skipped ? `${summary().skipped} skipped` : '',
              ]
                .filter(Boolean)
                .join(', ') ||
                (checks.error ? 'Checks unavailable' : checks.loading ? 'Checks' : 'No checks')}
              <Show when={checks.loading && !checks.error}>
                <Spinner
                  size="inline"
                  class="ml-2 inline-block align-middle"
                  label="Loading checks"
                />
              </Show>
            </Heading>
            <span class="dev-scm-caption dev-scm-truncate" title={commit()?.headline}>
              On <span class="dev-scm-mono">{shortSha(sha())}</span>
              {commit() ? ` · ${commit()!.headline}` : ''}
              {timingCaption()}
            </span>
          </div>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Refresh checks"
            aria-label="Refresh checks"
            onClick={() => void refetch()}
          >
            <RefreshCw aria-hidden="true" />
          </ActionButton>
          <Show
            when={
              props.capabilities.rerunFailedJobs &&
              rerunnable().length > 0 &&
              sha() === props.pr.headSha
            }
          >
            <ActionButton
              type="button"
              variant="outline"
              busy={rerunning()}
              busyLabel="Re-running"
              disabled={rerunning()}
              onClick={() => void rerun()}
            >
              Re-run failed jobs
            </ActionButton>
          </Show>
        </div>
        <Show when={checks.error}>
          <StateMessage title="Checks could not be loaded" description={errorText(checks.error)} />
        </Show>
        <Show
          when={!checks.error && (!checks.loading || checks())}
          fallback={
            <Show when={!checks.error && checks.loading}>
              <LoadingSkeleton label="Loading checks" count={3} class="m-3" />
            </Show>
          }
        >
          <Show
            when={(checks() ?? []).length > 0}
            fallback={<StateMessage title="No checks ran on this commit" />}
          >
            <div class="dev-scm-rows" role="list" aria-label="Check runs">
              <For each={checks()}>
                {(check) => {
                  const tone = () => checkTone(check)
                  return (
                    <div
                      role="listitem"
                      class={cn('dev-scm-check', {
                        'dev-scm-check--selected': check.id === selected(),
                      })}
                    >
                      <StatusChip tone={tone().tone} label={tone().label} />
                      <span class="dev-scm-mono dev-scm-truncate" title={check.name}>
                        {check.name}
                      </span>
                      <span
                        class="dev-scm-caption dev-scm-truncate dev-scm-check__title"
                        title={check.title}
                      >
                        {check.title ?? ''}
                      </span>
                      <span class="dev-scm-caption">
                        {duration(check.startedAt, check.completedAt)}
                      </span>
                      <Show when={logged(check)}>
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          aria-pressed={check.id === selected() ? 'true' : 'false'}
                          aria-label={`${check.id === selected() ? 'Log below' : 'View log'} for ${check.name}`}
                          onClick={() => setSelected(check.id)}
                        >
                          {check.id === selected() ? 'Log below' : 'View log'}
                        </Button>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
        </Show>
        <Show when={loggedCheck()}>
          {(check) => (
            <section class="dev-scm-log" aria-label={`Log for ${check().name}`}>
              <div class="dev-scm-log__head">
                <span class="dev-scm-mono dev-scm-truncate flex-1">{check().name}</span>
                <Tabs value={mode()} onChange={(value) => setMode(value as 'failures' | 'full')}>
                  <TabsList appearance="segmented" aria-label="Log view">
                    <TabsTrigger appearance="segmented" value="failures">
                      Failures
                    </TabsTrigger>
                    <TabsTrigger appearance="segmented" value="full">
                      Full log
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!log() || shown().length === 0}
                  onClick={() => {
                    const generation = ++copyGeneration
                    void writeClipboardText(
                      shown()
                        .map((line) => line.text)
                        .join('\n')
                    ).then(
                      () => {
                        if (generation === copyGeneration)
                          notifySuccess('Log copied.', { key: 'scm-log-copy' })
                      },
                      () => {
                        if (generation === copyGeneration)
                          notifyError('Log could not be copied.', { key: 'scm-log-copy' })
                      }
                    )
                  }}
                >
                  Copy
                </Button>
              </div>
              {/* A region, not role="log": that reads every line aloud as a finished log lands.
                  ScrollArea takes focus: the macOS app and Safari cannot scroll it by key otherwise. */}
              <ScrollArea orientation="both" class="max-h-112" role="region" aria-label="Log lines">
                <div class="dev-scm-log__body">
                  <Show
                    when={!log.loading}
                    fallback={<LoadingSkeleton label="Loading the log" shape="lines" count={8} />}
                  >
                    <Show when={log.error}>
                      <Empty>
                        <EmptyDescription>{errorText(log.error)}</EmptyDescription>
                      </Empty>
                    </Show>
                    <Show when={log()?.truncated}>
                      <p class="dev-scm-caption px-3">Showing the end of a long log.</p>
                    </Show>
                    <Show when={log() && shown().length === 0}>
                      <p class="dev-scm-caption px-3">
                        {mode() === 'failures'
                          ? 'No failure lines found. Switch to Full log.'
                          : 'The log is empty.'}
                      </p>
                    </Show>
                    <For each={shown()}>
                      {(line) => (
                        <div
                          class={cn('dev-scm-log__line', {
                            'dev-scm-log__line--failure': line.failure,
                          })}
                        >
                          <span class="dev-scm-diff__num">{line.number}</span>
                          <span class="dev-scm-diff__code">{line.text}</span>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              </ScrollArea>
            </section>
          )}
        </Show>
      </div>
    </div>
  )
}
