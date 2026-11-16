// Adea view chrome around the terminal grid: block hover actions, the sticky
// header for a block whose start scrolled away, prompt chips, the input editor
// with history suggestions and Tab completion, and the agent toolbar.
//
// Clean-room: behavior described from the outside (what other block terminals show), built
// from Adea's own UI primitives. No donor UI code, names or strings.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import {
  StatusChip,
  statusDotVariants,
  type StatusTone,
} from '@adea-ai/ui/components/ui/status-chip'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  CircleStop,
  Copy,
  CornerDownLeft,
  FileOutput,
  Folder,
  GitBranch,
  Hexagon,
  MessageSquareText,
  Mic,
  MicOff,
  Plus,
  Share2,
  SlidersHorizontal,
  Timer,
} from 'lucide-solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  type JSX,
} from 'solid-js'

import {
  applyCompletion,
  commonPrefix,
  completionsAt,
  ghostSuggestion,
  wantsPathCompletion,
  type CompletionRequest,
} from './completions'
import { HarnessMark } from '../harness-mark'
import type { CliAgent } from './agents'
import { LaunchMenu, type TerminalLaunchOptions } from './toolbar-menus'
import { isImeComposing } from './pane-keys'
import { agentToolbarSide, toolbarPreferences, type AgentToolbarItem } from './toolbar-preferences'
import { displayPath, folderName, formatDuration, type BlockSnapshot } from './command-blocks'

/** Where Settings opens on the terminal section. */
const TERMINAL_SETTINGS_HASH = '#settings/terminal'

function openTerminalSettings(): void {
  if (typeof window !== 'undefined') window.location.hash = TERMINAL_SETTINGS_HASH
}

function exitTone(block: Pick<BlockSnapshot, 'state' | 'exitCode'>): StatusTone {
  if (block.state === 'running') return 'pending'
  if (block.exitCode === undefined) return 'unknown'
  return block.exitCode === 0 ? 'success' : 'danger'
}

function exitLabel(block: Pick<BlockSnapshot, 'state' | 'exitCode' | 'durationMs'>): string {
  if (block.state === 'running') return 'Running'
  if (block.exitCode === undefined) return 'No command'
  const duration = block.durationMs !== undefined ? ` · ${formatDuration(block.durationMs)}` : ''
  return block.exitCode === 0 ? `Done${duration}` : `Exit ${block.exitCode}${duration}`
}

// ── Block hover actions ──────────────────────────────────────────────────────

export function BlockActions(props: {
  block: BlockSnapshot
  /** Pixels from the top of the terminal surface. */
  top: number
  onCopyCommand: () => void
  onCopyOutput: () => void
  onShare: () => void
  onReinput: () => void
  /** The pointer left the actions for `next`. */
  onLeave?: (next: EventTarget | null) => void
}): JSX.Element {
  let element: HTMLDivElement | undefined
  // The offset follows the hovered block; it is a measured value, so it is set on the element.
  createEffect(() => element?.style.setProperty('--block-top', `${Math.max(0, props.top)}px`))
  return (
    <div
      ref={(node) => (element = node)}
      onMouseLeave={(event) => props.onLeave?.(event.relatedTarget)}
      class="dev-terminal-block-actions"
      role="toolbar"
      aria-label={`Block: ${props.block.command ?? 'command'}`}
      data-terminal-block-actions=""
    >
      <StatusChip tone={exitTone(props.block)} label={exitLabel(props.block)} />
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Copy command"
        aria-label="Copy command"
        disabled={!props.block.command}
        onClick={() => props.onCopyCommand()}
      >
        <Copy aria-hidden="true" />
      </ActionButton>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Copy output"
        aria-label="Copy output"
        disabled={props.block.state === 'prompt'}
        onClick={() => props.onCopyOutput()}
      >
        <FileOutput aria-hidden="true" />
      </ActionButton>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Share block (copies Markdown)"
        aria-label="Share block as Markdown"
        disabled={!props.block.command}
        onClick={() => props.onShare()}
      >
        <Share2 aria-hidden="true" />
      </ActionButton>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Put command in the input"
        aria-label="Put command in the input"
        disabled={!props.block.command}
        onClick={() => props.onReinput()}
      >
        <CornerDownLeft aria-hidden="true" />
      </ActionButton>
    </div>
  )
}

// ── Sticky header ────────────────────────────────────────────────────────────

export function StickyBlockHeader(props: {
  block: BlockSnapshot
  onJump: () => void
}): JSX.Element {
  return (
    <div class="dev-terminal-sticky-header" data-terminal-sticky-header="">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => props.onJump()}
        title="Scroll to the start of this block"
      >
        <StatusChip tone={exitTone(props.block)} label={exitLabel(props.block)} compact />
        <code>{props.block.command}</code>
      </Button>
    </div>
  )
}

// ── Input editor ─────────────────────────────────────────────────────────────

export function CommandInput(props: {
  draft: string
  onDraft: (draft: string) => void
  /** Newest first. */
  history: readonly string[]
  onSend: () => void
  onHistory: (direction: 'up' | 'down') => void
  /** Ctrl+C on an empty input interrupts the terminal. */
  onInterrupt: () => void
  onPaste: (event: ClipboardEvent) => void
  /** Files and folders that complete a path word, from the shell's working directory. */
  completePath?: (prefix: string) => Promise<readonly { value: string; directory: boolean }[]>
  /**
   * A command is running: the input keeps its place (so the screen above never resizes) but
   * takes no typing; focusing it hands focus to the terminal, where the program reads keys.
   */
  busy?: { placeholder: string; onFocus: () => void }
  ref?: (element: HTMLTextAreaElement) => void
}): JSX.Element {
  let textarea: HTMLTextAreaElement | undefined
  const [menu, setMenu] = createSignal<CompletionRequest | undefined>()
  const [active, setActive] = createSignal(0)
  const ghost = createMemo(() => (menu() ? '' : ghostSuggestion(props.draft, props.history)))
  const caretAtEnd = () => !textarea || textarea.selectionStart === props.draft.length

  // Any edit closes the menu; Tab opens it again for the new word.
  createEffect(
    on(
      () => props.draft,
      () => setMenu(undefined),
      { defer: true }
    )
  )
  const onFirstLine = () => !props.draft.slice(0, textarea?.selectionStart ?? 0).includes('\n')
  const onLastLine = () => !props.draft.slice(textarea?.selectionEnd ?? 0).includes('\n')

  function setDraft(draft: string, cursor: number): void {
    props.onDraft(draft)
    queueMicrotask(() => {
      if (!textarea) return
      textarea.value = draft
      textarea.setSelectionRange(cursor, cursor)
    })
  }

  function accept(value: string, request: CompletionRequest): void {
    // A folder keeps completing inside it, so it gets no trailing space.
    const next = applyCompletion(props.draft, request, value, !value.endsWith('/'))
    setMenu(undefined)
    setDraft(next.draft, next.cursor)
  }

  function present(request: CompletionRequest): void {
    if (request.items.length === 0) return
    if (request.items.length === 1) {
      accept(request.items[0]!.value, request)
      return
    }
    const prefix = commonPrefix(request.items)
    if (prefix.length > request.word.length) {
      const next = applyCompletion(props.draft, request, prefix, false)
      setDraft(next.draft, next.cursor)
      return
    }
    setActive(0)
    setMenu(request)
  }

  function complete(): void {
    const cursor = textarea?.selectionStart ?? props.draft.length
    const request = completionsAt(props.draft, cursor, { history: props.history })
    const completePath = props.completePath
    if (!completePath || !wantsPathCompletion(request, props.draft)) {
      present(request)
      return
    }
    const draft = props.draft
    void completePath(request.word).then(
      (paths) => {
        // The person kept typing: this answer is for a word that is gone.
        if (props.draft !== draft) return
        const items = paths.map((path) => ({
          value: path.value,
          detail: path.directory ? ('folder' as const) : ('file' as const),
        }))
        const seen = new Set(items.map((item) => item.value))
        present({
          ...request,
          items: [...items, ...request.items.filter((item) => !seen.has(item.value))].slice(0, 12),
        })
      },
      () => present(request)
    )
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    const open = menu()
    if (open) {
      if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)) {
        event.preventDefault()
        setActive((index) => (index + 1) % open.items.length)
        return
      }
      if (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)) {
        event.preventDefault()
        setActive((index) => (index - 1 + open.items.length) % open.items.length)
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        accept(open.items[active()]!.value, open)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMenu(undefined)
        return
      }
    }
    if (
      event.key === 'Tab' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      event.preventDefault()
      const suggestion = ghost()
      if (suggestion && caretAtEnd()) {
        const draft = props.draft + suggestion
        setDraft(draft, draft.length)
        return
      }
      complete()
      return
    }
    if (event.key === 'ArrowRight' && !event.shiftKey && ghost() && caretAtEnd()) {
      event.preventDefault()
      const draft = props.draft + ghost()
      setDraft(draft, draft.length)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      props.onSend()
      return
    }
    if (event.key === 'c' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      if (props.draft === '') props.onInterrupt()
      else props.onDraft('')
      return
    }
    if (event.key === 'ArrowUp' && !event.shiftKey && (event.altKey || onFirstLine())) {
      event.preventDefault()
      props.onHistory('up')
      return
    }
    if (event.key === 'ArrowDown' && !event.shiftKey && (event.altKey || onLastLine())) {
      event.preventDefault()
      props.onHistory('down')
    }
  }

  return (
    <div class="dev-terminal-command-input" data-terminal-command-input="">
      <div class="dev-terminal-command-input-field">
        <div class="dev-terminal-command-ghost" aria-hidden="true">
          <span class="dev-terminal-command-ghost-typed">{props.draft}</span>
          <span class="dev-terminal-command-ghost-suggestion">{ghost()}</span>
        </div>
        <Textarea
          ref={(element: HTMLTextAreaElement) => {
            textarea = element
            props.ref?.(element)
          }}
          rows={Math.min(6, props.draft.split('\n').length)}
          variant="code"
          resize="none"
          spellcheck={false}
          autocapitalize="off"
          autocomplete="off"
          aria-label="Command input"
          aria-autocomplete="list"
          aria-controls="dev-terminal-completions"
          placeholder={props.busy?.placeholder ?? 'Run a command'}
          readOnly={props.busy !== undefined}
          data-busy={props.busy ? 'true' : undefined}
          onFocus={() => props.busy?.onFocus()}
          value={props.draft}
          onInput={(event) => props.onDraft(event.currentTarget.value)}
          onPaste={(event) => props.onPaste(event)}
          onKeyDown={onKeyDown}
        />
      </div>
      <Show when={menu()}>
        {(open) => (
          <div
            class="dev-terminal-completions"
            id="dev-terminal-completions"
            aria-label="Completions"
          >
            <span class="dev-terminal-sr" aria-live="polite">
              {`${open().items.length} completions. Up and Down choose, Enter or Tab takes one.`}
            </span>
            <For each={open().items}>
              {(item, index) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  tabIndex={-1}
                  aria-pressed={index() === active()}
                  data-active={index() === active() ? 'true' : undefined}
                  onMouseDown={(event: MouseEvent) => {
                    event.preventDefault()
                    accept(item.value, open())
                  }}
                >
                  <code>{item.value}</code>
                  <span>{item.detail}</span>
                </Button>
              )}
            </For>
          </div>
        )}
      </Show>
    </div>
  )
}

// ── Agent toolbar ────────────────────────────────────────────────────────────

function Elapsed(props: { since: number }): JSX.Element {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const elapsed = () => Math.floor((now() - props.since) / 1000) * 1000
  return <>{elapsed() < 1000 ? '0s' : formatDuration(elapsed())}</>
}

/** What the host lends the agent toolbar: speech to text and a native file picker. */
export type TerminalAgentTools = Readonly<{
  /**
   * Starts dictation. Resolves the session, or a reason it cannot run (no microphone permission,
   * no dictation on this device).
   */
  dictate?: () => Promise<
    { cancel(): void; completion: Promise<Readonly<{ text: string }>> } | { unavailable: string }
  >
  /** Absolute paths the person picked; empty when they cancelled. */
  pickFiles?: () => Promise<readonly string[]>
}>

/** A path as one shell word: plain paths as they are, anything else single-quoted. */
export function shellQuote(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`
}

async function copyChip(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`Copied ${what}`)
  } catch {
    toast.error(`Could not copy the ${what}`)
  }
}

/**
 * A toolbar chip that shows a short form and, on hover or focus, widens to the full text. A click
 * copies the full text.
 */
function ExpandingChip(props: {
  chip: 'cwd' | 'branch'
  icon: JSX.Element
  short: string
  full: string
  /** What a click copies; the full text when absent. */
  copy?: string
  what: string
}): JSX.Element {
  return (
    <span
      class="dev-terminal-chip--expanding"
      data-chip={props.chip}
      data-truncated={props.short !== props.full ? '' : undefined}
    >
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label={`${props.full}. Copy ${props.what}`}
        title={`Copy ${props.what}`}
        onClick={() => void copyChip(props.copy ?? props.full, props.what)}
      >
        {props.icon}
        <span class="dev-terminal-chip-short">{props.short}</span>
        <span class="dev-terminal-chip-full">{props.full}</span>
      </Button>
    </span>
  )
}

export type AgentToolbarProps = {
  /** The CLI agent running in the terminal, when one is. */
  agent?: CliAgent
  /** The shell's name, for the logo slot when no agent runs. */
  shell?: string
  /** What the agent reported about itself (OSC 7501), when it reports. */
  status?: { state: string; kind?: string }
  startedAt?: number
  cwd?: string
  branch?: string
  /** The Node.js version on the shell's PATH, for the optional Node chip. */
  nodeVersion?: string
  onCompose: (text: string) => void
  onInterrupt: () => void
  /** Types text into the agent's input without pressing Enter. */
  onInsert: (text: string) => void
  tools?: TerminalAgentTools
  /** The terminal icon's menu: launch an agent here, or a new terminal with another shell. */
  launch?: TerminalLaunchOptions
}

function agentTone(status: AgentToolbarProps['status']): StatusTone {
  switch (status?.state) {
    case 'working':
      return 'pending'
    case 'blocked':
      return 'warning'
    case 'error':
      return 'danger'
    case 'done':
      return 'success'
    case 'idle':
      return 'neutral'
    default:
      return 'info'
  }
}

export function AgentToolbar(props: AgentToolbarProps): JSX.Element {
  const [composing, setComposing] = createSignal(false)
  const [voice, setVoice] = createSignal<'idle' | 'listening' | 'error'>('idle')
  const [voiceNote, setVoiceNote] = createSignal('')
  let voiceSession: { cancel(): void } | null = null
  onCleanup(() => voiceSession?.cancel())

  async function toggleVoice(): Promise<void> {
    const dictate = props.tools?.dictate
    if (!dictate) return
    if (voice() === 'listening') {
      voiceSession?.cancel()
      voiceSession = null
      setVoice('idle')
      return
    }
    setVoiceNote('')
    try {
      const session = await dictate()
      if ('unavailable' in session) {
        setVoice('error')
        setVoiceNote(session.unavailable)
        return
      }
      voiceSession = session
      setVoice('listening')
      const { text } = await session.completion
      if (voiceSession !== session) return
      voiceSession = null
      setVoice('idle')
      if (text.trim() !== '') props.onInsert(text.trim())
    } catch {
      voiceSession = null
      setVoice('error')
      setVoiceNote('Dictation stopped unexpectedly.')
    }
  }

  async function attachFiles(): Promise<void> {
    const paths = await props.tools?.pickFiles?.().catch(() => [] as readonly string[])
    if (paths && paths.length > 0) props.onInsert(`${paths.map(shellQuote).join(' ')} `)
  }
  const [text, setText] = createSignal('')

  function send(): void {
    const value = text()
    if (value.trim() === '') return
    props.onCompose(value)
    setText('')
    setComposing(false)
  }

  const render = (item: AgentToolbarItem): JSX.Element => {
    switch (item) {
      case 'agent':
        return (
          <Show
            when={props.agent}
            fallback={
              <LaunchMenu {...props.launch} {...(props.shell ? { shell: props.shell } : {})} />
            }
          >
            {(agent) => (
              <span
                class="dev-terminal-agent-mark"
                data-chip="agent"
                data-state={props.status?.state}
                title={props.status ? `${agent().name} · ${props.status.state}` : agent().name}
                role="img"
                aria-label={props.status ? `${agent().name}, ${props.status.state}` : agent().name}
              >
                <HarnessMark harnessId={agent().id} name={agent().name} class="size-4" />
                <Show when={props.status}>
                  <span class={statusDotVariants({ tone: agentTone(props.status) })} />
                </Show>
              </span>
            )}
          </Show>
        )
      case 'attach':
        return (
          <Show when={props.tools?.pickFiles}>
            <ActionButton
              type="button"
              variant="outline"
              size="icon-xs"
              tooltip="Attach files: types their paths into the agent's input"
              aria-label="Attach files"
              onClick={() => void attachFiles()}
            >
              <Plus aria-hidden="true" />
            </ActionButton>
          </Show>
        )
      case 'voice':
        return (
          <Show when={props.tools?.dictate}>
            <ActionButton
              type="button"
              variant={voice() === 'listening' ? 'secondary' : 'outline'}
              size="icon-xs"
              tooltip={
                voice() === 'listening'
                  ? 'Stop listening'
                  : voiceNote() !== ''
                    ? voiceNote()
                    : 'Voice input: speak to the agent'
              }
              aria-label={voice() === 'listening' ? 'Stop voice input' : 'Voice input'}
              aria-pressed={voice() === 'listening'}
              data-state={voice()}
              onClick={() => void toggleVoice()}
            >
              <Show when={voice() === 'listening'} fallback={<Mic aria-hidden="true" />}>
                <MicOff aria-hidden="true" />
              </Show>
            </ActionButton>
          </Show>
        )
      case 'cwd':
        return (
          <Show when={props.cwd}>
            {(cwd) => (
              <ExpandingChip
                chip="cwd"
                icon={<Folder aria-hidden="true" />}
                short={folderName(cwd())}
                full={displayPath(cwd())}
                copy={cwd()}
                what="path"
              />
            )}
          </Show>
        )
      case 'branch':
        return (
          <Show when={props.branch}>
            {(branch) => (
              <ExpandingChip
                chip="branch"
                icon={<GitBranch aria-hidden="true" />}
                short={branch()}
                full={branch()}
                what="branch name"
              />
            )}
          </Show>
        )
      case 'node':
        return (
          <Show when={props.nodeVersion}>
            {(version) => (
              <span class="dev-terminal-chip" data-chip="node" title="Node.js on the shell's PATH">
                <Hexagon aria-hidden="true" />
                {version()}
              </span>
            )}
          </Show>
        )
      case 'elapsed':
        return (
          <Show when={props.startedAt}>
            {(since) => (
              <span class="dev-terminal-chip" data-chip="elapsed">
                <Timer aria-hidden="true" />
                <Elapsed since={since()} />
              </span>
            )}
          </Show>
        )
      case 'rich-input':
        return (
          <ActionButton
            type="button"
            variant="outline"
            size="icon-xs"
            tooltip="Compose a prompt"
            aria-label="Compose a prompt"
            onClick={() => setComposing(true)}
          >
            <MessageSquareText aria-hidden="true" />
          </ActionButton>
        )
      case 'interrupt':
        return (
          <ActionButton
            type="button"
            variant="outline"
            size="icon-xs"
            tooltip="Interrupt (Ctrl+C)"
            aria-label="Interrupt the agent"
            onClick={() => props.onInterrupt()}
          >
            <CircleStop aria-hidden="true" />
          </ActionButton>
        )
      case 'settings':
        return (
          <ActionButton
            type="button"
            variant="outline"
            size="icon-xs"
            tooltip="Toolbar settings"
            aria-label="Toolbar settings"
            onClick={openTerminalSettings}
          >
            <SlidersHorizontal aria-hidden="true" />
          </ActionButton>
        )
    }
  }

  return (
    <div
      class="dev-terminal-agent-toolbar"
      role="toolbar"
      aria-label={props.agent ? `${props.agent.name} toolbar` : 'Terminal toolbar'}
      data-terminal-agent-toolbar=""
    >
      <div class="dev-terminal-agent-toolbar-side" data-side="left">
        <For each={agentToolbarSide(toolbarPreferences(), 'left')}>{(item) => render(item)}</For>
      </div>
      <div class="dev-terminal-agent-toolbar-side" data-side="right">
        <For each={agentToolbarSide(toolbarPreferences(), 'right')}>{(item) => render(item)}</For>
      </div>
      <Dialog open={composing()} onOpenChange={setComposing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Prompt for {props.agent?.name ?? 'the terminal'}</DialogTitle>
            <DialogDescription>Sent to the agent as one paste, then Enter.</DialogDescription>
          </DialogHeader>
          <Textarea
            rows={8}
            aria-label={`Prompt for ${props.agent?.name ?? 'the terminal'}`}
            value={text()}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                send()
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setComposing(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={text().trim() === ''} onClick={send}>
              Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
