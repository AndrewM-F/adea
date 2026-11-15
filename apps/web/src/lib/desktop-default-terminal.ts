// The terminal app a worktree opens in, shared by Settings (which sets it) and the Dev sidebar
// (which offers "Open in <terminal>"). The shell holds the choice; this keeps the latest answer in a
// signal so a change in Settings reaches the sidebar without a reload.
import type { DefaultTerminalService, DefaultTerminalState } from '@adea-ai/workspace-ui/platform'
import { createSignal } from 'solid-js'

import { invoke } from './desktop-bridge'

export type DefaultTerminalChoice = Readonly<{ id: string; label: string; icon?: string }>

const [state, setState] = createSignal<DefaultTerminalState | undefined>()

/** The chosen terminal while it is installed; undefined when none is chosen or it is not known yet. */
export function defaultTerminalChoice(): DefaultTerminalChoice | undefined {
  const current = state()
  return current?.installed.find((terminal) => terminal.id === current.selected)
}

const remember = (next: DefaultTerminalState): DefaultTerminalState => {
  setState(next)
  return next
}

export const desktopDefaultTerminalService: DefaultTerminalService = Object.freeze({
  get: async () => remember(await invoke<DefaultTerminalState>('default_terminal_get')),
  set: async (id: string | null) =>
    remember(await invoke<DefaultTerminalState>('default_terminal_set', { id })),
})
