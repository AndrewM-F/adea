/*
 * Compare agents and models on one task (adea#402). Loaded on first use. A new comparison is
 * previewed (candidates, the exact commit, cost unknown, what each runs as) before anything starts;
 * a comparison shows its candidates side by side from what the host reports, and each candidate is
 * opened, stopped, preferred or cleaned up on its own.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Empty, EmptyDescription, EmptyHeader } from '@adea-ai/ui/components/ui/empty'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@adea-ai/ui/components/ui/table'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { RefreshCw, X } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { DevRuntimeService } from '../platform'
import { createPoll } from '../polling'
import { readWorktreeBase, type WorktreeBase } from './model/agent-worktrees'
import type { AgentChoices, AgentTarget } from './model/agent-switch'
import { focusWasDropped } from '../focus-return'
import {
  candidateFailureLabel,
  cleanUpCandidate,
  launchComparison,
  MAX_COMPARISON_CANDIDATES,
  MIN_COMPARISON_CANDIDATES,
  planComparison,
  preferCandidate,
  readComparisonEvidence,
  stopCandidate,
  type CandidateEvidence,
  type CandidateStatus,
} from './model/comparison'
import type { ChatConversationModel } from './model/index'
import {
  sessionLineageStore,
  type ComparisonRecord,
  type SessionLineageStore,
} from './model/session-lineage'
import type { ChatConversation } from './model/types'

export type ComparisonDialogProps = Readonly<{
  conversation: ChatConversation
  /** What the task field starts with: the draft, else the conversation's last prompt. */
  initialBrief: string
  model: Pick<ChatConversationModel, 'create' | 'runs' | 'cancel' | 'attach' | 'archive'>
  runtime: DevRuntimeService
  choices: () => Promise<AgentChoices>
  journal?: SessionLineageStore
  /** Opens a candidate's session as a normal conversation. */
  onOpen: (conversation: ChatConversation) => void
  onClose: () => void
}>

type View =
  | Readonly<{ kind: 'list' }>
  | Readonly<{ kind: 'new' }>
  | Readonly<{ kind: 'view'; id: string }>

const HARNESS_DEFAULT = ''

export function ComparisonDialog(props: ComparisonDialogProps): JSX.Element {
  const journal = untrack(() => props.journal) ?? sessionLineageStore()
  const scope = untrack(() => props.conversation.scope)
  const sessionId = untrack(() => props.conversation.runtimeSessionId)
  const [version, setVersion] = createSignal(0)
  const unsubscribe = journal.subscribe(() => setVersion((value) => value + 1))
  const comparisons = createMemo(() => {
    void version()
    return journal.comparisonsFor(scope, sessionId)
  })
  const [view, setView] = createSignal<View>(
    untrack(comparisons).length > 0 ? { kind: 'list' } : { kind: 'new' }
  )
  const close = () => {
    unsubscribe()
    props.onClose()
  }
  const title = () =>
    view().kind === 'view' ? 'Comparison' : view().kind === 'new' ? 'Compare agents' : 'Comparisons'

  return (
    <ModalDialog
      open
      size="settings"
      onClose={close}
      title={title()}
      description="Run one task with several agents or models, each in its own worktree, and compare what they did."
      data-comparison-dialog=""
    >
      {/* The settings-sized shell bounds the dialog and leaves the scroll to its body. */}
      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4" data-comparison-body="">
        <Show when={view().kind === 'list'}>
          <ComparisonList
            comparisons={comparisons()}
            onOpen={(id) => setView({ kind: 'view', id })}
            onNew={() => setView({ kind: 'new' })}
          />
        </Show>
        <Show when={view().kind === 'new'}>
          <NewComparison
            {...props}
            journal={journal}
            onCancel={() => (comparisons().length > 0 ? setView({ kind: 'list' }) : close())}
            onLaunched={(id) => setView({ kind: 'view', id })}
          />
        </Show>
        <Show
          when={(() => {
            const current = view()
            return current.kind === 'view' ? current.id : undefined
          })()}
          keyed
        >
          {(id) => (
            <ComparisonView
              id={id}
              model={props.model}
              runtime={props.runtime}
              journal={journal}
              version={version()}
              onBack={() => setView({ kind: 'list' })}
              onOpen={(conversation) => {
                props.onOpen(conversation)
                close()
              }}
            />
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}

function ComparisonList(props: {
  comparisons: readonly ComparisonRecord[]
  onOpen: (id: string) => void
  onNew: () => void
}): JSX.Element {
  return (
    <div class="flex flex-col gap-3" data-comparison-list="">
      <ul class="flex flex-col gap-2" aria-label="Comparisons from this conversation">
        <For each={props.comparisons}>
          {(record) => (
            <li class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-col">
                <Text variant="label">
                  <span class="block truncate" title={record.title}>
                    {record.title || 'Untitled task'}
                  </span>
                </Text>
                <Text variant="caption" tone="muted">
                  {`${record.candidates.length} candidates · ${record.baseSha.slice(0, 12)} · ${new Date(record.createdAt).toLocaleString()}`}
                </Text>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => props.onOpen(record.id)}
              >
                Open
              </Button>
            </li>
          )}
        </For>
      </ul>
      <Button type="button" class="self-start" onClick={props.onNew}>
        New comparison
      </Button>
    </div>
  )
}

function NewComparison(
  props: ComparisonDialogProps &
    Readonly<{
      journal: SessionLineageStore
      onCancel: () => void
      onLaunched: (id: string) => void
    }>
): JSX.Element {
  const briefId = createUniqueId()
  const [choices, setChoices] = createSignal<AgentChoices>()
  const [base, setBase] = createSignal<WorktreeBase>()
  const [loadError, setLoadError] = createSignal<string>()
  const [brief, setBrief] = createSignal(untrack(() => props.initialBrief))
  const [candidates, setCandidates] = createSignal<readonly AgentTarget[]>([])
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'comparison-start-error' })
  // One id per reviewed comparison; a retry after a partial launch resumes the same one.
  const [comparisonId, setComparisonId] = createSignal(crypto.randomUUID())

  void Promise.all([
    untrack(() => props.choices()),
    untrack(() =>
      readWorktreeBase(props.runtime, props.conversation.scope, {
        projectId: props.conversation.projectId,
        worktreeId: props.conversation.worktreeId,
      })
    ),
  ]).then(
    ([loaded, read]) => {
      setChoices(loaded)
      setBase(read)
      // Two candidates to start with: the first two harnesses, or one harness's first two models.
      const [first, second] = loaded.harnesses
      const initial: AgentTarget[] = []
      if (first) initial.push({ installationId: first.installationId })
      if (second) initial.push({ installationId: second.installationId })
      else if (first?.models[0])
        initial.push({ installationId: first.installationId, modelId: first.models[0].id })
      setCandidates(initial)
    },
    (failure: unknown) =>
      setLoadError(
        failure instanceof Error
          ? failure.message
          : 'This worktree or its agents could not be read.'
      )
  )

  const plan = createMemo(() => {
    const loaded = choices()
    const read = base()
    if (!loaded || !read) return undefined
    return planComparison(
      {
        source: props.conversation,
        brief: brief(),
        candidates: candidates(),
        ...(read.headSha ? { baseSha: read.headSha } : {}),
        ...(read.dirtyEntries !== undefined ? { dirtyEntries: read.dirtyEntries } : {}),
      },
      loaded
    )
  })
  const update = (index: number, next: AgentTarget) => {
    setCandidates(candidates().map((entry, at) => (at === index ? next : entry)))
    setComparisonId(crypto.randomUUID())
  }

  let root: HTMLDivElement | undefined
  /**
   * The candidates as their pickers show them. The comparison starts with what the person sees:
   * a model picker that shows a model its row does not hold (a change event that never reached
   * the row) is taken at its word. On the omarchy device (Dec 18) a candidate whose picker showed
   * Haiku started Claude with no --model, and the run read "Harness default".
   */
  const shownCandidates = (loaded: AgentChoices): readonly AgentTarget[] =>
    candidates().map((candidate, index) => {
      const picker = root?.querySelector<HTMLSelectElement>(
        `[data-comparison-candidate="${index}"] select[data-comparison-model]`
      )
      const shown = picker?.value
      if (shown === undefined || shown === (candidate.modelId ?? HARNESS_DEFAULT)) return candidate
      const harness = loaded.harnesses.find(
        (entry) => entry.installationId === candidate.installationId
      )
      if (shown !== HARNESS_DEFAULT && !harness?.models.some((model) => model.id === shown))
        return candidate
      console.warn(
        `[compare] candidate ${index + 1} picker shows ${shown || 'Harness default'} but its row held ${candidate.modelId ?? 'Harness default'}; starting what the picker shows`
      )
      const { modelId: _held, ...rest } = candidate
      return shown === HARNESS_DEFAULT ? rest : { ...rest, modelId: shown }
    })

  const launch = async () => {
    const loaded = choices()
    const read = base()
    if (!loaded || !read || busy()) return
    const shown = shownCandidates(loaded)
    let id = comparisonId()
    // Read back from the pickers: a different set of candidates is a different comparison.
    if (shown.some((candidate, index) => candidate !== candidates()[index])) {
      id = crypto.randomUUID()
      setCandidates(shown)
      setComparisonId(id)
    }
    const current = planComparison(
      {
        source: props.conversation,
        brief: brief(),
        candidates: shown,
        ...(read.headSha ? { baseSha: read.headSha } : {}),
        ...(read.dirtyEntries !== undefined ? { dirtyEntries: read.dirtyEntries } : {}),
      },
      loaded
    )
    if (!current.ok) return
    setBusy(true)
    setError(undefined)
    try {
      const record = await launchComparison(
        { model: props.model, runtime: props.runtime, journal: props.journal, choices: loaded },
        props.conversation,
        current,
        id
      )
      props.onLaunched(record.id)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The comparison could not start.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      class="flex flex-col gap-4"
      data-comparison-new=""
      ref={(element: HTMLDivElement) => (root = element)}
    >
      <div class="flex flex-col gap-2">
        <Label for={briefId}>Task</Label>
        <Textarea
          id={briefId}
          rows={4}
          value={brief()}
          placeholder="What every candidate is asked to do"
          data-comparison-brief=""
          onInput={(event) => {
            setBrief(event.currentTarget.value)
            setComparisonId(crypto.randomUUID())
          }}
        />
      </div>
      <Show
        when={choices()}
        fallback={
          <Show
            when={loadError()}
            fallback={<LoadingSkeleton label="Reading the agents on this machine" />}
          >
            {(message) => (
              <Empty>
                <EmptyHeader>
                  <EmptyDescription>{message()}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </Show>
        }
      >
        {(loaded) => (
          <section class="flex flex-col gap-2" aria-label="Candidates">
            <For each={candidates()} keyed={false}>
              {(candidate, index) => {
                const harness = () =>
                  loaded().harnesses.find(
                    (entry) => entry.installationId === candidate().installationId
                  )
                return (
                  <div class="flex items-end gap-2" data-comparison-candidate={index}>
                    <div class="flex min-w-0 flex-1 flex-col gap-1">
                      <Text variant="caption" tone="muted">{`Candidate ${index + 1}`}</Text>
                      <NativeSelect
                        aria-label={`Candidate ${index + 1} agent`}
                        value={candidate().installationId}
                        options={loaded().harnesses.map((entry) => ({
                          value: entry.installationId,
                          label: entry.name,
                        }))}
                        onChange={(event) =>
                          update(index, { installationId: event.currentTarget.value })
                        }
                      />
                    </div>
                    <div class="flex min-w-0 flex-1 flex-col gap-1">
                      <NativeSelect
                        aria-label={`Candidate ${index + 1} model`}
                        data-comparison-model=""
                        value={candidate().modelId ?? HARNESS_DEFAULT}
                        options={[
                          { value: HARNESS_DEFAULT, label: 'Harness default' },
                          ...(harness()?.models ?? []).map((entry) => ({
                            value: entry.id,
                            label: entry.displayName,
                          })),
                        ]}
                        onChange={(event) =>
                          update(index, {
                            installationId: candidate().installationId,
                            ...(event.currentTarget.value !== HARNESS_DEFAULT
                              ? { modelId: event.currentTarget.value }
                              : {}),
                          })
                        }
                      />
                    </div>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove candidate ${index + 1}`}
                      tooltip="Remove this candidate"
                      disabled={candidates().length <= MIN_COMPARISON_CANDIDATES}
                      onClick={() => {
                        setCandidates(candidates().filter((_, at) => at !== index))
                        setComparisonId(crypto.randomUUID())
                      }}
                    >
                      <X />
                    </ActionButton>
                  </div>
                )
              }}
            </For>
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="self-start"
              disabled={
                candidates().length >= MAX_COMPARISON_CANDIDATES || loaded().harnesses.length === 0
              }
              onClick={() => {
                setCandidates([
                  ...candidates(),
                  { installationId: loaded().harnesses[0]!.installationId },
                ])
                setComparisonId(crypto.randomUUID())
              }}
            >
              Add candidate
            </Button>
          </section>
        )}
      </Show>
      <Show when={plan()}>
        {(current) => (
          <section aria-label="Before it starts" data-comparison-preview="">
            <Show
              when={current().ok ? current() : undefined}
              fallback={
                <ul class="flex list-disc flex-col gap-1 ps-5" data-comparison-problems="">
                  <For
                    each={
                      current().ok ? [] : (current() as { problems: readonly string[] }).problems
                    }
                  >
                    {(problem) => (
                      <li>
                        <Text variant="caption" tone="muted">
                          {problem}
                        </Text>
                      </li>
                    )}
                  </For>
                </ul>
              }
            >
              {(ok) => (
                <ul class="flex list-disc flex-col gap-1 ps-5">
                  <For each={(ok() as { notes: readonly string[] }).notes}>
                    {(note) => (
                      <li>
                        <Text variant="caption">{note}</Text>
                      </li>
                    )}
                  </For>
                </ul>
              )}
            </Show>
          </section>
        )}
      </Show>
      <div class="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={!plan()?.ok || busy()}
          data-comparison-launch=""
          onClick={() => void launch()}
        >
          <Show when={busy()}>
            <Spinner size="inline" label={false} />
          </Show>
          {candidates().length > 0 ? `Start ${candidates().length} candidates` : 'Start'}
        </Button>
      </div>
    </div>
  )
}

const STATUS_TONES: Readonly<
  Record<CandidateStatus, 'neutral' | 'pending' | 'success' | 'warning' | 'danger'>
> = {
  pending: 'neutral',
  failed: 'danger',
  starting: 'pending',
  working: 'pending',
  needs_input: 'warning',
  idle: 'success',
  completed: 'success',
  stopped: 'neutral',
  agent_failed: 'danger',
  unavailable: 'warning',
  cleaned: 'neutral',
}

function elapsed(ms: number | undefined): string {
  if (ms === undefined) return 'Not reported'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function tokens(evidence: CandidateEvidence): string {
  const usage = evidence.usage
  if (!usage) return 'Not reported'
  const input = usage.breakdown?.input
  const output = usage.breakdown?.output
  if (input !== undefined || output !== undefined)
    return `${(input ?? 0).toLocaleString()} in · ${(output ?? 0).toLocaleString()} out`
  return usage.used !== undefined ? `${usage.used.toLocaleString()} in context` : 'Not reported'
}

function cost(evidence: CandidateEvidence): string {
  const reported = evidence.usage?.cost
  return reported ? `${reported.amount} ${reported.currency} (provider-reported)` : 'Unknown'
}

function changedPaths(evidence: CandidateEvidence): string {
  const paths = evidence.changedPaths ?? []
  return `${paths.slice(0, 3).join(', ')}${paths.length > 3 || evidence.morePaths ? '…' : ''}`
}

function diff(evidence: CandidateEvidence): string {
  const summary = evidence.diff
  if (evidence.status === 'cleaned') return '—'
  if (!summary) return evidence.candidate.worktreeId ? 'Not read' : '—'
  // The diff counts tracked files only: a new file the agent wrote is untracked until it is added.
  const untracked = evidence.untrackedFiles ?? 0
  const files = summary.filesChanged + untracked
  return `${files}${evidence.morePaths && untracked > 0 ? '+' : ''} ${files === 1 ? 'file' : 'files'} · +${summary.added} −${summary.removed}${untracked > 0 ? ` (${untracked} untracked)` : ''}`
}

function tests(evidence: CandidateEvidence): string {
  const reported = evidence.tests
  if (!reported) return 'Not reported'
  const counts = [
    reported.passed !== undefined ? `${reported.passed} passed` : undefined,
    reported.failed !== undefined ? `${reported.failed} failed` : undefined,
  ].filter(Boolean)
  return counts.length > 0 ? `${reported.status} (${counts.join(', ')})` : reported.status
}

/** How often an open comparison with a candidate still on its way is read again. */
const COMPARISON_LIVE_MS = 3_000
const LIVE_STATUSES: ReadonlySet<CandidateStatus> = new Set(['starting', 'working', 'needs_input'])

/** Whether any candidate may still change on its own, so the table keeps reading. */
function comparisonLive(evidence: readonly CandidateEvidence[] | undefined): boolean {
  return evidence?.some((item) => LIVE_STATUSES.has(item.status)) ?? false
}

// A candidate's buttons are off while one of them works and leave once it is done, which puts the
// focus on the dialog itself: it goes back to that candidate.
const focusCandidate = (index: number) =>
  setTimeout(() => {
    if (!focusWasDropped() && !document.activeElement?.matches('[role="dialog"]')) return
    const usable = 'button:not(:disabled)'
    const button =
      document.querySelector<HTMLElement>(`[data-comparison-row="${index}"] ${usable}`) ??
      document.querySelector<HTMLElement>(`[data-comparison-view] ${usable}`)
    button?.focus()
  }, 0)

function ComparisonView(props: {
  id: string
  model: ComparisonDialogProps['model']
  runtime: DevRuntimeService
  journal: SessionLineageStore
  version: number
  onBack: () => void
  onOpen: (conversation: ChatConversation) => void
}): JSX.Element {
  const record = createMemo(() => {
    void props.version
    return props.journal.comparison(props.id)
  })
  const [evidence, setEvidence] = createSignal<readonly CandidateEvidence[]>()
  const [reading, setReading] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'comparison-action-error' })
  const [cleanup, setCleanup] = createSignal<number>()
  const [discard, setDiscard] = createSignal(false)
  const [pending, setPending] = createSignal<string>()

  const refresh = async () => {
    const current = record()
    if (!current || reading()) return
    setReading(true)
    try {
      setEvidence(
        await readComparisonEvidence({ model: props.model, runtime: props.runtime }, current)
      )
    } finally {
      setReading(false)
    }
  }
  // A candidate gets on by itself, out of sight of a screen reader: say it as its status changes.
  const [announcement, setAnnouncement] = createSignal('')
  createEffect(evidence, (items, before) => {
    const moved = items?.filter((item) => {
      const last = before?.find(({ candidate }) => candidate.index === item.candidate.index)
      return last !== undefined && last.status !== item.status
    })
    if (moved?.length)
      setAnnouncement(
        moved
          .map(
            ({ candidate, statusLabel }) =>
              `Candidate ${candidate.index + 1}, ${candidate.agent.harness}: ${statusLabel}`
          )
          .join('. ')
      )
  })
  // The first read starts once the view is mounted: a signal written while the component body
  // runs is a write in an owned scope, which Solid 2 refuses, and the table stayed on its skeleton.
  onSettled(() => void refresh())
  // While a candidate is still on its way (starting, working, waiting for approval) the table is
  // read again on its own, so its rows follow the agents: the omarchy re-run (Dec 18) saw every
  // row stay at "Starting · 0s" until Refresh. Once every candidate settled, reading stops.
  createPoll(
    () => (reading() ? undefined : refresh()),
    () => (comparisonLive(evidence()) ? COMPARISON_LIVE_MS : false),
    { immediate: false }
  )

  const act = async (action: string, index: number, run: () => Promise<void>) => {
    setPending(`${action}:${index}`)
    setNotice(undefined)
    try {
      await run()
    } catch (failure) {
      setNotice(failure instanceof Error ? failure.message : 'That did not work.')
    } finally {
      setPending(undefined)
      await refresh()
      focusCandidate(index)
    }
  }

  const cleanUp = (item: CandidateEvidence) =>
    act('cleanup', item.candidate.index, async () => {
      const current = record()
      if (!current) return
      await cleanUpCandidate(
        { model: props.model, runtime: props.runtime, journal: props.journal },
        current,
        item.candidate,
        {
          confirmedChanges: item.dirty ? (item.changedPaths ?? []) : undefined,
          confirmedUnread: item.dirty === undefined && discard(),
        }
      )
      setCleanup(undefined)
      setDiscard(false)
    })

  return (
    <Show
      when={record()}
      fallback={<Text variant="body">This comparison is no longer on this device.</Text>}
    >
      {(current) => (
        <div class="flex flex-col gap-3" data-comparison-view={current().id}>
          <p role="status" class="sr-only">
            {announcement()}
          </p>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 flex-1 basis-48 flex-col">
              <Text variant="label">
                <span class="block truncate" title={current().title}>
                  {current().title || 'Untitled task'}
                </span>
              </Text>
              <Text variant="caption" tone="muted">
                {`Started from ${current().baseSha.slice(0, 12)} · ${new Date(current().createdAt).toLocaleString()}`}
              </Text>
            </div>
            <div class="flex items-center gap-1">
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh"
                tooltip="Read every candidate again"
                disabled={reading()}
                onClick={() => void refresh()}
              >
                <RefreshCw />
              </ActionButton>
              <Button type="button" variant="outline" size="sm" onClick={props.onBack}>
                All comparisons
              </Button>
            </div>
          </div>
          <Show when={evidence()} fallback={<LoadingSkeleton label="Reading the candidates" />}>
            {(items) => (
              <Table data-comparison-table="">
                <TableHeader>
                  <TableRow>
                    <TableHead>Candidate</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Time</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead>Cost</TableHead>
                    <TableHead>Changes</TableHead>
                    <TableHead>Tests</TableHead>
                    <TableHead>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {/* Keyed: the table is read again every few seconds while a candidate works, and a new row
                      would drop the focus on its buttons. */}
                  <For each={items()} keyed={(item) => item.candidate.index}>
                    {(item) => (
                      <TableRow data-comparison-row={item().candidate.index}>
                        <TableCell>
                          <div class="flex min-w-48 max-w-64 flex-col">
                            <div class="flex items-center gap-2">
                              <Text variant="label" class="min-w-0">
                                <span class="block truncate" title={item().candidate.agent.harness}>
                                  {item().candidate.agent.harness}
                                </span>
                              </Text>
                              <Show when={current().preferredIndex === item().candidate.index}>
                                <Badge variant="success">Preferred</Badge>
                              </Show>
                            </div>
                            <Text variant="caption" tone="muted">
                              <span class="block truncate" title={item().model}>
                                {item().model ?? 'Harness default'}
                              </span>
                            </Text>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div class="flex flex-col gap-1">
                            <StatusChip
                              tone={STATUS_TONES[item().status]}
                              label={item().statusLabel}
                              data-comparison-status={item().status}
                            />
                            <Show
                              when={candidateFailureLabel(item().candidate) ?? item().readError}
                            >
                              {(reason) => (
                                <Text variant="caption" tone="muted">
                                  {reason()}
                                </Text>
                              )}
                            </Show>
                          </div>
                        </TableCell>
                        <TableCell>{elapsed(item().elapsedMs)}</TableCell>
                        <TableCell>{tokens(item())}</TableCell>
                        <TableCell>{cost(item())}</TableCell>
                        <TableCell>
                          <div class="flex min-w-48 max-w-64 flex-col wrap-anywhere">
                            <Text variant="caption">{diff(item())}</Text>
                            <Show when={item().changedPaths?.length}>
                              <Text variant="caption" tone="muted">
                                <span class="block truncate" title={changedPaths(item())}>
                                  {changedPaths(item())}
                                </span>
                              </Text>
                            </Show>
                          </div>
                        </TableCell>
                        <TableCell>{tests(item())}</TableCell>
                        <TableCell>
                          <div class="flex flex-wrap gap-1">
                            <Show
                              when={
                                item().candidate.cleanedAt === undefined
                                  ? item().candidate.runtimeSessionId
                                  : undefined
                              }
                            >
                              {(id) => (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={pending() !== undefined}
                                  onClick={() =>
                                    void act('open', item().candidate.index, async () =>
                                      props.onOpen(await props.model.attach(id()))
                                    )
                                  }
                                >
                                  Open
                                </Button>
                              )}
                            </Show>
                            <Show
                              when={
                                item().status === 'working' ||
                                item().status === 'starting' ||
                                item().status === 'needs_input' ||
                                item().status === 'idle'
                              }
                            >
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                data-comparison-stop={item().candidate.index}
                                disabled={pending() !== undefined}
                                onClick={() =>
                                  void act('stop', item().candidate.index, () =>
                                    stopCandidate(
                                      { model: props.model, runtime: props.runtime },
                                      current(),
                                      item().candidate
                                    )
                                  )
                                }
                              >
                                Stop
                              </Button>
                            </Show>
                            <Show
                              when={
                                item().candidate.state === 'launched' &&
                                item().candidate.cleanedAt === undefined
                              }
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-comparison-prefer={item().candidate.index}
                                onClick={() =>
                                  preferCandidate(
                                    props.journal,
                                    current(),
                                    current().preferredIndex === item().candidate.index
                                      ? undefined
                                      : item().candidate.index
                                  )
                                }
                              >
                                {current().preferredIndex === item().candidate.index
                                  ? 'Unprefer'
                                  : 'Prefer'}
                              </Button>
                            </Show>
                            <Show
                              when={
                                item().candidate.worktreeId &&
                                item().candidate.cleanedAt === undefined &&
                                current().preferredIndex !== item().candidate.index
                              }
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-comparison-cleanup={item().candidate.index}
                                disabled={pending() !== undefined}
                                onClick={() => {
                                  setCleanup(item().candidate.index)
                                  setDiscard(false)
                                }}
                              >
                                Clean up…
                              </Button>
                            </Show>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </For>
                </TableBody>
              </Table>
            )}
          </Show>
          <Show
            when={(() => {
              const index = cleanup()
              return index === undefined
                ? undefined
                : evidence()?.find((item) => item.candidate.index === index)
            })()}
          >
            {(item) => (
              <section
                class="flex flex-col gap-1"
                aria-label={`Clean up ${item().candidate.agent.harness}`}
                data-comparison-cleanup-preview=""
              >
                <Text variant="label">{`Clean up ${item().candidate.agent.harness}`}</Text>
                <div>
                  <div class="flex flex-col gap-2">
                    <Text variant="caption">
                      {`Ends its agent and removes its session and its worktree. Its branch${item().candidate.branchName ? ` ${item().candidate.branchName}` : ''} stays, with any commits on it. Other candidates are not touched.`}
                    </Text>
                    <Show when={item().dirty ? item().changedPaths : undefined}>
                      {(paths) => (
                        <div class="flex flex-col gap-1" data-comparison-cleanup-changes="">
                          <Text variant="caption">
                            {`Uncommitted changes (a copy is saved before the worktree goes):`}
                          </Text>
                          <ul class="flex list-disc flex-col ps-5 wrap-anywhere">
                            <For each={paths()}>
                              {(path) => (
                                <li>
                                  <Text variant="caption" tone="muted">
                                    {path}
                                  </Text>
                                </li>
                              )}
                            </For>
                            <Show when={item().morePaths}>
                              <li>
                                <Text variant="caption" tone="muted">
                                  And more
                                </Text>
                              </li>
                            </Show>
                          </ul>
                        </div>
                      )}
                    </Show>
                    <Show when={item().dirty !== false}>
                      <Checkbox
                        checked={discard()}
                        onChange={(checked: boolean) => setDiscard(checked)}
                        label={
                          item().dirty
                            ? `Remove the worktree with ${item().changedPaths?.length ?? 0}${item().morePaths ? '+' : ''} uncommitted changes`
                            : 'Its changes could not be read. Remove the worktree with whatever is uncommitted'
                        }
                        data-comparison-discard=""
                      />
                    </Show>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setCleanup(undefined)
                          focusCandidate(item().candidate.index)
                        }}
                      >
                        Keep it
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        data-comparison-cleanup-confirm=""
                        disabled={pending() !== undefined || (item().dirty !== false && !discard())}
                        onClick={() => void cleanUp(item())}
                      >
                        <Show when={pending()?.startsWith('cleanup:')}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Clean up
                      </Button>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
