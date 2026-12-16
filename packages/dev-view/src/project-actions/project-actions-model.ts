/*
 * Project actions (adea#396): what the palette shows for each action, as plain data, so the
 * dialog stays a thin view and the wording is tested once.
 */
import type {
  ProjectAction,
  ProjectActionKind,
  ProjectActionRun,
  ProjectActionSet,
} from '@adea-ai/types/dev-runtime'

export const projectActionKindOrder: readonly ProjectActionKind[] = [
  'setup',
  'dev',
  'build',
  'test',
  'cleanup',
]

export const projectActionKindLabels: Readonly<Record<ProjectActionKind, string>> = {
  setup: 'Setup',
  dev: 'Dev',
  build: 'Build',
  test: 'Test',
  cleanup: 'Cleanup',
}

/** An argv as a person would type it, quoting only what needs it. Display only: never run. */
export function commandPreview(argv: readonly string[]): string {
  return argv
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(' ')
}

export type ActionStatusTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'pending'

export type ActionStatus = Readonly<{ label: string; tone: ActionStatusTone; detail?: string }>

/** The newest run of each action, from a newest-first run list. */
export function latestRuns(
  runs: readonly ProjectActionRun[]
): ReadonlyMap<string, ProjectActionRun> {
  const latest = new Map<string, ProjectActionRun>()
  for (const run of runs) if (!latest.has(run.actionId)) latest.set(run.actionId, run)
  return latest
}

/** One status per action: what stops it running first, else its last run. */
export function actionStatus(
  action: ProjectAction,
  run: ProjectActionRun | undefined
): ActionStatus {
  if (run?.state === 'running') return { label: 'Running', tone: 'pending' }
  if (action.disabled)
    return {
      label: 'Off',
      tone: 'neutral',
      detail: 'Turned off for this project on this computer.',
    }
  if (action.approval === 'required')
    return {
      label: 'Needs approval',
      tone: 'warning',
      detail: 'ADEA runs a repository action only after you approve it.',
    }
  if (action.approval === 'changed')
    return {
      label: 'Changed',
      tone: 'warning',
      detail: 'The action changed since you approved it. Review it and approve it again.',
    }
  if (run?.state === 'failed')
    return { label: 'Failed', tone: 'danger', ...(run.failure ? { detail: run.failure } : {}) }
  if (run?.state === 'cancelled') return { label: 'Stopped', tone: 'neutral' }
  if (run?.state === 'completed') return { label: 'Done', tone: 'success' }
  return { label: action.isDefault ? 'Default' : 'Ready', tone: 'info' }
}

/** Actions grouped by kind, in the fixed kind order; empty kinds are left out. */
export function groupActions(
  actions: readonly ProjectAction[]
): readonly Readonly<{ kind: ProjectActionKind; label: string; actions: ProjectAction[] }>[] {
  return projectActionKindOrder
    .map((kind) => ({
      kind,
      label: projectActionKindLabels[kind],
      actions: actions.filter((action) => action.kind === kind),
    }))
    .filter((group) => group.actions.length > 0)
}

/** The selected action after a reload: the same id if it is still there, else the first default. */
export function keepSelection(
  set: ProjectActionSet | undefined,
  selectedId: string | undefined
): string | undefined {
  if (!set) return undefined
  if (selectedId && set.actions.some((action) => action.id === selectedId)) return selectedId
  return (set.actions.find((action) => action.isDefault) ?? set.actions[0])?.id
}

/** Whether a run list still has a run going, so the dialog keeps reading it. */
export function anyRunning(runs: readonly ProjectActionRun[]): boolean {
  return runs.some((run) => run.state === 'running')
}

/** A starting manifest for a repository that has none; shown, never written by ADEA. */
export const exampleManifest = `{
  "version": 1,
  "actions": [
    { "id": "install", "label": "Install dependencies", "kind": "setup", "argv": ["bun", "install"] },
    { "id": "dev", "label": "Start the dev server", "kind": "dev", "argv": ["bun", "run", "dev"], "env": ["PORT"] },
    { "id": "test", "label": "Run the tests", "kind": "test", "argv": ["bun", "test"] }
  ],
  "defaults": { "dev": "dev", "test": "test" },
  "worktree": { "setup": ["install"] }
}`
