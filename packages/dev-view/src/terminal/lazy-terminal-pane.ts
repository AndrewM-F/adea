/*
 * The terminal pane, loaded when the first terminal shows. The worktree, folder and peer panes all
 * take it from here, so the list of files it needs is written once.
 */
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

export const loadTerminals = () => import('./runtime-terminal-pane')

export const RuntimeTerminalPane = lazy(() =>
  loadTerminals().then((module) => ({ default: module.RuntimeTerminalPane }))
)
