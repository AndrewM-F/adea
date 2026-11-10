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
import { FolderOpen, GitBranch, Plug, ServerOff, TerminalSquare } from 'lucide-solid'
import { Show, type JSX } from 'solid-js'

import { EmptyState } from '@adea-ai/ui/components/ui/empty'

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

type Copy = Readonly<{ icon: () => JSX.Element; title: string; detail: string }>

/** Title, description and glyph for each circumstance. */
const devEmptyViewCopy: Readonly<Record<DevEmptyCircumstance, Copy>> = {
  'no-runtime': {
    icon: () => <Plug aria-hidden="true" />,
    title: 'Terminal unavailable',
    detail: 'Terminals start as soon as this device’s runtime is ready. Nothing needs an account.',
  },
  'no-project': {
    icon: () => <FolderOpen aria-hidden="true" />,
    title: 'Select a project',
    detail:
      'Choose a project from the sidebar, or add one, to start a terminal in its session worktree.',
  },
  'no-session': {
    icon: () => <GitBranch aria-hidden="true" />,
    title: 'This project has no session yet',
    detail:
      'A session runs in its own worktree. Start one here, or with New session next to the project in the sidebar.',
  },
  'no-worktree': {
    icon: () => <GitBranch aria-hidden="true" />,
    title: 'This session has no worktree',
    detail: 'A terminal runs inside a session worktree. Pick another session, or start a new one.',
  },
  'no-terminal': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'No terminal open',
    detail: 'Start a fresh terminal for the selected session.',
  },
  'terminal-freed': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'No terminal open',
    detail: 'The terminal was closed and its instance ended, so it no longer uses memory.',
  },
  'terminal-kept': {
    icon: () => <TerminalSquare aria-hidden="true" />,
    title: 'No terminal open',
    detail: 'The pane is closed, but the runtime kept the terminal running.',
  },
  'machine-offline': {
    icon: () => <ServerOff aria-hidden="true" />,
    title: 'Machine not connected',
    detail: 'Reconnect the machine from the Agents pane to open terminals in this folder.',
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

export function DevEmptyView(props: DevEmptyViewProps) {
  const copy = () => devEmptyViewCopy[props.circumstance]
  // One action leads. With a terminal to start, that is the terminal; a project
  // with no session leads with New session; Add project then steps down, and
  // otherwise leads on its own.
  const newSession = () =>
    props.circumstance === 'no-session' && props.onNewSession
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
  return (
    <Show
      when={secondary()}
      fallback={
        <EmptyState
          class="h-full"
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
          class="h-full"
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
