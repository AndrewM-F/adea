// Pure projections and caches for Settings › Source control: one snapshot of everything the
// panel draws per state/props change, stable worktree folder choices, and the worktree shortcut
// keys resolved once per shortcut registry/platform.
import { effectiveShortcuts, shortcutRows } from '@adea-ai/dev-view/shortcuts'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { EXECUTION_MODE_LABELS, type ExecutionMode } from '@adea-ai/types/execution-mode'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'

import type { WorkspacePreferences, WorktreeLocation } from './platform'

/**
 * Whether sessions on this computer get worktrees, on every OS: a chosen execution mode
 * decides (Worktree yes, Local and Sandbox no), else the legacy switch, where 'auto' follows the
 * runtime (on without one).
 */
export function effectiveWorktreesOn(input: {
  executionMode: ExecutionMode | null
  worktrees: WorkspacePreferences['worktrees']
  state?: GitButlerState
}): boolean {
  return resolveWorktreesOn(input.executionMode, input.worktrees, input.state)
}

const resolveWorktreesOn = (
  executionMode: ExecutionMode | null,
  worktrees: WorkspacePreferences['worktrees'],
  state: GitButlerState | undefined
): boolean => {
  if (executionMode) return executionMode === 'worktree'
  if (worktrees !== 'auto') return worktrees === 'on'
  return state?.worktrees ?? true
}

export type SourceControlView = Readonly<{
  gitbutlerState: GitButlerState['gitbutler']['state'] | undefined
  installedVersion: string
  installedPath: string
  installedSupported: boolean
  installState: GitButlerState['install']['state'] | undefined
  installPercent: number
  installFailed: boolean
  installFailedMessage: string | undefined
  metricsPending: boolean
  worktreesOn: boolean
  modeLabel: string
}>

/** Everything the GitButler panel draws, derived once from the runtime state and preferences. */
export function projectSourceControlView(
  state: GitButlerState | undefined,
  executionMode: ExecutionMode | null,
  worktrees: WorkspacePreferences['worktrees']
): SourceControlView {
  const gitbutler = state?.gitbutler
  const install = state?.install
  const installed = gitbutler?.state === 'installed' ? gitbutler : undefined
  const installing = install?.state === 'installing' ? install : undefined
  const installFailed = install?.state === 'failed' ? install : undefined
  const worktreesOn = resolveWorktreesOn(executionMode, worktrees, state)
  return {
    gitbutlerState: gitbutler?.state,
    installedVersion: installed?.version ?? '',
    installedPath: installed?.path ?? '',
    installedSupported: installed?.supported ?? false,
    installState: install?.state,
    installPercent: installing?.percent ?? 0,
    installFailed: installFailed !== undefined,
    installFailedMessage: installFailed?.message,
    metricsPending: installed !== undefined && state?.metrics === 'pending',
    worktreesOn,
    modeLabel: executionMode
      ? EXECUTION_MODE_LABELS[executionMode]
      : worktreesOn
        ? 'Worktree'
        : 'Local',
  }
}

/** Whether two projected views draw the same DOM, so an unchanged poll can keep its state. */
export function sameSourceControlView(left: SourceControlView, right: SourceControlView): boolean {
  return (
    left.gitbutlerState === right.gitbutlerState &&
    left.installedVersion === right.installedVersion &&
    left.installedPath === right.installedPath &&
    left.installedSupported === right.installedSupported &&
    left.installState === right.installState &&
    left.installPercent === right.installPercent &&
    left.installFailed === right.installFailed &&
    left.installFailedMessage === right.installFailedMessage &&
    left.metricsPending === right.metricsPending &&
    left.worktreesOn === right.worktreesOn &&
    left.modeLabel === right.modeLabel
  )
}

export const EMPTY_WORKTREE_SHORTCUT_KEYS: readonly string[] = []

let cachedShortcutEntries: ReturnType<typeof effectiveShortcuts> | undefined
let cachedShortcutModifier = ''
let cachedShortcutKeys: readonly string[] = EMPTY_WORKTREE_SHORTCUT_KEYS

/** The New worktree chord as the person has it bound (⌘⇧N by default), cached per registry/platform. */
export function worktreeShortcutKeys(): readonly string[] {
  const entries = effectiveShortcuts()
  const modifier = platformModifierKey()
  if (entries === cachedShortcutEntries && modifier === cachedShortcutModifier)
    return cachedShortcutKeys
  cachedShortcutEntries = entries
  cachedShortcutModifier = modifier
  cachedShortcutKeys =
    shortcutRows(
      entries.filter((entry: { id: string }) => entry.id === 'dev.new-worktree'),
      modifier
    ).at(0)?.keys ?? EMPTY_WORKTREE_SHORTCUT_KEYS
  return cachedShortcutKeys
}

/** The two folders ADEA offers, as the runtime places worktrees in them (./location in the shell). */
const WORKTREE_LOCATION_PATHS: Readonly<Record<Exclude<WorktreeLocation, 'custom'>, string>> = {
  project: '<project>/.adea/worktrees',
  home: '~/.adea/worktrees/<project>',
}

const WORKTREE_LOCATION_LABELS: Readonly<Record<Exclude<WorktreeLocation, 'custom'>, string>> = {
  project: 'In the project',
  home: 'In your home folder',
}

/** The select's last entry: not a location, the action that picks one. */
export const CHOOSE_FOLDER = 'choose'

export type WorktreeFolderOption = Readonly<{ value: string; label: string }>

const PROJECT_OPTION: WorktreeFolderOption = {
  value: 'project',
  label: `${WORKTREE_LOCATION_LABELS.project} · ${WORKTREE_LOCATION_PATHS.project}`,
}
const HOME_OPTION: WorktreeFolderOption = {
  value: 'home',
  label: `${WORKTREE_LOCATION_LABELS.home} · ${WORKTREE_LOCATION_PATHS.home}`,
}
const CHOOSE_OPTION: WorktreeFolderOption = { value: CHOOSE_FOLDER, label: 'Choose folder…' }

export type WorktreeFolderView = Readonly<{
  selected: 'project' | 'home' | 'custom'
  options: readonly WorktreeFolderOption[]
  folderName: string
}>

/** The select's choices, selected value and shown path, with the fixed choices kept stable. */
export function projectWorktreeFolder(
  location: WorktreeLocation,
  worktreeFolder: string
): WorktreeFolderView {
  const custom = location === 'custom' && worktreeFolder ? worktreeFolder : ''
  const pattern = custom
    ? `${custom}/<project>`
    : WORKTREE_LOCATION_PATHS[location === 'home' ? 'home' : 'project']
  return {
    selected: custom ? 'custom' : location === 'home' ? 'home' : 'project',
    options: custom
      ? [PROJECT_OPTION, HOME_OPTION, { value: 'custom', label: custom }, CHOOSE_OPTION]
      : [PROJECT_OPTION, HOME_OPTION, CHOOSE_OPTION],
    folderName: `${pattern}/<name>`,
  }
}
