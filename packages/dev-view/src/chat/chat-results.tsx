import { createMemo, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { TraceDetail, TraceLine, type TraceStatus } from '@adea-ai/ui/components/ui/trace'
import { formatDuration } from '@adea-ai/ui/components/composites/reasoning'
import { Checkpoint } from '@adea-ai/ui/components/composites/checkpoint'
import { FileTree } from '@adea-ai/ui/components/composites/file-tree'
import { Plan, type PlanStepStatus } from '@adea-ai/ui/components/composites/plan'
import { StackTrace } from '@adea-ai/ui/components/composites/stack-trace'
import {
  TASK_ITEM_STATUS_LABELS,
  TaskItemList,
  TaskItemRow,
  type TaskItemStatus,
} from '@adea-ai/ui/components/composites/task'
import { Terminal, type TerminalStatus } from '@adea-ai/ui/components/composites/terminal'
import {
  TestResults,
  type TestCase,
  type TestCaseStatus,
  type TestSuite,
} from '@adea-ai/ui/components/composites/test-results'
import { writeClipboardText } from '@adea-ai/ui/lib/clipboard'

import { createLineOpen } from './chat-calls'
import { CHECKPOINT_RESTORE_CONSEQUENCE } from './model/checkpoint-restore'
import type { ChatTurnResult } from './model/turns'
import {
  stackText,
  type ChatFilesResult,
  type ChatPlanResult,
  type ChatResult,
  type ChatResultFailure,
  type ChatResultStatus,
  type ChatTaskResult,
  type ChatTerminalResult,
  type ChatTestRunResult,
  type ChatWorkStatus,
} from './model/results'
import { terminalSgrText } from './model/terminal-style'
import { terminalEnding } from './model/work-view'
import { cachedByObject, cachedByObjectLive } from './chat-render-projections'

const RESULT_KINDS: Record<ChatResult['type'], string> = {
  checkpoint: 'checkpoint.observed',
  terminal: 'terminal.output',
  test_run: 'test_run.observed',
  failure: 'failure.observed',
  files: 'files.changed',
  plan: 'plan.observed',
  task: 'task.observed',
}

/**
 * Marks and words are the producer's last word, not a fact about now: a status that
 * says work is under way animates only while the session is working, and after that
 * the line says "not finished". `unknown` and statuses with no mark make no claim.
 */
const workStatus = (status: ChatWorkStatus, live: boolean): TraceStatus | undefined => {
  switch (status) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'error'
    case 'cancelled':
      return 'cancelled'
    case 'pending':
      return live ? 'pending' : undefined
    case 'in_progress':
      return live ? 'running' : undefined
    default:
      return undefined
  }
}

const runStatus = (status: ChatResultStatus, live: boolean): TraceStatus | undefined => {
  switch (status) {
    case 'passed':
      return 'success'
    case 'failed':
      return 'error'
    case 'cancelled':
      return 'cancelled'
    case 'pending':
      return live ? 'pending' : undefined
    case 'running':
      return live ? 'running' : undefined
    default:
      return undefined
  }
}

const stoppedWord = (status: ChatResultStatus | ChatWorkStatus, live: boolean) =>
  !live && (status === 'running' || status === 'in_progress') ? 'not finished' : undefined

/** `2026-10-14T10:00:00.000Z` → `2026-10-14 10:00 UTC`: the same clock for everyone. */
function utcTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const text = date.toISOString()
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`
}

type ChatCheckpointResult = Extract<ChatResult, { type: 'checkpoint' }>

const utcTimeFor = cachedByObject((checkpoint: ChatCheckpointResult) =>
  utcTime(checkpoint.createdAt)
)
const checkpointLabelFor = cachedByObject((checkpoint: ChatCheckpointResult) => checkpoint.name)
const stackTextFor = cachedByObject((failure: ChatResultFailure) => stackText(failure))
const failureDescriptionFor = cachedByObject((failure: ChatResultFailure) => {
  const message = failure.message
  const lineEnd = message.indexOf('\n')
  return (lineEnd === -1 ? message : message.slice(0, lineEnd)).slice(0, 120)
})
const terminalEndingFor = cachedByObject((terminal: ChatTerminalResult) => terminalEnding(terminal))
const terminalTitleFor = cachedByObject(
  (terminal: ChatTerminalResult) => terminal.command ?? 'Terminal output'
)
const terminalNotesFor = cachedByObject((terminal: ChatTerminalResult) => ({
  cut: terminal.cut,
  interleaved: terminal.streams.includes('stdout') && terminal.streams.includes('stderr'),
}))
const terminalTraceStatusFor = cachedByObjectLive(
  (terminal: ChatTerminalResult, live: boolean): TraceStatus | undefined => {
    switch (terminal.status) {
      case 'succeeded':
        return 'success'
      case 'failed': {
        const ending = terminalEndingFor(terminal)
        return ending === undefined ? 'error' : ending.type === 'answer' ? 'success' : undefined
      }
      case 'cancelled':
        return 'cancelled'
      case 'running':
        return live ? 'running' : undefined
      default:
        return undefined
    }
  }
)
const terminalStateFor = cachedByObjectLive(
  (terminal: ChatTerminalResult, live: boolean): TerminalStatus | undefined => {
    if (terminal.status === 'running') return live ? { state: 'running' } : undefined
    if (terminal.status === 'cancelled') return { state: 'cancelled' }
    return terminal.exitCode === undefined || terminalEndingFor(terminal) !== undefined
      ? undefined
      : { state: 'exited', code: terminal.exitCode }
  }
)
const terminalMetaFor = cachedByObjectLive(
  (terminal: ChatTerminalResult, live: boolean): string | undefined => {
    const ending = terminalEndingFor(terminal)
    return (
      [
        terminal.status === 'running' && !live ? 'not finished' : undefined,
        ending?.words,
        terminal.durationMs !== undefined ? formatDuration(terminal.durationMs / 1000) : undefined,
      ]
        .filter(Boolean)
        .join(' · ') || undefined
    )
  }
)

function FailureBlock(props: { failure: ChatResultFailure }): JSX.Element {
  const stack = () => stackTextFor(props.failure)
  return (
    <TraceDetail data-result-failure={props.failure.failureId}>
      <Show when={props.failure.name}>
        {(name) => <strong class="wrap-anywhere">{name()}</strong>}
      </Show>
      <p class="m-0 whitespace-pre-wrap break-words">{props.failure.message}</p>
      <Show when={stack()}>{(text) => <StackTrace text={text()} />}</Show>
    </TraceDetail>
  )
}

function TerminalResult(props: {
  terminal: ChatTerminalResult
  live: boolean
  common: Record<string, string>
}): JSX.Element {
  const terminal = createMemo(() => props.terminal)
  const live = createMemo(() => props.live)
  const status = () => terminalTraceStatusFor(terminal(), live())
  // Only a reported exit code is a terminal status; a command that "succeeded" with
  // no code makes the shared terminal say nothing about how it ended.
  const terminalStatus = () => terminalStateFor(terminal(), live())
  const line = createLineOpen(() => false)
  const meta = () => terminalMetaFor(terminal(), live())
  const title = () => terminalTitleFor(terminal())
  const notes = () => terminalNotesFor(terminal())
  return (
    <TraceLine
      {...props.common}
      title={title()}
      status={status()}
      meta={meta()}
      open={line.open()}
      onOpenChange={line.set}
    >
      {() => {
        let lastTerminal: ChatTerminalResult | undefined
        let lastOutput: string | undefined
        const output = createMemo(() => {
          const current = terminal()
          if (current === lastTerminal) return lastOutput!
          lastTerminal = current
          lastOutput = terminalSgrText(current.text, current.spans)
          return lastOutput
        })
        return (
          <>
            <Terminal
              output={output()}
              status={terminalStatus()}
              size="sm"
              wrap
              // The shared terminal copies the string it draws, colour codes included.
              // The colour lives in the rendering only, so a copy is replaced at once by
              // the plain text the reader sees. `unknown`: the prop's type also takes the
              // element's own clipboard handler, though the terminal calls it with a boolean.
              onCopy={(copied: unknown) => {
                if (copied === true && output() !== terminal().text)
                  void writeClipboardText(terminal().text).catch(() => undefined)
              }}
            />
            <Show when={notes().cut}>
              <TraceDetail>Later output is not shown.</TraceDetail>
            </Show>
            <Show when={notes().interleaved}>
              <TraceDetail>Standard output and error are interleaved.</TraceDetail>
            </Show>
          </>
        )
      }}
    </TraceLine>
  )
}

const TEST_STATUS: Partial<Record<ChatResultStatus, TestCaseStatus>> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  running: 'running',
  pending: 'pending',
}

/**
 * The producer's tests grouped under the suites they name. A test that names no suite,
 * or one this report does not list, is shown under a plain "Tests" group rather than
 * dropped; a failure is attached to the test that names it.
 */
function testSuites(run: ChatTestRunResult, live: boolean): readonly TestSuite[] {
  const failures = new Map(run.failures.map((failure) => [failure.failureId, failure]))
  const attach = (test: ChatTestRunResult['tests'][number], failureIds?: readonly string[]) => {
    const linked: ChatResultFailure[] = []
    if (failureIds !== undefined) {
      for (const id of failureIds) {
        const failure = failures.get(id)
        if (failure !== undefined) linked.push(failure)
      }
    }
    let stack: string | undefined
    if (linked.length > 0) {
      const texts: string[] = []
      for (const failure of linked) {
        const text = stackTextFor(failure)
        if (text !== undefined) texts.push(text)
      }
      stack = texts.join('\n') || undefined
    }
    return {
      id: test.testId,
      name: test.name,
      // A test reported as running or pending is the producer's last word; once the
      // session is no longer live it is listed without a claim about now.
      ...(TEST_STATUS[test.status] !== undefined &&
      (live || (test.status !== 'running' && test.status !== 'pending'))
        ? { status: TEST_STATUS[test.status] }
        : {}),
      ...(test.durationMs !== undefined ? { durationMs: test.durationMs } : {}),
      ...(linked.length > 0
        ? {
            message: linked.map((failure) => failure.message).join('\n\n'),
            stack,
          }
        : {}),
    } satisfies TestCase
  }
  const listed = new Set(run.suites.map((suite) => suite.suiteId))
  const bySuite = new Map<string | undefined, TestCase[]>()
  for (const test of run.tests) {
    const key = test.suiteId !== undefined && listed.has(test.suiteId) ? test.suiteId : undefined
    let group = bySuite.get(key)
    if (group === undefined) {
      group = []
      bySuite.set(key, group)
    }
    group.push(attach(test, test.failureIds))
  }
  const suites: TestSuite[] = run.suites.map((suite) => ({
    id: suite.suiteId,
    name: suite.name,
    ...(suite.durationMs !== undefined ? { durationMs: suite.durationMs } : {}),
    tests: bySuite.get(suite.suiteId) ?? [],
  }))
  const rest = bySuite.get(undefined)
  return rest === undefined ? suites : [...suites, { id: 'unsuited', name: 'Tests', tests: rest }]
}

const SUITE_WORDS: Partial<Record<ChatResultStatus, string>> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  cancelled: 'cancelled',
}

/** What the producer said about each suite, apart from the tests it happens to list. */
function suiteStatusWord(status: ChatResultStatus, live: boolean): string | undefined {
  if (status === 'running' || status === 'pending') return live ? status : 'not finished'
  return SUITE_WORDS[status]
}

type ReportedSuite = Readonly<{ suiteId: string; name: string; word: string }>

function reportedSuites(run: ChatTestRunResult, live: boolean): readonly ReportedSuite[] {
  const reported: ReportedSuite[] = []
  for (const suite of run.suites) {
    const word = suiteStatusWord(suite.status, live)
    if (word !== undefined) reported.push({ suiteId: suite.suiteId, name: suite.name, word })
  }
  return reported
}

/** A failure no test names still has to be read. */
function unattachedFailures(run: ChatTestRunResult): readonly ChatResultFailure[] {
  const named = new Set<string>()
  for (const test of run.tests) {
    const ids = test.failureIds
    if (ids !== undefined) for (const id of ids) named.add(id)
  }
  return run.failures.filter((failure) => !named.has(failure.failureId))
}

function TestRunResult(props: {
  run: ChatTestRunResult
  live: boolean
  common: Record<string, string>
  open?: boolean
}): JSX.Element {
  const line = createLineOpen(() => props.open === true)
  const run = createMemo(() => props.run)
  const live = createMemo(() => props.live)
  return (
    <TraceLine
      {...props.common}
      title="Test run"
      status={runStatus(run().status, live())}
      meta={stoppedWord(run().status, live())}
      open={line.open()}
      onOpenChange={line.set}
    >
      {() => {
        let suitesRun: ChatTestRunResult | undefined
        let suitesLive = false
        let suitesValue: readonly TestSuite[] = []
        const suites = createMemo(() => {
          const currentRun = run()
          const currentLive = live()
          if (currentRun === suitesRun && currentLive === suitesLive) return suitesValue
          suitesRun = currentRun
          suitesLive = currentLive
          suitesValue = testSuites(currentRun, currentLive)
          return suitesValue
        })
        let reportedRun: ChatTestRunResult | undefined
        let reportedLive = false
        let reportedValue: readonly ReportedSuite[] = []
        const reported = createMemo(() => {
          const currentRun = run()
          const currentLive = live()
          if (currentRun === reportedRun && currentLive === reportedLive) return reportedValue
          reportedRun = currentRun
          reportedLive = currentLive
          reportedValue = reportedSuites(currentRun, currentLive)
          return reportedValue
        })
        let unattachedRun: ChatTestRunResult | undefined
        let unattachedValue: readonly ChatResultFailure[] = []
        const unattached = createMemo(() => {
          const currentRun = run()
          if (currentRun === unattachedRun) return unattachedValue
          unattachedRun = currentRun
          unattachedValue = unattachedFailures(currentRun)
          return unattachedValue
        })
        return (
          <>
            <TestResults
              suites={suites()}
              summary={run().summary}
              running={live() && run().status === 'running'}
            />
            <Show when={reported().length > 0}>
              <TraceDetail data-suite-status="">
                <p class="m-0">Suite status as the producer reported it:</p>
                <ul class="m-0 list-none p-0">
                  <For each={reported()}>
                    {(suite) => (
                      <li class="wrap-anywhere" data-suite-id={suite.suiteId}>
                        {suite.name}: {suite.word}
                      </li>
                    )}
                  </For>
                </ul>
              </TraceDetail>
            </Show>
            <For each={unattached()}>{(failure) => <FailureBlock failure={failure} />}</For>
            <Show when={run().complete === false}>
              <TraceDetail>The producer marked this report incomplete.</TraceDetail>
            </Show>
          </>
        )
      }}
    </TraceLine>
  )
}

const filesSummaryFor = cachedByObject((files: ChatFilesResult) => {
  const listed = files.files.length
  const summary = files.summary
  // A total, an addition count and a deletion count are the producer's claims: each is
  // drawn only if it was sent, and the length of the list is never presented as a total.
  const count =
    summary?.files !== undefined
      ? `${summary.files} ${summary.files === 1 ? 'file' : 'files'}${
          listed < summary.files ? ` (${listed} listed)` : ''
        }`
      : files.complete === true
        ? `${listed} ${listed === 1 ? 'file' : 'files'}`
        : `${listed} listed`
  const lines = [
    summary?.additions !== undefined ? `+${summary.additions}` : undefined,
    summary?.deletions !== undefined ? `−${summary.deletions}` : undefined,
  ].filter(Boolean)
  const description = lines.length > 0 ? `${count} · ${lines.join(' ')}` : count
  const partial =
    files.complete === false || (summary?.files !== undefined && listed < summary.files)
  const unstated = files.complete === undefined && summary?.files === undefined
  return { description, partial, unstated }
})

function mappedFiles(files: ChatFilesResult) {
  return files.files.map((file) => ({
    path: file.path,
    // `copied` and `untracked` have no mark in the shared tree; the file is
    // listed and nothing more is said about it.
    ...(file.change === 'added' ||
    file.change === 'modified' ||
    file.change === 'deleted' ||
    file.change === 'renamed'
      ? { change: file.change }
      : {}),
    ...(file.previousPath !== undefined ? { renamedFrom: file.previousPath } : {}),
    ...(file.additions !== undefined ? { additions: file.additions } : {}),
    ...(file.deletions !== undefined ? { deletions: file.deletions } : {}),
  }))
}

function FilesResult(props: {
  files: ChatFilesResult
  common: Record<string, string>
}): JSX.Element {
  const line = createLineOpen(() => false)
  const files = createMemo(() => props.files)
  const summary = createMemo(() => filesSummaryFor(files()))
  return (
    <TraceLine
      {...props.common}
      title="Changed files"
      description={summary().description}
      open={line.open()}
      onOpenChange={line.set}
    >
      {() => {
        let lastFiles: ChatFilesResult | undefined
        let lastMapped: ReturnType<typeof mappedFiles> = []
        const listed = createMemo(() => {
          const current = files()
          if (current === lastFiles) return lastMapped
          lastFiles = current
          lastMapped = mappedFiles(current)
          return lastMapped
        })
        return (
          <>
            <FileTree showSummary={false} files={listed()} />
            <Show when={summary().partial}>
              <TraceDetail>Only part of the change set is listed.</TraceDetail>
            </Show>
            <Show when={summary().unstated}>
              <TraceDetail>The producer did not say whether this list is complete.</TraceDetail>
            </Show>
          </>
        )
      }}
    </TraceLine>
  )
}

const STEP_STATUS = (status: ChatWorkStatus, live: boolean): PlanStepStatus | undefined => {
  switch (status) {
    case 'completed':
      return 'complete'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'skipped'
    case 'pending':
      return 'pending'
    case 'in_progress':
      return live ? 'active' : undefined
    default:
      return undefined
  }
}

const WORK_WORDS: Partial<Record<ChatWorkStatus, string>> = {
  pending: 'pending',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
}

/** The producer's status for a plan or an item, in words; work under way reads "not finished" once the session stops. */
const workWord = (status: ChatWorkStatus, live: boolean): string | undefined =>
  status === 'in_progress' ? (live ? 'in progress' : 'not finished') : WORK_WORDS[status]

const planTitleFor = cachedByObject((plan: ChatPlanResult) => plan.title ?? 'Plan')
const planNoteFor = cachedByObject((plan: ChatPlanResult) => {
  // "k of n steps done" is derived from the steps passed in, so it is only true when the
  // list is the whole plan. When the producer did not say so, the steps carry their own
  // words and no progress is computed.
  if (plan.complete === true) return undefined
  const listed = plan.items.length
  const total = plan.summary?.total
  const counted = total !== undefined ? ` The producer counts ${total} steps.` : ''
  return plan.complete === false
    ? `The producer marked this plan incomplete: ${listed} ${listed === 1 ? 'step is' : 'steps are'} listed, so no progress is computed.${counted}`
    : `The producer did not say whether this list is complete, so no progress is computed.${counted}`
})
const planMetaFor = cachedByObjectLive((plan: ChatPlanResult, live: boolean) => {
  const whole = plan.complete === true
  return (
    [workWord(plan.status, live), whole ? undefined : `${plan.items.length} listed`]
      .filter(Boolean)
      .join(' · ') || undefined
  )
})
const planStepsFor = cachedByObjectLive((plan: ChatPlanResult, live: boolean) => {
  const whole = plan.complete === true
  return plan.items.map((item) => {
    const itemStatus = item.status
    const status = whole ? STEP_STATUS(itemStatus, live) : undefined
    const first = whole ? undefined : workWord(itemStatus, live)
    const description =
      first !== undefined && first.length > 0
        ? item.description !== undefined && item.description.length > 0
          ? `${first} — ${item.description}`
          : first
        : (item.description ?? '')
    return {
      id: item.id,
      label: item.title,
      ...(description.length > 0 ? { description } : {}),
      ...(status !== undefined ? { status } : {}),
    }
  })
})

function PlanResult(props: {
  plan: ChatPlanResult
  live: boolean
  common: Record<string, string>
}): JSX.Element {
  const plan = createMemo(() => props.plan)
  const live = createMemo(() => props.live)
  const steps = createMemo(() => planStepsFor(plan(), live()))
  return (
    <Plan
      {...props.common}
      title={planTitleFor(plan())}
      meta={planMetaFor(plan(), live())}
      steps={steps()}
      description={planNoteFor(plan())}
    />
  )
}

const taskStepStatusFor = cachedByObjectLive(
  (item: ChatTaskResult['todos'][number], live: boolean): TaskItemStatus | undefined =>
    STEP_STATUS(item.status, live) as TaskItemStatus | undefined
)

const statusLabelFor = (status: TaskItemStatus | undefined) =>
  status === undefined ? '' : TASK_ITEM_STATUS_LABELS[status]

function TaskResult(props: {
  task: ChatTaskResult
  live: boolean
  common: Record<string, string>
}): JSX.Element {
  const line = createLineOpen(() => false)
  const task = createMemo(() => props.task)
  const live = createMemo(() => props.live)
  return (
    <TraceLine
      open={line.open()}
      onOpenChange={line.set}
      {...props.common}
      title={task().title}
      description={task().description}
      status={workStatus(task().status, live())}
      meta={stoppedWord(task().status, live())}
    >
      {() => (
        <>
          <Show when={task().todos.length > 0}>
            <TaskItemList label={`${task().title} items`}>
              <For each={task().todos}>
                {(item) => {
                  const text = item.title
                  const description = item.description
                  const status = () => taskStepStatusFor(item, live())
                  return (
                    <TaskItemRow
                      text={text}
                      description={description}
                      status={status()}
                      // Without its own word the row reads the status it shows, which throws when
                      // the turn ends and an unfinished item stops having one.
                      statusLabel={statusLabelFor(status())}
                    />
                  )
                }}
              </For>
            </TaskItemList>
          </Show>
        </>
      )}
    </TraceLine>
  )
}

/**
 * A structured result the producer observed, drawn with the shared AI Elements. `open`: the line
 * opens by itself (a failure, a failed test run).
 */
export function ResultLine(props: {
  entry: () => ChatTurnResult
  live: () => boolean
  open?: boolean
  onRestoreCheckpoint?: (checkpoint: {
    checkpointId: string
    checkpointEventId: string
  }) => void | Promise<void>
}): JSX.Element {
  const entry = createMemo(() => props.entry())
  const result = createMemo(() => entry().result)
  const common = createMemo<Record<string, string>>(
    () => {
      const current = entry()
      const value = result()
      const id = current.id
      return {
        'data-entry-id': id,
        'data-event-id': id,
        'data-kind': RESULT_KINDS[value.type],
        'data-result': value.type,
      }
    },
    {
      equals: (left, right) =>
        left['data-entry-id'] === right['data-entry-id'] &&
        left['data-event-id'] === right['data-event-id'] &&
        left['data-kind'] === right['data-kind'] &&
        left['data-result'] === right['data-result'],
    }
  )
  const as = <T extends ChatResult['type']>(type: T) => {
    const value = result()
    return value.type === type ? (value as Extract<ChatResult, { type: T }>) : undefined
  }
  return (
    <>
      <Show when={as('terminal')}>
        {(terminal) => (
          <TerminalResult terminal={terminal()} live={props.live()} common={common()} />
        )}
      </Show>
      <Show when={as('checkpoint')}>
        {(checkpoint) => (
          // Restore is offered only when the host marked this checkpoint restorable AND gave the
          // canvas a restore operation; otherwise it is a marker that claims nothing about
          // whether it could be returned to.
          <li {...common()}>
            <Checkpoint
              label={checkpointLabelFor(checkpoint())}
              time={utcTimeFor(checkpoint())}
              {...(checkpoint().restorable && props.onRestoreCheckpoint
                ? {
                    onRestore: () =>
                      props.onRestoreCheckpoint!({
                        checkpointId: checkpoint().checkpointId,
                        checkpointEventId: entry().id,
                      }),
                    consequence: CHECKPOINT_RESTORE_CONSEQUENCE,
                  }
                : {})}
            />
          </li>
        )}
      </Show>
      <Show when={as('test_run')}>
        {(run) => (
          <TestRunResult run={run()} live={props.live()} common={common()} open={props.open} />
        )}
      </Show>
      <Show when={as('failure')}>
        {(failure) => {
          const line = createLineOpen(() => props.open === true)
          return (
            <TraceLine
              {...common()}
              title={failure().name ?? 'Failure'}
              description={failureDescriptionFor(failure())}
              status="error"
              open={line.open()}
              onOpenChange={line.set}
            >
              {() => <FailureBlock failure={failure()} />}
            </TraceLine>
          )
        }}
      </Show>
      <Show when={as('files')}>{(files) => <FilesResult files={files()} common={common()} />}</Show>
      <Show when={as('plan')}>
        {(plan) => <PlanResult plan={plan()} live={props.live()} common={common()} />}
      </Show>
      <Show when={as('task')}>
        {(task) => <TaskResult task={task()} live={props.live()} common={common()} />}
      </Show>
    </>
  )
}
