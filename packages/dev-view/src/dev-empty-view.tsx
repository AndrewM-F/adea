/*
 * The Dev center's one standardized placeholder view. Every circumstance in
 * which a center pane cannot show a live terminal — the runtime is not ready,
 * no project is selected, the session has no worktree, or the terminal was
 * closed — renders through this one composed view: a glyph, a title, a
 * description and up to two actions, all chosen by the circumstance. Add a
 * circumstance to `devEmptyViewCopy` rather than composing a new empty state in
 * the host, so the center never grows a second shape.
 *
 * The composition is the published EmptyState (glyph tile, heading, detail,
 * primary and secondary action); presentation is its own, with no Dev-specific
 * paragraph styling.
 */
import {
  FolderOpen,
  GitBranch,
  Plug,
  ServerOff,
  TerminalSquare,
  TriangleAlert,
} from '@lucide/solid'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyState,
} from '@adea-ai/ui/components/ui/empty'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { Kbd, KbdGroup } from '@adea-ai/ui/components/ui/kbd'

import { followShortcuts } from './shortcut-tooltip'
import { effectiveShortcuts, shortcutRows } from './shortcuts'

/** Why a center pane has no live terminal. */
type DevEmptyCircumstance =
  /** The runtime has not reported a scope for this device yet. */
  | 'no-runtime'
  /** No project is selected, so there is no worktree to run in. */
  | 'no-project'
  /** A project is selected but has no live session, so there is no worktree to run in yet. */
  | 'no-session'
  /** The selected session is not bound to a worktree. */
  | 'no-worktree'
  /** A project and session are selected but this pane has no terminal. */
  | 'no-terminal'
  /** The pane was just closed and its runtime instance was ended. */
  | 'terminal-freed'
  /** The pane was just closed but the runtime kept the instance running. */
  | 'terminal-kept'
  /** The machine holding an approved folder is not connected. */
  | 'machine-offline'
  /** The project's last session start failed; the detail says why. */
  | 'start-failed'

type Copy = Readonly<{ icon: () => JSX.Element; title: string; detail: string }>

/** Title, description and glyph for each circumstance. */
const devEmptyViewCopy: Readonly<Record<DevEmptyCircumstance, Copy>> = {
  'no-runtime': {
    icon: () => <Plug aria-hidden="true" />,
    title: 'Terminal unavailable',
    detail: 'Terminals start when this device’s runtime is ready.',
  },
  'no-project': {
    icon: () => <FolderOpen class="text-primary" aria-hidden="true" />,
    title: 'Select a project',
    detail: 'Pick or add a project to start a terminal.',
  },
  'no-session': {
    icon: () => <GitBranch aria-hidden="true" />,
    title: 'This project has no session yet',
    detail: 'Start a session to begin.',
  },
  'no-worktree': {
    icon: () => <GitBranch aria-hidden="true" />,
    title: 'This session has no worktree',
    detail: 'Pick a session or start a new one.',
  },
  'no-terminal': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'ADEA',
    detail: 'No terminal open. Start a new session.',
  },
  'terminal-freed': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'ADEA',
    detail: 'Terminal closed. No terminal open. Start a new session.',
  },
  'terminal-kept': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'ADEA',
    detail: 'Pane closed. The terminal is still running. Start a new session.',
  },
  'machine-offline': {
    icon: () => <ServerOff aria-hidden="true" />,
    title: 'Machine not connected',
    detail: 'Reconnect the machine from the Agents pane.',
  },
  'start-failed': {
    icon: () => <TriangleAlert class="text-destructive" aria-hidden="true" />,
    title: 'Session didn’t start',
    detail: 'Start a session to try again.',
  },
}

export type DevEmptyViewProps = {
  circumstance: DevEmptyCircumstance
  /** Names what the circumstance is about, such as the machine, when the stock detail is too general. */
  detail?: string
  /**
   * Starts a fresh terminal in the selected session's worktree and binds it on
   * this leaf. Omitted when the runtime does not grant terminal management or
   * the host cannot create one here, so the view never offers a dead action.
   */
  onNewTerminal?: () => void
  /** Disables the new-terminal action while its create command is in flight. */
  newTerminalPending?: boolean
  /** Opens the sidebar's add-project panel; omitted when no panel is mounted. */
  onAddProject?: () => void
  /**
   * Starts New session for the selected project, as its sidebar row does. A project with no
   * session leads with it, so the button matches what the copy asks for (#244).
   */
  onNewSession?: () => void
}

/** The terminal placeholder's own circumstances: the brand, a large glyph and shortcut hints. */
const TERMINAL_HOME: ReadonlySet<DevEmptyCircumstance> = new Set([
  'no-terminal',
  'terminal-freed',
  'terminal-kept',
])

/** Shortcuts worth knowing from an empty terminal pane. */
const HOME_SHORTCUTS = [
  'dev.new-terminal',
  'dev.new-agent-terminal',
  'app.search',
  'dev.new-worktree',
  'app.sidebar',
  'dev.pane-move',
  'app.settings',
]

const modLabel = () =>
  typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform) ? '⌘' : 'Ctrl'

const homeShortcutRows = () => {
  followShortcuts()
  return shortcutRows(effectiveShortcuts(), modLabel())
    .filter((row) => HOME_SHORTCUTS.includes(row.id) && row.keys.length > 0)
    .toSorted((a, b) => HOME_SHORTCUTS.indexOf(a.id) - HOME_SHORTCUTS.indexOf(b.id))
}

function TerminalHome(props: {
  detail: string
  primary?: { label: string; run: () => void }
  secondary?: { label: string; run: () => void }
}) {
  return (
    <Empty
      class="h-full justify-center-safe overflow-y-auto"
      role="status"
      aria-live="polite"
      data-dev-empty="terminal-home"
    >
      <EmptyHeader>
        <TerminalSquare class="size-14 text-primary" stroke-width={1.5} aria-hidden="true" />
        <Heading as="h2" size="display">
          ADEA
        </Heading>
        <EmptyDescription>{props.detail}</EmptyDescription>
      </EmptyHeader>
      <Show when={props.primary || props.secondary}>
        <EmptyContent class="flex-row flex-wrap justify-center">
          <Show when={props.primary}>
            {(primary) => (
              <ActionButton tooltip={primary().label} onClick={() => primary().run()}>
                {primary().label}
              </ActionButton>
            )}
          </Show>
          <Show when={props.secondary}>
            {(secondary) => (
              <ActionButton
                variant="secondary"
                tooltip={secondary().label}
                onClick={() => secondary().run()}
              >
                {secondary().label}
              </ActionButton>
            )}
          </Show>
        </EmptyContent>
      </Show>
      <dl class="grid grid-cols-2 items-center gap-x-6 gap-y-2 text-sm text-muted-foreground">
        <For each={homeShortcutRows()}>
          {(row) => (
            <>
              <dt>{row.label}</dt>
              <dd class="flex justify-end">
                <KbdGroup>
                  <For each={row.keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                </KbdGroup>
              </dd>
            </>
          )}
        </For>
      </dl>
    </Empty>
  )
}

export function DevEmptyView(props: DevEmptyViewProps) {
  const copy = () => devEmptyViewCopy[props.circumstance]
  // One action leads. With a terminal to start, that is the terminal; a project
  // with no session leads with New session; Add project then steps down, and
  // otherwise leads on its own.
  const newSession = () =>
    (props.circumstance === 'no-session' || props.circumstance === 'start-failed') &&
    props.onNewSession
      ? { label: 'New session', run: () => props.onNewSession?.() }
      : undefined
  const primary = () =>
    props.onNewTerminal
      ? {
          label: 'New terminal',
          run: () => {
            if (!props.newTerminalPending) props.onNewTerminal?.()
          },
        }
      : (newSession() ??
        (props.onAddProject
          ? { label: 'Add project', run: () => props.onAddProject?.() }
          : undefined))
  const secondary = () =>
    (props.onNewTerminal || newSession()) && props.onAddProject
      ? { label: 'Add project', run: () => props.onAddProject?.() }
      : undefined
  if (TERMINAL_HOME.has(props.circumstance))
    return (
      <TerminalHome
        detail={props.detail ?? copy().detail}
        {...(primary() ? { primary: primary()! } : {})}
        {...(secondary() ? { secondary: secondary()! } : {})}
      />
    )
  return (
    <Show
      when={secondary()}
      fallback={
        <EmptyState
          class="h-full justify-center-safe overflow-y-auto"
          announceAs="status"
          headingLevel={2}
          icon={copy().icon()}
          title={copy().title}
          detail={props.detail ?? copy().detail}
          action={primary()?.run}
          actionLabel={primary()?.label}
        />
      }
    >
      {(second) => (
        <EmptyState
          class="h-full justify-center-safe overflow-y-auto"
          announceAs="status"
          headingLevel={2}
          icon={copy().icon()}
          title={copy().title}
          detail={props.detail ?? copy().detail}
          action={primary()?.run}
          actionLabel={primary()?.label}
          secondaryAction={second().run}
          secondaryActionLabel={second().label}
        />
      )}
    </Show>
  )
}
