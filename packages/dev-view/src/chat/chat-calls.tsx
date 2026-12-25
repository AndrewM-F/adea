import {
  Bot,
  Brain,
  CircleHelp,
  Eye,
  FolderOpen,
  Globe,
  Image,
  ListTodo,
  Plug,
  Search,
  SquarePen,
  SquareTerminal,
  Wrench,
} from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { CodeBlock, InlineCode } from '@adea-ai/ui/components/ui/code-block'
import { DiffBlock } from '@adea-ai/ui/components/ui/diff-block'
import { Trace, TraceDetail, TraceLine, type TraceStatus } from '@adea-ai/ui/components/ui/trace'
import { formatDuration } from '@adea-ai/ui/components/composites/reasoning'
import { SearchResults } from '@adea-ai/ui/components/composites/search-results'
import { Snippet } from '@adea-ai/ui/components/composites/snippet'
import { Sources } from '@adea-ai/ui/components/composites/sources'
import { StackTrace } from '@adea-ai/ui/components/composites/stack-trace'
import { Subagent } from '@adea-ai/ui/components/composites/subagent'
import {
  TaskItemList,
  TaskItemRow,
  type TaskItemStatus,
} from '@adea-ai/ui/components/composites/task'
import { Terminal, type TerminalStatus } from '@adea-ai/ui/components/composites/terminal'
import { Tool, type ToolStatus } from '@adea-ai/ui/components/composites/tool'

import {
  callExitCode,
  callOutputSearchResults,
  callOutputSources,
  callOutputText,
  firstLine,
  looksLikeStack,
} from './model/call-output'
import type { ChatTurnCall } from './model/turns'
import {
  titleWords,
  workTitle,
  type ToolCallFacts,
  type ToolKind,
  type WorkStep,
  type WorkTitle,
} from './model/work-log'
import { workStep } from './model/work-view'
import type { ChatCall, ChatCallData } from './presentation'

const isTerminalPhase = (phase: ChatCall['phase']) =>
  phase === 'completed' || phase === 'failed' || phase === 'cancelled'

/**
 * What the producer's phase lets the mark say. A started or progressing call is the
 * producer's last word, not a fact about now: it animates only while the session is
 * working, and a call that was left mid-flight shows no mark, with "not finished" in
 * its place. The payload's permission eligibility is an observation, never a grant,
 * so it is not read here.
 */
function callStatus(call: ChatCall, live: boolean): ToolStatus | undefined {
  switch (call.phase) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'error'
    case 'cancelled':
      return 'cancelled'
    case 'requested':
      return live ? 'pending' : undefined
    default:
      return live ? 'running' : undefined
  }
}

function callMeta(call: ChatCall, live: boolean, duration = true): string | undefined {
  const parts: string[] = []
  if (!isTerminalPhase(call.phase) && !live) parts.push('not finished')
  else if (call.phase === 'requested') parts.push('requested')
  if (duration && isTerminalPhase(call.phase) && call.durationMs !== undefined)
    parts.push(formatDuration(call.durationMs / 1000) ?? '')
  const words = parts.filter(Boolean).join(' · ')
  return words.length > 0 ? words : undefined
}

/** The shared Tool shows the text it is given; this says what it was not given. */
function dataNote(label: string, data: ChatCallData | undefined): string | undefined {
  if (data === undefined) return undefined
  if (data.type === 'reference')
    return `${label} is held by reference${
      data.byteLength !== undefined ? ` (${data.byteLength} bytes)` : ''
    } and is not shown here.`
  return data.truncated ? `${label} is shortened for display.` : undefined
}

/**
 * Whether a line is open, for its `open` and `onOpenChange`: `byItself` until the reader turns it,
 * then as they left it. The shared line forgets that whenever any of its props changes, which for
 * work under way is every event. A line they closed opens again when something new opens it (a
 * failure, a request).
 */
export function createLineOpen(byItself: () => boolean) {
  const opens = createMemo(byItself)
  const [chosen, setChosen] = createSignal<boolean>()
  createEffect(opens, (open) => {
    if (open) setChosen((current) => current || undefined)
  })
  return { open: () => chosen() ?? opens(), set: (next: boolean) => void setChosen(next) }
}

/** A call's data as the structure it is, or, when its end was cut, the text as held. */
function heldValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

const inlineText = (data: ChatCallData | undefined): string | undefined =>
  data?.type === 'inline' ? data.text : undefined

const KIND_ICONS: Readonly<Record<ToolKind, () => JSX.Element>> = {
  command: () => <SquareTerminal />,
  read: () => <Eye />,
  search: () => <Search />,
  list: () => <FolderOpen />,
  edit: () => <SquarePen />,
  'web-search': () => <Globe />,
  'web-fetch': () => <Globe />,
  plan: () => <ListTodo />,
  subagent: () => <Bot />,
  mcp: () => <Plug />,
  image: () => <Image />,
  question: () => <CircleHelp />,
  think: () => <Brain />,
  tool: () => <Wrench />,
}

/**
 * The glyph a call's line starts with, by what it did; a command that only reads, searches or
 * lists is drawn as that. A running, failed, waiting or cancelled line shows its status instead.
 */
export function kindIcon(facts: ToolCallFacts): JSX.Element {
  return KIND_ICONS[facts.kind === 'command' ? (facts.intent ?? 'command') : facts.kind]()
}

/** A search call, by kind or by a command that only searches. */
const isSearch = (facts: ToolCallFacts) => facts.kind === 'search' || facts.intent === 'search'

function CallNotes(props: { call: ChatCall }): JSX.Element {
  const notes = () =>
    [dataNote('Input', props.call.input), dataNote('Output', props.call.output)].filter(
      (note): note is string => note !== undefined
    )
  return <For each={notes()}>{(note) => <TraceDetail data-call-note="">{note}</TraceDetail>}</For>
}

/** The input a subagent was given, with what was not shown, as the first step of its body. */
function SubagentInput(props: { input: ChatCallData }): JSX.Element {
  return (
    <TraceLine title="Input" data-call-input="">
      <Show when={inlineText(props.input)}>
        {(text) => (
          <CodeBlock code={text()} language="text" size="sm" wrap maxHeight="12rem" complete />
        )}
      </Show>
      <Show when={dataNote('Input', props.input)}>
        {(note) => <TraceDetail data-call-note="">{note()}</TraceDetail>}
      </Show>
    </TraceLine>
  )
}

/** The answer a subagent returned, or the note that it was held back or shortened. */
function SubagentResult(props: { output: ChatCallData }): JSX.Element {
  return (
    <>
      <Show when={callOutputText(inlineText(props.output))}>
        {(text) => (
          <CodeBlock code={text()} language="text" size="sm" wrap maxHeight="12rem" complete />
        )}
      </Show>
      <Show when={dataNote('Output', props.output)}>
        {(note) => (
          <p class="m-0 text-muted-foreground" data-call-note="">
            {note()}
          </p>
        )}
      </Show>
    </>
  )
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index])

/** Calls a parent holds, kept by id so an open line survives the next snapshot. */
function CallLines(props: {
  entries: () => readonly ChatTurnCall[]
  live: () => boolean
}): JSX.Element {
  const ids = createMemo<readonly string[]>(() => props.entries().map((entry) => entry.id), {
    equals: sameIds,
  })
  const byId = createMemo(() => new Map(props.entries().map((entry) => [entry.id, entry])))
  return (
    <For each={ids()}>
      {(id) => (
        <Show when={byId().get(id)}>
          <CallLine entry={() => byId().get(id)!} live={props.live} />
        </Show>
      )}
    </For>
  )
}

/**
 * A failed call on its own line, where the turn's work is folded away. It is part of the
 * transcript's record, not news, so it reads as the turn's text rather than a banner.
 */
export function CallAlert(props: { entry: () => ChatTurnCall }): JSX.Element {
  const step = createMemo(() => workStep(props.entry(), false)!)
  return (
    <div
      class="flex flex-col gap-0.5"
      data-entry-id={props.entry().id}
      data-event-id={props.entry().id}
      data-call-failure=""
    >
      <Text variant="strong">{`${titleWords(workTitle(step().facts, 'failed'))} · failed`}</Text>
      <Show when={firstLine(callOutputText(inlineText(props.entry().call.output)))}>
        {(line) => (
          <Text variant="caption" tone="muted">
            {line()}
          </Text>
        )}
      </Show>
    </div>
  )
}

const PLAN_STATUS: Readonly<Record<string, TaskItemStatus>> = {
  complete: 'complete',
  active: 'active',
  pending: 'pending',
}

/**
 * What a call's line says, AI Elements `ToolHeader` style: a readable name and, beside it, what
 * the call ran on. A command the harness described in its own words ("Run the db package tests",
 * Claude Code's `Bash` description) is named by that description, with the command line beside
 * it; every other call is named by its kind's title in plain words ("Read journal.ts", "Ran bun test").
 */
export function callHeading(
  facts: ToolCallFacts,
  title: WorkTitle
): Readonly<{ name: string; command?: string }> {
  if (facts.kind === 'command' && facts.purpose !== undefined && facts.command !== undefined)
    return { name: facts.purpose, command: facts.command }
  return { name: titleWords(title) }
}

/**
 * What a call's kind draws in place of the shared Tool's plain input and output sections, or
 * nothing when the sections say it best. Each is the AI Elements component meant for that result:
 * a command's `Terminal`, an edit's diff, a search's matches, a plan's `Task` list, a web search's
 * `Sources`, and a failure's `StackTrace` when its output is one.
 */
type CallBodyKind =
  | Readonly<{ type: 'stack'; text: string }>
  | Readonly<{ type: 'matches'; results: NonNullable<ReturnType<typeof callOutputSearchResults>> }>
  | Readonly<{ type: 'snippet'; command: string }>
  | Readonly<{ type: 'terminal'; command: string }>
  | Readonly<{ type: 'diff'; patch: string }>
  | Readonly<{ type: 'plan'; steps: NonNullable<ToolCallFacts['plan']>['steps'] }>
  | Readonly<{ type: 'sources'; sources: ReturnType<typeof callOutputSources> }>

function callBodyKind(call: ChatCall, step: WorkStep): CallBodyKind | undefined {
  const facts = step.facts
  const output = inlineText(call.output)
  const text = callOutputText(output)
  if (step.status === 'failed' && facts.kind !== 'command')
    return looksLikeStack(text) ? { type: 'stack', text: text! } : undefined
  if (isSearch(facts) && step.status === 'completed') {
    const results = callOutputSearchResults(output)
    if (results) return { type: 'matches', results }
  }
  if (facts.kind === 'command' && facts.command !== undefined) {
    // A command still waiting to run, or left unfinished, with nothing printed: the command line
    // to copy, not an empty terminal.
    if (
      (step.status === 'pending' || step.status === 'stopped') &&
      !text?.trim() &&
      !facts.command.includes('\n')
    )
      return { type: 'snippet', command: facts.command }
    return { type: 'terminal', command: facts.command }
  }
  if (facts.kind === 'edit' && facts.change?.patch)
    return { type: 'diff', patch: facts.change.patch }
  if (facts.kind === 'plan' && facts.plan?.steps.length)
    return { type: 'plan', steps: facts.plan.steps }
  if (facts.kind === 'web-search') {
    const sources = callOutputSources(output)
    if (sources.length > 0) return { type: 'sources', sources }
  }
  return undefined
}

/** The body a call's kind draws inside its Tool, under the input and output sections. */
function CallBody(props: { call: ChatCall; step: WorkStep; body: CallBodyKind }): JSX.Element {
  const output = () => inlineText(props.call.output)
  const terminalStatus = (): TerminalStatus | undefined => {
    if (props.step.status === 'running') return { state: 'running' }
    if (props.step.status === 'cancelled') return { state: 'cancelled' }
    const code = callExitCode(output())
    return code === undefined ? undefined : { state: 'exited', code }
  }
  const as = <T extends CallBodyKind['type']>(type: T) =>
    props.body.type === type ? (props.body as Extract<CallBodyKind, { type: T }>) : undefined
  return (
    <Switch>
      <Match when={as('stack')}>{(body) => <StackTrace text={body().text} />}</Match>
      <Match when={as('matches')}>
        {(body) => (
          <SearchResults
            results={body().results}
            pattern={props.step.facts.query}
            maxHeight="16rem"
          />
        )}
      </Match>
      <Match when={as('snippet')}>
        {(body) => <Snippet code={body().command} prefix="$" label="Command" />}
      </Match>
      <Match when={as('terminal')}>
        {(body) => (
          <Terminal
            command={body().command}
            output={callOutputText(output()) ?? ''}
            status={terminalStatus()}
            size="sm"
            wrap
            maxHeight="16rem"
          />
        )}
      </Match>
      <Match when={as('diff')}>{(body) => <DiffBlock patch={body().patch} />}</Match>
      <Match when={as('plan')}>
        {(body) => (
          <TaskItemList label="Plan">
            <For each={body().steps}>
              {(step) => <TaskItemRow text={step.label} status={PLAN_STATUS[step.state]} />}
            </For>
          </TaskItemList>
        )}
      </Match>
      <Match when={as('sources')}>
        {(body) => <Sources sources={body().sources} defaultOpen />}
      </Match>
    </Switch>
  )
}

/** The error a failed call's output reports, for the Tool's error section; a stack has its own. */
function callErrorText(call: ChatCall, step: WorkStep, body: CallBodyKind | undefined) {
  if (step.status !== 'failed' || step.facts.kind === 'command' || body?.type === 'stack')
    return undefined
  return callOutputText(inlineText(call.output))?.trim() || undefined
}

/**
 * A tool or subagent call the producer identified, with the calls it parented inside it, drawn
 * with the AI Elements component meant for it. A subagent is a `Subagent`. Every other call is a
 * `Tool`: a readable name ("Run the db package tests", "Read journal.ts"), what it ran on, its
 * status and duration, and, open, what it was given and what came back: a command's `Terminal`, an
 * edit's diff, a search's matches, a plan's tasks, a web search's sources, a failure's error (or
 * `StackTrace`), and otherwise the call's own input and output sections. `open`: the line opens
 * by itself (a failure, the command still running).
 */
export function CallLine(props: {
  entry: () => ChatTurnCall
  live: () => boolean
  open?: boolean
}): JSX.Element {
  const call = () => props.entry().call
  const children = () => props.entry().children
  const status = createMemo(() => callStatus(call(), props.live()))
  const step = createMemo(() => workStep(props.entry(), props.live())!)
  const title = createMemo(() => workTitle(step().facts, step().status))
  const heading = createMemo(() => callHeading(step().facts, title()))
  const body = createMemo(() => callBodyKind(call(), step()))
  const line = createLineOpen(() => status() === 'awaiting-approval' || props.open === true)
  const common = () => ({
    'data-entry-id': props.entry().id,
    'data-event-id': props.entry().id,
    'data-kind': call().family === 'subagent' ? 'subagent.observed' : `tool.${call().phase}`,
    'data-call-phase': call().phase,
    'data-call-kind': step().facts.kind,
  })
  // A body that draws the call's input (a command line, a diff, a plan) or its output (a terminal,
  // matches, sources) leaves that section out; a failure keeps what it was asked.
  const drawsInput = () => {
    const type = body()?.type
    return type === 'terminal' || type === 'snippet' || type === 'diff' || type === 'plan'
  }
  const drawsOutput = () => body() !== undefined || step().status === 'failed'
  const shownInput = () => {
    const text = inlineText(call().input)
    return text === undefined || drawsInput() ? undefined : heldValue(text)
  }
  const shownOutput = () => {
    const raw = inlineText(call().output)
    if (raw === undefined || drawsOutput()) return undefined
    const text = callOutputText(raw)
    // Output with no text of its own is shown as the structure it is, pretty-printed.
    if (text === '') return undefined
    return text === raw ? heldValue(raw) : text
  }
  const notes = () =>
    dataNote('Input', call().input) !== undefined || dataNote('Output', call().output) !== undefined
  const extra = createMemo(() => body() !== undefined || notes() || children().length > 0)
  return (
    <Switch>
      <Match when={call().family === 'subagent'}>
        <Subagent
          {...common()}
          name={call().name ?? 'Subagent'}
          status={callStatus(call(), props.live()) as TraceStatus | undefined}
          meta={callMeta(call(), props.live(), false)}
          open={line.open()}
          onOpenChange={line.set}
          duration={
            isTerminalPhase(call().phase) && call().durationMs !== undefined
              ? call().durationMs! / 1000
              : undefined
          }
          // The input line is not a step the subagent took.
          stepCount={children().length}
          result={
            call().output === undefined ? undefined : <SubagentResult output={call().output!} />
          }
        >
          <Show when={call().input}>{(input) => <SubagentInput input={input()} />}</Show>
          <CallLines entries={children} live={props.live} />
        </Subagent>
      </Match>
      <Match when={true}>
        <Tool
          {...common()}
          icon={kindIcon(step().facts)}
          name={heading().name}
          description={
            heading().command !== undefined ? (
              <InlineCode>{heading().command}</InlineCode>
            ) : undefined
          }
          status={status()}
          open={line.open()}
          onOpenChange={line.set}
          meta={callMeta(call(), props.live())}
          input={shownInput()}
          output={shownOutput()}
          errorText={callErrorText(call(), step(), body())}
        >
          {
            // The shared Tool opens onto its children whenever any are given, so they are given
            // only when there is something to draw.
            extra() ? (
              <>
                <Show when={body()}>
                  {(kind) => <CallBody call={call()} step={step()} body={kind()} />}
                </Show>
                <Show when={notes()}>
                  <CallNotes call={call()} />
                </Show>
                <Show when={children().length > 0}>
                  <Trace size="sm">
                    <CallLines entries={children} live={props.live} />
                  </Trace>
                </Show>
              </>
            ) : undefined
          }
        </Tool>
      </Match>
    </Switch>
  )
}
