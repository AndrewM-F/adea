import { matchShortcut } from './shortcuts'

/**
 * Centrally registered Dev keyboard shortcuts. Every handler is registered on
 * one target and removed on dispose so a pane unmount can never leak global
 * listeners into terminal/editor keymaps. Shortcuts ignore editable targets.
 */
export type DevShortcutActions = {
  toggleFocusMode(): void
  /** Moves the focused center leaf relative to its reading-order neighbor. */
  moveFocusedPane(input: { step: 1 | -1; direction: 'row' | 'column' }): void
  /**
   * Opens the sidebar's New worktree popover for the selected (or first) project. Does nothing
   * while the Worktrees switch is off (GitButler mode).
   */
  newWorktree(): void
}

export function isEditableTarget(target: EventTarget | null): boolean {
  // Duck-typed so the same module runs in Bun tests without DOM globals.
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null
  if (!element || typeof element !== 'object') return false
  const tag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true
  )
}

export type DevShortcut = Readonly<{
  id: string
  test(event: KeyboardEvent): boolean
  run(event: KeyboardEvent): void
}>

export function devShortcuts(actions: DevShortcutActions): readonly DevShortcut[] {
  const move = (id: string, step: 1 | -1, direction: 'row' | 'column'): DevShortcut => ({
    id,
    test: (event) => matchShortcut(event, id),
    run: (event) => {
      event.preventDefault()
      actions.moveFocusedPane({ step, direction })
    },
  })
  return [
    {
      id: 'dev.focus-mode',
      test: (event) => matchShortcut(event, 'dev.focus-mode'),
      run: (event) => {
        event.preventDefault()
        actions.toggleFocusMode()
      },
    },
    {
      id: 'dev.new-worktree',
      test: (event) => matchShortcut(event, 'dev.new-worktree'),
      run: (event) => {
        event.preventDefault()
        actions.newWorktree()
      },
    },
    move('dev.pane-move-right', 1, 'row'),
    move('dev.pane-move-left', -1, 'row'),
    move('dev.pane-move-down', 1, 'column'),
    move('dev.pane-move-up', -1, 'column'),
  ]
}

export function createDevKeyboardController(options: {
  target: EventTarget
  actions: DevShortcutActions
}): { dispose(): void } {
  const shortcuts = devShortcuts(options.actions)
  const handler = (event: Event) => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.repeat || isEditableTarget(keyEvent.target)) return
    const shortcut = shortcuts.find((candidate) => candidate.test(keyEvent))
    if (shortcut) shortcut.run(keyEvent)
  }
  options.target.addEventListener('keydown', handler)
  return {
    dispose() {
      options.target.removeEventListener('keydown', handler)
    },
  }
}
