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
import { createMemo, For, Match, Show, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Alert, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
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
        {(text) => <CodeBlock code={text()} language="text" size="sm" wrap maxHeight="12rem" />}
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
      <Show when={inlineText(props.output)}>
        {(text) => <CodeBlock code={text()} language="text" size="sm" wrap maxHeight="12rem" />}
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

/** A call's title: the verb, its subject (in code when it is a command, a pattern or a path) and what follows. */
function WorkTitleText(props: { title: WorkTitle }): JSX.Element {
  return (
    <>
      {props.title.verb}
      <Show when={props.title.subject}>
        {(subject) => (
          <>
            {' '}
            <Show when={props.title.code} fallback={subject()}>
              <InlineCode>{subject()}</InlineCode>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.title.suffix}>{(suffix) => <> {suffix()}</>}</Show>
    </>
  )
}

const PLAN_STATUS: Readonly<Record<string, TaskItemStatus>> = {
  complete: 'complete',
  active: 'active',
  pending: 'pending',
}

/** What the call was given and what it returned, as text, for a kind with no body of its own. */
function CallData(props: { call: ChatCall }): JSX.Element {
  return (
    <>
      <Show when={inlineText(props.call.input)}>
        {(text) => (
          <TraceDetail data-call-input="">
            <CodeBlock code={text()} language="json" size="sm" wrap maxHeight="12rem" />
          </TraceDetail>
        )}
      </Show>
      <Show when={callOutputText(inlineText(props.call.output))}>
        {(text) => (
          <TraceDetail data-call-output="">
            <CodeBlock code={text()} language="text" size="sm" wrap maxHeight="16rem" />
          </TraceDetail>
        )}
      </Show>
    </>
  )
}

/** A failed call's error: its first line as an alert, then a stack trace or the rest of its output. */
function CallFailure(props: { call: ChatCall; title: string }): JSX.Element {
  const text = () => callOutputText(inlineText(props.call.output))
  return (
    <>
      <Alert variant="destructive" data-call-failure="">
        <AlertTitle>{props.title}</AlertTitle>
        <Show when={firstLine(text())}>
          {(line) => <AlertDescription>{line()}</AlertDescription>}
        </Show>
      </Alert>
      <Show
        when={looksLikeStack(text())}
        fallback={
          <Show when={text()}>
            {(output) => (
              <CodeBlock code={output()} language="text" size="sm" wrap maxHeight="16rem" />
            )}
          </Show>
        }
      >
        <StackTrace text={text()!} />
      </Show>
    </>
  )
}

/** A failed call as an alert on its own, where the turn's work is folded away. */
export function CallAlert(props: { entry: () => ChatTurnCall }): JSX.Element {
  const step = createMemo(() => workStep(props.entry(), false)!)
  return (
    <Alert
      variant="destructive"
      data-entry-id={props.entry().id}
      data-event-id={props.entry().id}
      data-call-failure=""
    >
      <AlertTitle>{workTitle(step().facts, 'failed').text}</AlertTitle>
      <Show when={firstLine(callOutputText(inlineText(props.entry().call.output)))}>
        {(line) => <AlertDescription>{line()}</AlertDescription>}
      </Show>
    </Alert>
  )
}

/** The body a call's kind draws when its line opens. */
function CallBody(props: { call: ChatCall; step: WorkStep; live: boolean }): JSX.Element {
  const facts = (): ToolCallFacts => props.step.facts
  const output = () => inlineText(props.call.output)
  const terminalStatus = (): TerminalStatus | undefined => {
    if (props.step.status === 'running') return { state: 'running' }
    if (props.step.status === 'cancelled') return { state: 'cancelled' }
    const code = callExitCode(output())
    return code === undefined ? undefined : { state: 'exited', code }
  }
  const sources = createMemo(() =>
    facts().kind === 'web-search' ? callOutputSources(output()) : []
  )
  const matches = createMemo(() =>
    isSearch(facts()) && props.step.status === 'completed'
      ? callOutputSearchResults(output())
      : undefined
  )
  // A command still waiting to run, or left unfinished, with nothing printed: the command line to
  // copy, not an empty terminal.
  const quietCommand = () =>
    facts().kind === 'command' &&
    (props.step.status === 'pending' || props.step.status === 'stopped') &&
    !callOutputText(output())?.trim() &&
    facts().command !== undefined &&
    !facts().command!.includes('\n')
      ? facts().command
      : undefined
  return (
    <Switch fallback={<CallData call={props.call} />}>
      <Match when={props.step.status === 'failed' && facts().kind !== 'command'}>
        <CallFailure call={props.call} title={workTitle(facts(), 'failed').text} />
      </Match>
      <Match when={matches()}>
        {(results) => (
          <SearchResults results={results()} pattern={facts().query} maxHeight="16rem" />
        )}
      </Match>
      <Match when={quietCommand()}>
        {(command) => <Snippet code={command()} prefix="$" label="Command" />}
      </Match>
      <Match when={facts().kind === 'command' && facts().command}>
        {(command) => (
          <Terminal
            command={command()}
            output={callOutputText(output()) ?? ''}
            status={terminalStatus()}
            size="sm"
            wrap
            maxHeight="16rem"
          />
        )}
      </Match>
      <Match when={facts().kind === 'edit' && facts().change?.patch}>
        {(patch) => <DiffBlock patch={patch()} />}
      </Match>
      <Match
        when={facts().kind === 'plan' && facts().plan?.steps.length ? facts().plan : undefined}
      >
        {(plan) => (
          <TaskItemList label="Plan">
            <For each={plan().steps}>
              {(step) => <TaskItemRow text={step.label} status={PLAN_STATUS[step.state]} />}
            </For>
          </TaskItemList>
        )}
      </Match>
      <Match when={sources().length > 0}>
        <Sources sources={sources()} defaultOpen />
      </Match>
    </Switch>
  )
}

/**
 * A tool or subagent call the producer identified, with the calls it parented inside it. Its line
 * is titled by kind ("Ran `bun test`", "Edited a.ts +12 -3") and opens to the kind's body: a
 * command's terminal, an edit's diff, a plan's steps, a web search's pages, a failure's error.
 * An MCP or unknown tool keeps the shared Tool with its input and output. `open`: the line opens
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
  // Only a change in approval state should update Tool's default disclosure state.
  const openForApproval = createMemo(() => status() === 'awaiting-approval')
  const common = () => ({
    'data-entry-id': props.entry().id,
    'data-event-id': props.entry().id,
    'data-kind': call().family === 'subagent' ? 'subagent.observed' : `tool.${call().phase}`,
    'data-call-phase': call().phase,
    'data-call-kind': step().facts.kind,
  })
  const generic = () => step().facts.kind === 'mcp' || step().facts.kind === 'tool'
  const nested = () => (
    <Show when={children().length > 0}>
      <Trace size="sm">
        <CallLines entries={children} live={props.live} />
      </Trace>
    </Show>
  )
  return (
    <Switch>
      <Match when={call().family === 'subagent'}>
        <Subagent
          {...common()}
          name={call().name ?? 'Subagent'}
          status={callStatus(call(), props.live()) as TraceStatus | undefined}
          meta={callMeta(call(), props.live(), false)}
          defaultOpen={props.open}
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
      <Match when={generic()}>
        <Tool
          {...common()}
          icon={kindIcon(step().facts)}
          name={title().text}
          status={status()}
          defaultOpen={openForApproval() || props.open === true}
          meta={callMeta(call(), props.live())}
          input={inlineText(call().input)}
          output={inlineText(call().output)}
        >
          <CallNotes call={call()} />
          {nested()}
        </Tool>
      </Match>
      <Match when={true}>
        <TraceLine
          {...common()}
          title={<WorkTitleText title={title()} />}
          icon={kindIcon(step().facts)}
          status={status() as TraceStatus | undefined}
          meta={callMeta(call(), props.live())}
          defaultOpen={props.open === true}
        >
          {() => (
            <>
              <CallBody call={call()} step={step()} live={props.live()} />
              <CallNotes call={call()} />
              {nested()}
            </>
          )}
        </TraceLine>
      </Match>
    </Switch>
  )
}
