import {
  DECISION_RESOLUTION_CONTRACT_VERSION,
  type DecisionLayerResolution,
  type DecisionLayerClient,
  type DecisionLayerOutcome,
  type DecisionPins,
  type DecisionResolutionRequest,
  resolveDecisionLayer,
} from './decision-layer'

export * from './decision-layer'
export * from './model-options'

export type ComposerMode = 'auto' | 'customize'

export type ComposerAgentProfile = Readonly<{
  id: string
  versionId?: string
  label: string
}>

export type ComposerPinOption = Readonly<{ id: string; label: string }>

/**
 * A model the host offers for the Customize pin. `provider` groups it in the
 * selector (absent: one "Models" group); `disabledReason` is the host's reason the
 * model cannot be pinned right now (plan, quota, region), shown beside it.
 */
export type ComposerModelOption = ComposerPinOption &
  Readonly<{ provider?: string; description?: string; disabledReason?: string }>

/** One harness with the models it offers, for the tabbed harness and model selector. */
export type ComposerHarnessModels = Readonly<{
  id: string
  label: string
  models: readonly ComposerModelOption[]
}>

export type ComposerCustomization = Readonly<{
  harnessOptions: readonly ComposerPinOption[]
  modelOptions: readonly ComposerModelOption[]
  /**
   * Every harness on offer with its own models, in the host's order. When given, the composer
   * shows one selector (a tab per harness above a search box and that harness's models) in place
   * of the separate harness and model pins.
   */
  harnessModels?: readonly ComposerHarnessModels[]
  /**
   * Registered execution locations the user may pin (#37/#186). Omitted when
   * the host knows no registered runtimes, in which case the composer simply
   * does not offer a location choice.
   */
  runtimeOptions?: readonly ComposerPinOption[]
  /**
   * The reasoning levels the chosen harness takes. Omitted or empty when it has no such control,
   * in which case the composer does not show one: a level is never offered to a harness that would
   * ignore it.
   */
  effortOptions?: readonly ComposerPinOption[]
  harnessId?: string
  modelId?: string
  effortId?: string
  runtimeDefinitionId?: string
  onHarnessChange?: (harnessId: string) => void
  onModelChange?: (modelId: string) => void
  onEffortChange?: (effortId: string | undefined) => void
  onRuntimeChange?: (runtimeDefinitionId: string) => void
}>

export type ComposerPreferences = Readonly<{
  schemaVersion: 1
  accountId: string
  workspaceId: string
  projectId: string
  mode: ComposerMode
  agentProfileId?: string
  favorites: readonly string[]
  recents: readonly string[]
}>

export type ComposerPreferenceStore = Readonly<{
  read(key: string): string | undefined
  write(key: string, value: string): void
}>

export function composerPreferenceKey(scope: {
  accountId: string
  workspaceId: string
  projectId: string
}): string {
  return `adea.chat.composer.v1:${scope.accountId}:${scope.workspaceId}:${scope.projectId}`
}

/** Serialize only non-secret composer choices; credentials never enter this record. */
export function saveComposerPreferences(
  store: ComposerPreferenceStore,
  preferences: ComposerPreferences
): void {
  store.write(
    composerPreferenceKey(preferences),
    JSON.stringify({
      schemaVersion: 1,
      accountId: preferences.accountId,
      workspaceId: preferences.workspaceId,
      projectId: preferences.projectId,
      mode: preferences.mode,
      ...(preferences.agentProfileId ? { agentProfileId: preferences.agentProfileId } : {}),
      favorites: [...preferences.favorites],
      recents: [...preferences.recents],
    })
  )
}

export function loadComposerPreferences(
  store: ComposerPreferenceStore,
  scope: Pick<ComposerPreferences, 'accountId' | 'workspaceId' | 'projectId'>
): ComposerPreferences | undefined {
  const raw = store.read(composerPreferenceKey(scope))
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<ComposerPreferences>
    if (
      value.schemaVersion !== 1 ||
      value.accountId !== scope.accountId ||
      value.workspaceId !== scope.workspaceId ||
      value.projectId !== scope.projectId ||
      (value.mode !== 'auto' && value.mode !== 'customize') ||
      !Array.isArray(value.favorites) ||
      !Array.isArray(value.recents)
    )
      return undefined
    return {
      schemaVersion: 1,
      ...scope,
      mode: value.mode,
      ...(typeof value.agentProfileId === 'string' ? { agentProfileId: value.agentProfileId } : {}),
      favorites: value.favorites.filter((item): item is string => typeof item === 'string'),
      recents: value.recents.filter((item): item is string => typeof item === 'string'),
    }
  } catch {
    return undefined
  }
}

export type ComposerDecisionInputs = Omit<
  DecisionResolutionRequest,
  'contractVersion' | 'explicitPins' | 'mode'
> &
  Readonly<{
    mode: ComposerMode
    explicitPins?: DecisionPins
  }>

function hasPins(pins: DecisionPins | undefined): boolean {
  return pins !== undefined && Object.keys(pins).length > 0
}

/**
 * Human label for the execution location a resolution selected (#37/#186). The
 * location policy decides *whether* a location may run; this is the surface
 * that shows the user which one actually did, so an execution never appears to
 * have run somewhere it did not.
 */
export function resolvedLocationLabel(resolution: DecisionLayerResolution): string {
  return resolution.resolution.runtime.host === 'vps' ? 'Your VPS' : 'This device'
}

/** Build the exact #558 request; Auto never accepts local selection pins. */
export function buildComposerDecisionRequest(
  input: ComposerDecisionInputs
): DecisionResolutionRequest {
  if (input.objective.trim().length === 0) throw new Error('A launch objective is required.')
  if (input.mode === 'auto' && hasPins(input.explicitPins))
    throw new Error('Auto mode cannot carry explicit selection pins.')
  return {
    contractVersion: DECISION_RESOLUTION_CONTRACT_VERSION,
    caller: input.caller,
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    correlation: input.correlation,
    requestedAt: input.requestedAt,
    objective: input.objective.trim(),
    mode: input.mode,
    agentProfile: input.agentProfile,
    availableRuntimes: input.availableRuntimes,
    entitlements: input.entitlements,
    requiredCapabilities: input.requiredCapabilities,
    ...(input.availableSkills !== undefined ? { availableSkills: input.availableSkills } : {}),
    costLatencyPreference: input.costLatencyPreference,
    projectDefaults: input.projectDefaults,
    profileDefaults: input.profileDefaults,
    explicitPins: input.mode === 'customize' ? (input.explicitPins ?? {}) : {},
  }
}

export type ComposerDecisionConsumer = Readonly<{
  client: DecisionLayerClient
  /** The host performs the existing #400 create/launch transaction here. */
  onResolved: (
    resolution: DecisionLayerResolution,
    request: DecisionResolutionRequest
  ) => void | Promise<void>
  onOutcome?: (outcome: DecisionLayerOutcome) => void
}>

export async function resolveAndLaunchComposer(
  consumer: ComposerDecisionConsumer,
  request: DecisionResolutionRequest
): Promise<DecisionLayerOutcome> {
  const outcome = await resolveDecisionLayer(consumer.client, request)
  consumer.onOutcome?.(outcome)
  if (outcome.kind === 'resolved') await consumer.onResolved(outcome.resolution, request)
  return outcome
}
