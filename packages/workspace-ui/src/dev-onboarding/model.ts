/*
 * Dev view setup (adea#333-#335): where it is, what was chosen, and how it resumes. Six stages:
 * Welcome, Where (machines), How (execution mode), Agents, Make ADEA yours, First project.
 *
 * Only progress lives here, on this device. Every choice the setup makes is stored by its own
 * owner as it is made: a machine's default mode by the machine settings (#337), installs by the
 * prerequisite manager (#330) and each machine's installer (#332), the look by the existing
 * appearance and Dev view preferences. Resuming reads those owners again (it rechecks; it never
 * installs twice), so this record never holds a second copy of a setting.
 *
 * Machines are kept by their stable machine id (a folder host id). A machine reached two ways is
 * one machine in the directory (#331), so resuming resolves every stored id through the current
 * targets and keeps one entry per machine: a resume never lists a device twice.
 */
import { isExecutionMode, type ExecutionMode } from '@adea-ai/types/execution-mode'
import {
  isFolderHostId,
  LOCAL_FOLDER_HOST_ID,
  type FolderHostId,
} from '@adea-ai/types/machine-host'

export const DEV_ONBOARDING_STAGES = [
  'welcome',
  'machines',
  'execution',
  'agents',
  'personalize',
  'project',
] as const
export type DevOnboardingStage = (typeof DEV_ONBOARDING_STAGES)[number]

/**
 * - `new`: never opened.
 * - `in_progress`: opened and left somewhere; it resumes at `stage`.
 * - `opening_project`: the first project's picker is open; adding a project finishes the setup.
 * - `completed`: finished. `dismissed`: the person skipped the whole setup.
 */
export type DevOnboardingStatus =
  | 'new'
  | 'in_progress'
  | 'opening_project'
  | 'completed'
  | 'dismissed'

export type DevOnboardingState = Readonly<{
  version: 1
  status: DevOnboardingStatus
  stage: DevOnboardingStage
  /** Stages the person finished with a choice. */
  done: readonly DevOnboardingStage[]
  /** Stages the person skipped: what discovery offers again afterwards. */
  skipped: readonly DevOnboardingStage[]
  /** The machines the setup is about, This computer first unless the person left it out. */
  machines: readonly FolderHostId[]
  /** The mode chosen for every compatible machine, and the machines given their own. */
  execution: Readonly<{
    mode: ExecutionMode | null
    overrides: Readonly<Record<string, ExecutionMode>>
  }>
}>

export const DEV_ONBOARDING_STORAGE_KEY = 'adea.dev-onboarding.v1'

export const initialDevOnboarding: DevOnboardingState = Object.freeze<DevOnboardingState>({
  version: 1,
  status: 'new',
  stage: 'welcome',
  done: [],
  skipped: [],
  machines: [LOCAL_FOLDER_HOST_ID],
  execution: { mode: null, overrides: {} },
})

const isStage = (value: unknown): value is DevOnboardingStage =>
  (DEV_ONBOARDING_STAGES as readonly unknown[]).includes(value)

const STATUSES: readonly DevOnboardingStatus[] = [
  'new',
  'in_progress',
  'opening_project',
  'completed',
  'dismissed',
]

const stages = (value: unknown): DevOnboardingStage[] =>
  Array.isArray(value) ? [...new Set(value.filter(isStage))] : []

/** Reads a stored record; anything unreadable is a fresh setup, never an error. */
export function parseDevOnboarding(raw: string | null | undefined): DevOnboardingState {
  if (!raw) return initialDevOnboarding
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return initialDevOnboarding
  }
  if (!value || typeof value !== 'object') return initialDevOnboarding
  const record = value as Record<string, unknown>
  if (record.version !== 1) return initialDevOnboarding
  const machines = Array.isArray(record.machines)
    ? [...new Set(record.machines.filter(isFolderHostId))]
    : []
  const execution = (record.execution ?? {}) as Record<string, unknown>
  const overrides: Record<string, ExecutionMode> = {}
  if (execution.overrides && typeof execution.overrides === 'object')
    for (const [id, mode] of Object.entries(execution.overrides as Record<string, unknown>))
      if (isFolderHostId(id) && isExecutionMode(mode)) overrides[id] = mode
  return {
    version: 1,
    status: STATUSES.includes(record.status as DevOnboardingStatus)
      ? (record.status as DevOnboardingStatus)
      : 'new',
    stage: isStage(record.stage) ? record.stage : 'welcome',
    done: stages(record.done),
    skipped: stages(record.skipped),
    machines: machines.length > 0 ? machines : [LOCAL_FOLDER_HOST_ID],
    execution: {
      mode: isExecutionMode(execution.mode) ? execution.mode : null,
      overrides,
    },
  }
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readDevOnboarding(storage: Storage | undefined = browserStorage()) {
  try {
    return parseDevOnboarding(storage?.getItem(DEV_ONBOARDING_STORAGE_KEY))
  } catch {
    return initialDevOnboarding
  }
}

export function writeDevOnboarding(
  state: DevOnboardingState,
  storage: Storage | undefined = browserStorage()
): void {
  try {
    storage?.setItem(DEV_ONBOARDING_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Blocked storage: the setup still works for this window; it starts over next time.
  }
}

/** Whether the setup takes the Dev view's empty center. */
export function showsDevOnboarding(state: DevOnboardingState): boolean {
  return state.status !== 'completed' && state.status !== 'dismissed'
}

const next = (stage: DevOnboardingStage): DevOnboardingStage | undefined =>
  DEV_ONBOARDING_STAGES[DEV_ONBOARDING_STAGES.indexOf(stage) + 1]

const previous = (stage: DevOnboardingStage): DevOnboardingStage | undefined =>
  DEV_ONBOARDING_STAGES[DEV_ONBOARDING_STAGES.indexOf(stage) - 1]

/** Opening the setup: a new one starts at Welcome, a left one where it was left. */
export function openDevOnboarding(state: DevOnboardingState): DevOnboardingState {
  if (state.status === 'new') return { ...state, status: 'in_progress', stage: 'welcome' }
  // The project picker was closed without a project: back on the last stage.
  if (state.status === 'opening_project') return { ...state, status: 'in_progress' }
  return state
}

/**
 * Leaves `stage` forward. `done` records a choice, `skipped` a stage passed over (discovery
 * offers it later); doing a stage once skipped clears the skip.
 */
export function advanceDevOnboarding(
  state: DevOnboardingState,
  outcome: 'done' | 'skipped'
): DevOnboardingState {
  const stage = state.stage
  const done = outcome === 'done' ? [...new Set([...state.done, stage])] : [...state.done]
  const skipped =
    outcome === 'skipped'
      ? [...new Set([...state.skipped, stage])].filter((item) => !done.includes(item))
      : state.skipped.filter((item) => item !== stage)
  return {
    ...state,
    status: 'in_progress',
    stage: next(stage) ?? stage,
    done,
    skipped,
  }
}

export function backDevOnboarding(state: DevOnboardingState): DevOnboardingState {
  return { ...state, stage: previous(state.stage) ?? state.stage }
}

/** Skips the whole setup. It can be resumed from the empty Dev view. */
export function dismissDevOnboarding(state: DevOnboardingState): DevOnboardingState {
  return { ...state, status: 'dismissed' }
}

/** Resumes a dismissed setup where it was left. */
export function resumeDevOnboarding(state: DevOnboardingState): DevOnboardingState {
  return { ...state, status: 'in_progress' }
}

/** The project picker is open: the next project added finishes the setup. */
export function openingFirstProject(state: DevOnboardingState): DevOnboardingState {
  return { ...state, status: 'opening_project', stage: 'project' }
}

/** A project exists: the setup is over. Called when the Dev view lists one. */
export function finishDevOnboarding(
  state: DevOnboardingState,
  outcome: 'done' | 'skipped' = 'done'
): DevOnboardingState {
  if (state.status === 'completed') return state
  const done = outcome === 'done' ? [...new Set([...state.done, 'project' as const])] : state.done
  const skipped =
    outcome === 'skipped' ? [...new Set([...state.skipped, 'project' as const])] : state.skipped
  return { ...state, status: 'completed', stage: 'project', done, skipped }
}

/** The part of a machine target the setup reads: its id and the ids of its other routes. */
export type KnownMachine = Readonly<{ id: FolderHostId; aliases: readonly string[] }>

/**
 * The stored machine ids resolved through today's machines: an alias becomes the machine's own
 * id, a machine listed twice (or under two routes) is kept once, and a machine that is no longer
 * listed is dropped. This computer stays first. Nothing listed keeps This computer.
 */
export function resolveSetupMachines(
  stored: readonly string[],
  known: readonly KnownMachine[]
): readonly FolderHostId[] {
  const resolved: FolderHostId[] = []
  for (const id of stored) {
    const machine =
      known.find((candidate) => candidate.id === id) ??
      known.find((candidate) => candidate.aliases.includes(id))
    if (machine && !resolved.includes(machine.id)) resolved.push(machine.id)
  }
  if (resolved.length === 0) return [LOCAL_FOLDER_HOST_ID as FolderHostId]
  const local = resolved.indexOf(LOCAL_FOLDER_HOST_ID)
  if (local > 0) {
    resolved.splice(local, 1)
    resolved.unshift(LOCAL_FOLDER_HOST_ID)
  }
  return resolved
}

/**
 * Turns one machine on or off for the setup. At least one machine stays: This computer can be
 * left out only while another machine is in (remote-only control).
 */
export function toggleSetupMachine(
  machines: readonly FolderHostId[],
  id: FolderHostId
): readonly FolderHostId[] {
  if (machines.includes(id)) {
    const rest = machines.filter((machine) => machine !== id)
    return rest.length > 0 ? rest : machines
  }
  return id === LOCAL_FOLDER_HOST_ID ? [id, ...machines] : [...machines, id]
}

/** The mode a machine gets: its own override, else the one chosen for all. */
export function modeFor(state: DevOnboardingState, machineId: string): ExecutionMode | null {
  return state.execution.overrides[machineId] ?? state.execution.mode
}

/** A machine's readiness as the setup counts it. */
export type HostReadiness = 'ready' | 'needs_setup' | 'unsupported' | 'offline' | 'checking'

/** Setup continues once at least one machine is ready; the others keep their own status. */
export function canContinueWith(readiness: readonly HostReadiness[]): boolean {
  return readiness.some((state) => state === 'ready')
}

/** What discovery offers once the setup is over: the stages that were skipped, and where. */
export type DiscoveryTip = Readonly<{
  stage: DevOnboardingStage
  title: string
  /** Where it is done later, in the app's own words. */
  where: string
}>

const TIPS: Partial<Record<DevOnboardingStage, Omit<DiscoveryTip, 'stage'>>> = {
  machines: { title: 'Add a machine', where: 'Settings › Machines' },
  execution: { title: 'Choose how sessions run', where: 'Settings › Machines › Execution' },
  agents: { title: 'Install an agent', where: 'Settings › Machines › Agents' },
  personalize: { title: 'Make ADEA yours', where: 'Appearance' },
}

export function discoveryTips(state: DevOnboardingState): readonly DiscoveryTip[] {
  return DEV_ONBOARDING_STAGES.flatMap((stage) => {
    const tip = state.skipped.includes(stage) ? TIPS[stage] : undefined
    return tip ? [{ stage, ...tip }] : []
  })
}

/** Discovery as one line: each skipped step and where to find it. */
export function discoveryText(state: DevOnboardingState): string | undefined {
  const tips = discoveryTips(state)
  if (tips.length === 0) return undefined
  return tips.map((tip) => `${tip.title}: ${tip.where}.`).join(' ')
}
