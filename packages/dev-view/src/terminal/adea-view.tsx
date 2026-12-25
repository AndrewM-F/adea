// Adea view chrome around the terminal grid: block hover actions, the sticky
// header for a block whose start scrolled away, prompt chips, the input editor
// with history suggestions and Tab completion, and the agent toolbar.
//
// Clean-room: behavior described from the outside (what other block terminals show), built
// from Adea's own UI primitives. No donor UI code, names or strings.
import { matchShortcut } from '../shortcuts'
import { ToolbarActionButton } from '../toolbar-action-button'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Toolbar, ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  Boxes,
  Calendar,
  CircleStop,
  Clock,
  Copy,
  CornerDownLeft,
  Eye,
  EyeOff,
  FileOutput,
  GitCompareArrows,
  GitFork,
  GitMerge,
  GitPullRequest,
  Globe,
  Hexagon,
  Laptop,
  Layers,
  MessageSquareText,
  Plus,
  Share2,
  Ship,
  SlidersHorizontal,
  Timer,
  User,
} from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  createUniqueId,
  onCleanup,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import {
  applyCompletion,
  commonPrefix,
  completionsAt,
  inlineSuggestion,
  pathSuggestion,
  pathWord,
  typedPath,
  wantsPathCompletion,
  type Completion,
  type CompletionRequest,
} from './completions'
import type { CliAgent } from './agents'
import { FileTypeIcon } from '../file-icons/file-icon'
import { LaunchMenu, type TerminalLaunchOptions } from './toolbar-menus'
import { SourceDictationButton, type DictationSource } from '../dictation'
import { isImeComposing } from './pane-keys'
import { agentToolbarSide, toolbarPreferences, type AgentToolbarItem } from './toolbar-preferences'
import { displayPath, folderName, formatDuration, type BlockSnapshot } from './command-blocks'
import {
  formatClock,
  gitDiffSummary,
  gitStatusSummary,
  otherVcs,
  remoteLogin,
  reviewRequest,
  subshell,
  type PromptContext,
} from './prompt-context'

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

/** A block's outcome in words: `Running`, `Done · 2s`, `Exit 1`. */
export function exitLabel(block: Pick<BlockSnapshot, 'state' | 'exitCode' | 'durationMs'>): string {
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
  // The offset follows the hovered block; it is a measured value, so it is set on the element.
  let element: HTMLDivElement | undefined
  createEffect(
    () => Math.max(0, props.top),
    (top) => {
      element?.style.setProperty('--block-top', `${top}px`)
    }
  )
  return (
    <div
      ref={(node) => (element = node)}
      onMouseLeave={(event) => props.onLeave?.(event.relatedTarget)}
      class="dev-terminal-block-actions"
      data-terminal-block-actions=""
    >
      <StatusChip tone={exitTone(props.block)} label={exitLabel(props.block)} />
      <Toolbar aria-label={`Block: ${props.block.command ?? 'command'}`}>
        <ToolbarActionButton
          type="button"
          tooltip="Copy command"
          aria-label="Copy command"
          disabled={!props.block.command}
          onClick={() => props.onCopyCommand()}
        >
          <Copy aria-hidden="true" />
        </ToolbarActionButton>
        <ToolbarActionButton
          type="button"
          tooltip="Copy output"
          aria-label="Copy output"
          disabled={props.block.state === 'prompt'}
          onClick={() => props.onCopyOutput()}
        >
          <FileOutput aria-hidden="true" />
        </ToolbarActionButton>
        <ToolbarActionButton
          type="button"
          tooltip="Share block (copies Markdown)"
          aria-label="Share block as Markdown"
          disabled={!props.block.command}
          onClick={() => props.onShare()}
        >
          <Share2 aria-hidden="true" />
        </ToolbarActionButton>
        <ToolbarActionButton
          type="button"
          tooltip="Put command in the input"
          aria-label="Put command in the input"
          disabled={!props.block.command}
          onClick={() => props.onReinput()}
        >
          <CornerDownLeft aria-hidden="true" />
        </ToolbarActionButton>
      </Toolbar>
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
        class="max-w-full min-w-0"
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

/** What a screen reader hears as completions open and the arrows move through them. */
const completionStatus = (items: readonly { value: string }[], active: number): string =>
  `${items[active]?.value ?? ''}, ${active + 1} of ${items.length} completions`

export function CommandInput(props: {
  draft: string
  onDraft: (draft: string) => void
  /** Newest first. */
  history: readonly string[]
  onSend: () => void
  onHistory: (direction: 'up' | 'down') => void
  /** Ctrl+C on an empty input interrupts the terminal. */
  onInterrupt: () => void
  /** Files and folders that complete a path word, from the shell's working directory. */
  completePath?: (prefix: string) => Promise<readonly { value: string; directory: boolean }[]>
  /** The shell is PowerShell, whose words are quoted and never escaped. */
  powershell?: boolean
  /**
   * A command is running: the input keeps its place (so the screen above never resizes) but
   * takes no typing; focusing it hands focus to the terminal, where the program reads keys.
   */
  busy?: { placeholder: string; onFocus: () => void }
  /** The id of the text that says how to leave the terminal by keyboard. */
  describedBy?: string
  /**
   * A running program is asking for a password or passphrase: masks typed characters, offers a
   * reveal toggle, disables history/completions, and sends the secret on Enter.
   */
  password?: {
    prompt: string
    value: string
    onInput: (value: string) => void
    onSubmit: () => void
    onInterrupt: () => void
    ref?: (element: HTMLInputElement) => void
  }
  ref?: (element: HTMLTextAreaElement) => void
}): JSX.Element {
  let textarea: HTMLTextAreaElement | undefined
  let passwordInput: HTMLInputElement | undefined
  let completions: HTMLDivElement | undefined
  const [revealed, setRevealed] = createSignal(false)
  createEffect(
    () => props.password?.prompt,
    () => {
      setRevealed(false)
    }
  )
  const completionsId = createUniqueId()
  const [menu, setMenu] = createSignal<CompletionRequest | undefined>()
  /** Paths for a typed word, each as the shell must read it. */
  async function pathsFor(word: string) {
    const powershell = props.powershell === true
    const paths = (await props.completePath?.(typedPath(word, powershell))) ?? []
    return paths.map((path) => ({ ...path, value: pathWord(path.value, powershell) }))
  }
  const [active, setActive] = createSignal(0)
  // A path word asks the host for its files and folders, a beat after the last keystroke.
  const [pathGhost, setPathGhost] = createSignal<{ draft: string; rest: string }>()
  const ghost = createMemo(() => {
    if (menu() || props.busy) return ''
    const inline = inlineSuggestion(props.draft, props.history)
    if (inline) return inline
    const fromPath = pathGhost()
    return fromPath?.draft === props.draft ? fromPath.rest : ''
  })
  const caretAtEnd = () => !textarea || textarea.selectionStart === props.draft.length
  let pathTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(pathTimer))
  createEffect(
    () => props.draft,
    (draft) => {
      clearTimeout(pathTimer)
      // Completion follows the draft only (main's `on`); its helpers are read as they are now.
      const { completePath, history, powershell } = untrack(() => ({
        completePath: props.completePath,
        history: props.history,
        powershell: props.powershell === true,
      }))
      if (!completePath || draft.includes('\n') || inlineSuggestion(draft, history)) return
      const request = completionsAt(draft, draft.length, { history, powershell })
      if (request.word === '' || !wantsPathCompletion(request, draft)) return
      pathTimer = setTimeout(() => {
        void pathsFor(request.word).then(
          (paths) => {
            // The person kept typing: this answer is for a word that is gone.
            if (props.draft !== draft) return
            setPathGhost({ draft, rest: pathSuggestion(request.word, paths) })
          },
          () => {}
        )
      }, 120)
    }
  )

  // The chosen completion stays in view when the list scrolls.
  createEffect(
    () => (menu() ? active() : undefined),
    (index) => {
      if (index === undefined) return
      completions?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
    }
  )

  // Any edit closes the menu; Tab opens it again for the new word.
  createEffect(
    () => props.draft,
    () => {
      setMenu(undefined)
    },
    { defer: true }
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

  function accept(item: Completion, request: CompletionRequest): void {
    // A folder keeps completing inside it, so it gets no trailing space.
    const next = applyCompletion(props.draft, request, item.value, item.detail !== 'folder')
    setMenu(undefined)
    setDraft(next.draft, next.cursor)
  }

  function present(request: CompletionRequest): void {
    if (request.items.length === 0) return
    if (request.items.length === 1) {
      accept(request.items[0]!, request)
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
    const request = completionsAt(props.draft, cursor, {
      history: props.history,
      powershell: props.powershell === true,
    })
    if (!props.completePath || !wantsPathCompletion(request, props.draft)) {
      present(request)
      return
    }
    const draft = props.draft
    void pathsFor(request.word).then(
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
        accept(open.items[active()]!, open)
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

  function onPasswordKeyDown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    const pw = props.password
    if (!pw) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      pw.onSubmit()
      return
    }
    if (event.key === 'c' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      pw.onInterrupt()
    }
  }

  /** The completions open upwards over the terminal: they get the pane's room above the input. */
  function fitCompletions(element: HTMLDivElement): void {
    completions = element
    queueMicrotask(() => {
      const pane = element.closest('.dev-terminal-pane')?.getBoundingClientRect()
      const input = textarea?.getBoundingClientRect()
      if (pane && input)
        element.style.setProperty(
          '--completions-room',
          `${Math.max(48, input.top - pane.top - 12)}px`
        )
    })
  }

  return (
    <div
      class="dev-terminal-command-input"
      data-terminal-command-input=""
      data-password={props.password ? 'true' : undefined}
    >
      <Show
        when={props.password}
        fallback={
          <>
            <div class="dev-terminal-command-input-field">
              <div class="dev-terminal-command-ghost" aria-hidden="true">
                <span class="dev-terminal-command-ghost-typed">{props.draft}</span>
                <span class="dev-terminal-command-ghost-suggestion">{ghost()}</span>
              </div>
              <Textarea
                ref={(element: HTMLTextAreaElement) => {
                  textarea = element
                  // A ref is handed over once, when the element is made.
                  untrack(() => props.ref)?.(element)
                }}
                rows={Math.min(6, props.draft.split('\n').length)}
                variant="code"
                resize="none"
                spellcheck={false}
                autocapitalize="off"
                autocomplete="off"
                aria-label="Command input"
                aria-describedby={props.describedBy}
                aria-autocomplete="list"
                aria-controls={menu() ? completionsId : undefined}
                placeholder={props.busy?.placeholder ?? 'Run a command'}
                readonly={props.busy !== undefined}
                data-busy={props.busy ? 'true' : undefined}
                // Focusing it only bounces to the grid, so Tab passes over it.
                tabindex={props.busy ? -1 : undefined}
                onFocus={() => props.busy?.onFocus()}
                value={props.draft}
                onInput={(event) => props.onDraft(event.currentTarget.value)}
                onKeyDown={onKeyDown}
              />
            </div>
            {/*
              Outside the list, which only exists once open: a live region must be there first. It
              names the lit row, since the input keeps the focus.
            */}
            <span class="dev-terminal-sr" aria-live="polite">
              {menu() ? completionStatus(menu()!.items, active()) : ''}
            </span>
            <Show when={menu()}>
              {(open) => (
                <div
                  ref={fitCompletions}
                  class="dev-terminal-completions"
                  id={completionsId}
                  role="group"
                  aria-label="Completions"
                >
                  <For each={open().items}>
                    {(item, index) => (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        tabindex={-1}
                        aria-pressed={index() === active() ? 'true' : 'false'}
                        data-active={index() === active() ? 'true' : undefined}
                        onMouseDown={(event: MouseEvent) => {
                          event.preventDefault()
                          accept(item, open())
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
          </>
        }
      >
        {(pw) => (
          <div class="dev-terminal-password-field">
            <Input
              ref={(element: HTMLInputElement) => {
                passwordInput = element
                untrack(() => pw().ref)?.(element)
              }}
              type={revealed() ? 'text' : 'password'}
              size="sm"
              class="flex-1"
              spellcheck={false}
              autocapitalize="off"
              autocomplete="off"
              aria-label="Password input"
              placeholder={pw().prompt || 'Enter password'}
              value={pw().value}
              onInput={(event) => pw().onInput(event.currentTarget.value)}
              onKeyDown={onPasswordKeyDown}
            />
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip={revealed() ? 'Hide password' : 'Show password'}
              aria-label={revealed() ? 'Hide password' : 'Show password'}
              aria-pressed={revealed() ? 'true' : 'false'}
              onMouseDown={(event: MouseEvent) => event.preventDefault()}
              onClick={() => {
                setRevealed((current) => !current)
                passwordInput?.focus()
              }}
            >
              <Show when={revealed()} fallback={<Eye aria-hidden="true" />}>
                <EyeOff aria-hidden="true" />
              </Show>
            </ActionButton>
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

/**
 * One toolbar's dictation, as the host's voice client drives it (the framework's `createDictation`
 * has this shape): the shared dictation button's source.
 */
export type TerminalDictation = DictationSource

/** What the host lends the agent toolbar: speech to text and a native file picker. */
export type TerminalAgentTools = Readonly<{
  /** Makes a dictation for one toolbar; called once, inside the toolbar's owner. */
  dictation?: () => TerminalDictation
  /**
   * Absolute paths the person picked, the chooser opened in `startingFolder`; empty when they
   * cancelled. Rejects with a one-line reason when no chooser can be shown.
   */
  pickFiles?: (request?: Readonly<{ startingFolder?: string }>) => Promise<readonly string[]>
}>

/**
 * Where Attach files opens: the terminal's folder when it names one (absolute, or under `~`, which
 * the shell expands), else the shell's default.
 */
export function attachStartingFolder(cwd: string | undefined): { startingFolder?: string } {
  return cwd && /^(?:\/|~(?:$|[\\/])|[A-Za-z]:[\\/])/.test(cwd) ? { startingFolder: cwd } : {}
}

/** A path as one shell word: plain paths as they are, anything else single-quoted. */
export function shellQuote(path: string, shell?: string): string {
  // PowerShell doubles a quote inside quotes, and reads `,`, `@` and `%` bare as its own syntax.
  if (/^(?:pwsh|powershell)/i.test(shell ?? ''))
    return /^[\w:./\\-]+$/.test(path) ? path : `'${path.replaceAll("'", "''")}'`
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
      <ToolbarButton
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${props.full}. Copy ${props.what}`}
        title={`Copy ${props.what}`}
        onClick={() => void copyChip(props.copy ?? props.full, props.what)}
      >
        {props.icon}
        <span class="dev-terminal-chip-short">{props.short}</span>
        <span class="dev-terminal-chip-full">{props.full}</span>
      </ToolbarButton>
    </span>
  )
}

export type AgentToolbarProps = {
  /**
   * Top: the row above the command input, left-aligned. Bottom (default): the toolbar under it,
   * with the toolbar settings button always at its right end.
   */
  placement?: 'top' | 'bottom'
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
  /** What the shell wrapper reports about where the shell is, for the prompt chips. */
  context?: PromptContext
  /** The command running now, for the remote login and subshell chips. */
  runningCommand?: string
  /** Opens a pull or merge request in the browser. */
  onOpenLink?: (url: string) => void
  /** Quits the agent started at the shell prompt; absent when ending it would end the terminal. */
  onEndAgent?: (agent: CliAgent) => void
  onCompose: (text: string) => void
  onInterrupt: () => void
  /** Types text into the agent's input without pressing Enter. */
  onInsert: (text: string) => void
  tools?: TerminalAgentTools
  /** The terminal icon's menu: launch an agent here, or a new terminal with another shell. */
  launch?: TerminalLaunchOptions
}

/** A chip that only says something: an icon, a short value, and its meaning on hover. */
function InfoChip(props: {
  chip: string
  icon: JSX.Element
  title: string
  children: JSX.Element
}) {
  return (
    <span class="dev-terminal-chip" data-chip={props.chip} title={props.title}>
      {props.icon}
      <span class="dev-terminal-sr">{props.title}: </span>
      <span class="dev-terminal-chip-value">{props.children}</span>
    </span>
  )
}

/** The clock for the date and time chips, ticking only while one of them shows. */
function createToolbarClock(): () => Date {
  const [now, setNow] = createSignal(new Date())
  createEffect(
    () =>
      toolbarPreferences().agentToolbar.some(
        (item) => item === 'date' || item === 'time12' || item === 'time24'
      ),
    (shown) => {
      if (!shown) return
      setNow(new Date())
      const timer = setInterval(() => setNow(new Date()), 15_000)
      return () => clearInterval(timer)
    }
  )
  return now
}

export function AgentToolbar(props: AgentToolbarProps): JSX.Element {
  const [composing, setComposing] = createSignal(false)
  const [picking, setPicking] = createSignal(false)
  let pickingInFlight = false
  const now = createToolbarClock()
  const dictation = props.tools?.dictation?.()

  async function attachFiles(): Promise<void> {
    const pick = props.tools?.pickFiles
    if (!pick || pickingInFlight) return
    pickingInFlight = true
    setPicking(true)
    let paths: readonly string[]
    try {
      // The chooser opens where the terminal is: the session's folder, not the home folder.
      paths = await pick(attachStartingFolder(props.cwd))
    } catch (error) {
      // No chooser at all: say what to install rather than do nothing.
      if (error instanceof Error && error.message) toast.error(error.message)
      return
    } finally {
      pickingInFlight = false
      setPicking(false)
    }
    if (paths.length > 0)
      props.onInsert(
        `${paths.map((path) => shellQuote(path, props.agent ? undefined : props.shell)).join(' ')} `
      )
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
        // One outlined button either way: the terminal icon, or the running agent's mark. Both
        // open the launch menu, which also ends the agent when it can.
        return (
          <LaunchMenu
            {...props.launch}
            {...(props.shell ? { shell: props.shell } : {})}
            {...(props.agent
              ? {
                  running: {
                    agent: props.agent,
                    ...(props.status ? { status: props.status } : {}),
                    ...(props.onEndAgent ? { onEnd: props.onEndAgent } : {}),
                  },
                }
              : {})}
          />
        )
      case 'attach':
        return (
          <Show when={props.tools?.pickFiles}>
            <ToolbarActionButton
              type="button"
              variant="outline"
              size="icon-sm"
              tooltip="Attach files: types their paths into the agent's input"
              aria-label="Attach files"
              busy={picking()}
              busyLabel="Choosing files"
              onClick={() => void attachFiles()}
            >
              <Plus aria-hidden="true" />
            </ToolbarActionButton>
          </Show>
        )
      case 'voice':
        // The shared dictation button: what it hears is typed into the agent's input, never sent.
        return (
          <Show when={dictation}>
            {(source) => (
              <SourceDictationButton
                source={source()}
                variant="outline"
                size="icon-sm"
                // One line, so nothing it heard can run a command, with a space after it like an
                // attached path, so the next dictation starts a new word.
                onDictated={(heard) => props.onInsert(`${heard.replace(/\s+/g, ' ')} `)}
              />
            )}
          </Show>
        )
      case 'cwd':
        return (
          <Show when={props.cwd}>
            {(cwd) => (
              <ExpandingChip
                chip="cwd"
                icon={<FileTypeIcon path={cwd()} folder class="size-4" />}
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
                icon={<FileTypeIcon icon="git" class="size-4" />}
                short={branch()}
                full={branch()}
                what="branch name"
              />
            )}
          </Show>
        )
      case 'gitstatus':
        return (
          <Show when={gitStatusSummary(props.context?.gitstatus)}>
            {(status) => (
              <InfoChip
                chip="gitstatus"
                icon={<GitCompareArrows aria-hidden="true" />}
                title={`${status().ahead} ahead, ${status().behind} behind, ${status().changed} changed`}
              >
                {status().label}
              </InfoChip>
            )}
          </Show>
        )
      case 'gitdiff':
        return (
          <Show when={gitDiffSummary(props.context?.gitdiff)}>
            {(diff) => (
              <InfoChip
                chip="gitdiff"
                icon={<FileTypeIcon icon="diff" class="size-4" />}
                title={`${diff().files} files changed`}
              >
                {diff().label}
              </InfoChip>
            )}
          </Show>
        )
      case 'pr':
        return (
          <Show when={reviewRequest(props.context?.pr)}>
            {(review) => {
              const name = () =>
                `${review().kind === 'pull' ? 'Pull request' : 'Merge request'} ${review().label}`
              return (
                <span class="dev-terminal-chip-link" data-chip="pr">
                  <ToolbarActionButton
                    type="button"
                    variant="outline"
                    size="sm"
                    tooltip={`Open ${name().replace(/^./, (first) => first.toLowerCase())}`}
                    aria-label={`Open ${name()}`}
                    disabled={!review().href || !props.onOpenLink}
                    onClick={() => {
                      const href = review().href
                      if (href) props.onOpenLink?.(href)
                    }}
                  >
                    {review().kind === 'pull' ? (
                      <GitPullRequest aria-hidden="true" />
                    ) : (
                      <GitMerge aria-hidden="true" />
                    )}
                    {review().label}
                  </ToolbarActionButton>
                </span>
              )
            }}
          </Show>
        )
      case 'vcs':
        return (
          <Show when={otherVcs(props.context?.vcs)}>
            {(vcs) => (
              <InfoChip
                chip="vcs"
                icon={<GitFork aria-hidden="true" />}
                title={{ jj: 'Jujutsu', hg: 'Mercurial', svn: 'Subversion' }[vcs().tool]}
              >
                {vcs().label}
              </InfoChip>
            )}
          </Show>
        )
      case 'venv':
        return (
          <Show when={props.context?.venv}>
            {(venv) => (
              <InfoChip
                chip="venv"
                icon={<FileTypeIcon icon="python" class="size-4" />}
                title="Python virtualenv"
              >
                {venv()}
              </InfoChip>
            )}
          </Show>
        )
      case 'conda':
        return (
          <Show when={props.context?.conda}>
            {(conda) => (
              <InfoChip chip="conda" icon={<Boxes aria-hidden="true" />} title="Conda environment">
                {conda()}
              </InfoChip>
            )}
          </Show>
        )
      case 'k8s':
        return (
          <Show when={props.context?.k8s}>
            {(context) => (
              <InfoChip chip="k8s" icon={<Ship aria-hidden="true" />} title="Kubernetes context">
                {context()}
              </InfoChip>
            )}
          </Show>
        )
      case 'remote':
        return (
          <Show
            when={
              remoteLogin(props.runningCommand) ??
              (props.context?.ssh ? (props.context.host ?? 'SSH') : undefined)
            }
          >
            {(host) => (
              <InfoChip chip="remote" icon={<Globe aria-hidden="true" />} title="Remote login">
                {host()}
              </InfoChip>
            )}
          </Show>
        )
      case 'subshell':
        return (
          <Show when={subshell(props.runningCommand)}>
            {(shell) => (
              <InfoChip chip="subshell" icon={<Layers aria-hidden="true" />} title="Subshell">
                {shell()}
              </InfoChip>
            )}
          </Show>
        )
      case 'user':
        return (
          <Show when={props.context?.user}>
            {(user) => (
              <InfoChip chip="user" icon={<User aria-hidden="true" />} title="User">
                {user()}
              </InfoChip>
            )}
          </Show>
        )
      case 'host':
        return (
          <Show when={props.context?.host}>
            {(host) => (
              <InfoChip chip="host" icon={<Laptop aria-hidden="true" />} title="Host">
                {host()}
              </InfoChip>
            )}
          </Show>
        )
      case 'date':
        return (
          <InfoChip chip="date" icon={<Calendar aria-hidden="true" />} title="Date">
            {formatClock(now(), 'date')}
          </InfoChip>
        )
      case 'time12':
      case 'time24':
        return (
          <InfoChip chip={item} icon={<Clock aria-hidden="true" />} title="Time">
            {formatClock(now(), item)}
          </InfoChip>
        )
      case 'node':
        return (
          <Show when={props.nodeVersion}>
            {(version) => (
              <span class="dev-terminal-chip" data-chip="node" title="Node.js on the shell's PATH">
                <Hexagon aria-hidden="true" />
                <span class="dev-terminal-sr">Node.js: </span>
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
                <span class="dev-terminal-sr">Elapsed: </span>
                <Elapsed since={since()} />
              </span>
            )}
          </Show>
        )
      case 'rich-input':
        return (
          <ToolbarActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            tooltip="Compose a prompt"
            aria-label="Compose a prompt"
            onClick={() => setComposing(true)}
          >
            <MessageSquareText aria-hidden="true" />
          </ToolbarActionButton>
        )
      case 'interrupt':
        return (
          <ToolbarActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            tooltip="Interrupt (Ctrl+C)"
            aria-label="Interrupt the agent"
            onClick={() => props.onInterrupt()}
          >
            <CircleStop aria-hidden="true" />
          </ToolbarActionButton>
        )
    }
  }

  const placement = () => props.placement ?? 'bottom'
  const owner = () => props.agent?.name ?? 'Terminal'

  return (
    <div
      class="dev-terminal-agent-toolbar"
      data-placement={placement()}
      data-terminal-agent-toolbar={placement()}
    >
      <Toolbar
        class="min-w-0 flex-1"
        aria-label={placement() === 'top' ? `${owner()} chips` : `${owner()} toolbar`}
      >
        <div class="dev-terminal-agent-toolbar-items">
          <For each={agentToolbarSide(toolbarPreferences(), placement())}>
            {(item) => render(item)}
          </For>
        </div>
        <Show when={placement() === 'bottom'}>
          <ToolbarActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            // The settings button keeps its distance from the items.
            class="ms-2"
            tooltip="Toolbar settings"
            aria-label="Toolbar settings"
            onClick={openTerminalSettings}
          >
            <SlidersHorizontal aria-hidden="true" />
          </ToolbarActionButton>
        </Show>
      </Toolbar>
      <Dialog open={composing()} onOpenChange={setComposing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Prompt for {props.agent?.name ?? 'the terminal'}</DialogTitle>
            <DialogDescription>
              Sent to {props.agent ? 'the agent' : 'the terminal'} as one paste, then Enter.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            // A long prompt scrolls in its field, so Send stays in view.
            class="max-h-60"
            rows={8}
            aria-label={`Prompt for ${props.agent?.name ?? 'the terminal'}`}
            value={text()}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (matchShortcut(event, 'focus.submit')) {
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
