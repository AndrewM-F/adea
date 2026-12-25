import { buildDevCommand } from '@adea-ai/dev-view/browser'
import { executeChatCommand } from '@adea-ai/dev-view/chat/model'
import {
  buildComposerDecisionRequest,
  createControlPlaneDecisionLayerClient,
  type ComposerCustomization,
  type ComposerDecisionConsumer,
  DecisionLayerDeniedError,
  type DecisionLayerResolution,
  type DecisionPins,
  type DecisionResolutionRequest,
} from '@adea-ai/dev-view/chat/composer'
import type {
  AgentChoices,
  ChatConversation,
  ChatConversationModel,
  ConversationLaunchInput,
} from '@adea-ai/dev-view/chat/model'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { harnessFamilyOrder, harnessOrder } from '@adea-ai/workspace-ui/harness-order'
import { harnessDisplayName } from '@adea-ai/dev-view/harness-mark'
import type { CostLatencyPreference } from '@adea-ai/workspace-ui/lead-model-ranking'
import type { RuntimeConnectionInventorySnapshot, Scope } from '@adea-ai/types/dev-runtime'
import {
  defaultEffortLevel,
  DEVICE_LEAD_PROFILE_PIN,
  HARNESS_EFFORT_LABELS,
  offeredEffortLevels,
  takesTerminalModel,
} from '@adea-ai/types'

/**
 * The families a machine can launch. Auto prefers them in the order the person arranged in
 * Settings › Machines › Harnesses (Pi first until they choose their own).
 */
const FAMILY_ORDER = harnessFamilyOrder
/** The launchable families in the person's order; any family the order lacks follows in the default. */
function preferredFamilies(): string[] {
  return harnessOrder.current().filter((family) => FAMILY_ORDER.some((known) => known === family))
}
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const PROFILE_ID = /^prf_[0-9A-HJKMNP-TV-Z]{26}$/
const PROFILE_VERSION_ID = /^pfv_[0-9A-HJKMNP-TV-Z]{26}$/
/** The envelope's caller is fixed by the device credential; the shell overwrites this anyway. */
const CALLER = 'svc_agent-hq'
const MAX_OBJECTIVE_CHARS = 4096
const MAX_PROMPT_CHARS = 65536

export type LaunchInstallation = Readonly<{
  id: string
  family: string
  name: string
  /** The harness speaks ACP here, so it runs as its own process and streams its replies. */
  acp: boolean
  models: readonly Readonly<{ id: string; displayName: string; capabilities: readonly string[] }>[]
}>

/** Whether a launch runs in a terminal (always, without ACP) whose harness ignores a named model. */
export function ignoresLaunchModel(
  installation: Pick<LaunchInstallation, 'family' | 'acp'>,
  inTerminal = false
): boolean {
  return (inTerminal || !installation.acp) && !takesTerminalModel(installation.family)
}

/** The installations with only the models a launch would run on, so no picker offers another. */
export function withLaunchableModels(
  installations: readonly LaunchInstallation[],
  inTerminal = false
): readonly LaunchInstallation[] {
  return installations.map((installation) =>
    installation.models.length > 0 && ignoresLaunchModel(installation, inTerminal)
      ? { ...installation, models: [] }
      : installation
  )
}

/** The model a locally decided launch names when nothing chose one: the harness's own default. */
const HARNESS_DEFAULT_MODEL = 'harness-default'

/** What the Dev composer needs to ask the Control Plane for a launch, read from this machine. */
export type LaunchFacts = Readonly<{
  /** The workspace could not be read, so this machine decides the launch itself. */
  local?: boolean
  installations: readonly LaunchInstallation[]
  /** The workspace agent the new session runs as: the launch pin the machine records. */
  agent: Readonly<{
    profileId: string
    profileVersion: number
    pinId: string
    pinVersionId: string
  }>
  /** The stored direct-session model; absent while the workspace names none. */
  defaultModelId?: string
  /** A failed or refused stored-default read is not permission to substitute another model. */
  defaultModelBlocker?: string
}>

type FactsInput = Readonly<{
  client: Pick<AgentHqApiClient, 'getWorkspace'>
  runtime: DevRuntimeService
  scope: Scope
  workspaceId: string
  /** The workspace's stored direct-session model, read the way a new conversation reads it. */
  readDefaultModel(): Promise<
    | Readonly<{ kind: 'model'; modelId: string }>
    | Readonly<{ kind: 'harness_default' }>
    | Readonly<{ kind: 'blocked'; message: string }>
  >
}>

type InventoryItem = RuntimeConnectionInventorySnapshot['items'][number]

/**
 * Whether a launch can start this install. An eligible one can; so can one whose only blockers are
 * that it has not been run yet (found on disk, never probed, or observed too long ago): the runtime
 * probes the install it is asked to launch, so the harness Settings shows as the default is the one
 * a new session starts, not the next one down that happened to be probed earlier. An unhealthy,
 * incompatible or signed-out install stays out.
 */
function launchableEntry(entry: InventoryItem): boolean {
  if (entry.eligibility.eligible) return true
  return (
    entry.health !== 'unhealthy' &&
    entry.eligibility.blockers.length > 0 &&
    entry.eligibility.blockers.every((blocker) => blocker.code === 'unavailable')
  )
}

function installationsOf(snapshot: RuntimeConnectionInventorySnapshot): LaunchInstallation[] {
  return snapshot.items
    .filter((entry) => launchableEntry(entry) && FAMILY_ORDER.some((f) => f === entry.family))
    .map((entry) => ({
      id: entry.id,
      family: entry.family,
      name: entry.displayName,
      acp: entry.acpAvailability === 'available',
      models: (entry.models ?? []).map((model) => ({
        id: model.id,
        displayName: model.displayName,
        capabilities: model.capabilities ?? [],
      })),
    }))
}

/** True when a harness this machine could launch was last observed too long ago to be offered. */
function hasStaleEntry(snapshot: RuntimeConnectionInventorySnapshot): boolean {
  return snapshot.items.some(
    (entry, index) =>
      snapshot.freshness[index] === 'stale' && FAMILY_ORDER.some((f) => f === entry.family)
  )
}

export async function readInstallations(runtime: DevRuntimeService, scope: Scope) {
  const read = () =>
    executeChatCommand<RuntimeConnectionInventorySnapshot>(
      runtime,
      buildDevCommand({ operation: 'dev.harness.inventory', scope, body: {} })
    )
  const snapshot = await read()
  const installations = installationsOf(snapshot)
  if (installations.length > 0 && !hasStaleEntry(snapshot)) return installations
  // The inventory is only filled by a scan, and an observation goes stale with time. A machine that
  // has never scanned reports nothing, and a stale entry is held back from launch, so look again
  // before concluding a harness cannot start a session: nobody should have to press Rescan. The
  // look is detection only: opening a chat does not execute every installed harness CLI; a launch
  // probes the one it starts.
  await executeChatCommand(
    runtime,
    buildDevCommand({
      operation: 'dev.harness.inventoryRefresh',
      scope,
      body: { probe: 'none' },
    })
  )
  return installationsOf(await read())
}

/**
 * The person's first installed harness, or the one named, when it cannot be started for them: its
 * sign-in is missing or cannot be checked, or it does not run. Undefined when none is installed.
 */
export async function readUnstartableHarness(
  runtime: DevRuntimeService,
  scope: Scope,
  installationId?: string
): Promise<Readonly<{ name: string; signedOut: boolean }> | undefined> {
  const { items } = await executeChatCommand<RuntimeConnectionInventorySnapshot>(
    runtime,
    buildDevCommand({ operation: 'dev.harness.inventory', scope, body: {} })
  )
  for (const family of preferredFamilies()) {
    const found = items.find(
      (entry) =>
        entry.family === family &&
        !launchableEntry(entry) &&
        (installationId === undefined || entry.id === installationId)
    )
    if (found)
      return {
        name: found.displayName,
        signedOut: found.auth === 'required' || found.auth === 'expired',
      }
  }
  return undefined
}

/** The installation a machine deciding for itself starts a conversation on: the first launchable family. */
export function preferredInstallation(
  installations: readonly LaunchInstallation[]
): LaunchInstallation | undefined {
  for (const family of preferredFamilies()) {
    const found = installations.find((installation) => installation.family === family)
    if (found) return found
  }
  return undefined
}

/**
 * The facts last read for a workspace on a machine, kept while the app runs. Opening a session
 * shows them at once and re-reads behind them, so nobody waits on the machine's harnesses to be
 * read again for every session. Only a successful read is kept.
 */
const rememberedFacts = new Map<string, LaunchFacts>()
const factsKey = (scope: Scope, workspaceId: string) =>
  `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}\u0000${workspaceId}`

/** What the last successful `readLaunchFacts` for this workspace and machine returned, if any. */
export function rememberedLaunchFacts(scope: Scope, workspaceId: string): LaunchFacts | undefined {
  return rememberedFacts.get(factsKey(scope, workspaceId))
}

/** Drops every remembered read (tests, sign-out). */
export function forgetLaunchFacts(): void {
  rememberedFacts.clear()
}

/** Fails closed: any unreadable fact means no launch decision is offered. */
export async function readLaunchFacts(input: FactsInput): Promise<LaunchFacts> {
  const facts = await loadLaunchFacts(input)
  rememberedFacts.set(factsKey(input.scope, input.workspaceId), facts)
  return facts
}

async function loadLaunchFacts(input: FactsInput): Promise<LaunchFacts> {
  const [installations, workspace, direct] = await Promise.all([
    readInstallations(input.runtime, input.scope),
    // No account or no network is not a reason to refuse a launch: this machine's own lead
    // profile stands in when the workspace's agents cannot be read.
    input.client.getWorkspace(input.workspaceId).catch(() => undefined),
    input.readDefaultModel(),
  ])
  const agent = workspace?.agents.find(
    (candidate) =>
      candidate.lifecycleState === 'active' &&
      candidate.profile.state === 'available' &&
      /^[1-9]\d*$/.test(candidate.profile.version) &&
      Number.isSafeInteger(Number(candidate.profile.version))
  )
  if (!agent) {
    return {
      local: true,
      installations,
      agent: {
        profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
        profileVersion: 1,
        pinId: DEVICE_LEAD_PROFILE_PIN.profileId,
        pinVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
      },
      ...(direct.kind === 'model' ? { defaultModelId: direct.modelId } : {}),
      ...(direct.kind === 'blocked' ? { defaultModelBlocker: direct.message } : {}),
    }
  }
  // The resolver reads neither pin; it only checks their shape. The machine's built-in profile
  // stands in when the workspace's own pin is not a Control Plane pin.
  const hosted = PROFILE_ID.test(agent.profile.id) && PROFILE_VERSION_ID.test(agent.profile.version)
  return {
    installations,
    agent: {
      profileId: agent.profile.id,
      profileVersion: Number(agent.profile.version),
      pinId: hosted ? agent.profile.id : DEVICE_LEAD_PROFILE_PIN.profileId,
      pinVersionId: hosted ? agent.profile.version : DEVICE_LEAD_PROFILE_PIN.profileVersion,
    },
    ...(direct.kind === 'model' ? { defaultModelId: direct.modelId } : {}),
    ...(direct.kind === 'blocked' ? { defaultModelBlocker: direct.message } : {}),
  }
}

/**
 * The launch plan this machine makes for itself when the Control Plane cannot answer (no account,
 * no network). It honors exactly what the request carries: the pinned or preferred harness and the
 * named model, on this machine's own runtime. It adds no choice the request did not already hold.
 */
function resolveLaunchLocally(request: DecisionResolutionRequest): DecisionLayerResolution {
  const runtime = request.availableRuntimes[0]
  const harnessId =
    request.explicitPins.harness?.harnessId ?? request.profileDefaults.harness?.harnessId
  const modelId = request.explicitPins.model?.modelId ?? request.projectDefaults.model?.modelId
  if (!runtime || !harnessId) throw new Error('No harness on this machine can start a session.')
  return {
    schemaVersion: 1,
    requestId: request.requestId,
    workspaceId: request.workspaceId,
    contractVersion: { major: 1, minor: request.contractVersion.minor },
    resolvedAt: new Date().toISOString(),
    mode: request.mode ?? 'auto',
    resolution: {
      harness: { harnessId },
      model: { modelId: modelId ?? HARNESS_DEFAULT_MODEL },
      skills: { skillVersionIds: [] },
      capabilities: { capabilityNames: [] },
      runtime,
      sandbox: { mode: 'none', effectiveCapabilities: [] },
      contextPackage: { mode: 'none' },
      delegation: {
        fanOut: 'none',
        promotion: 'review-required',
        identity: {
          servicePrincipalId: request.caller.servicePrincipalId,
          workspaceId: request.workspaceId,
          ...(request.projectId ? { projectId: request.projectId } : {}),
        },
        childCeiling: { runtimeDefinitionId: runtime.runtimeDefinitionId, capabilityNames: [] },
      },
    },
    trace: {},
    diagnostics: [],
    resolutionDigest: 'device-local',
  } as DecisionLayerResolution
}

/** Families this machine can launch, preferred first. */
function launchableFamilies(facts: Pick<LaunchFacts, 'installations'>): string[] {
  return preferredFamilies().filter((family) =>
    facts.installations.some((installation) => installation.family === family)
  )
}

/** The runtime definition id for this machine: its node id, spelled as a Crockford id. */
export function runtimeDefinitionIdFor(runtimeNodeId: string): string {
  const hex = runtimeNodeId.replaceAll('-', '')
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('This machine has no stable runtime identity.')
  let value = BigInt(`0x${hex}`)
  let out = ''
  for (let index = 0; index < 26; index++) {
    out = CROCKFORD[Number(value & 31n)]! + out
    value >>= 5n
  }
  return `rtd_${out}`
}

function opaqueId(prefix: 'req' | 'trc'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(26))
  return `${prefix}_${Array.from(bytes, (byte) => CROCKFORD[byte & 31]).join('')}`
}

/** The harness a Customize pick belongs to: the one chosen, else the first this machine offers. */
export function effectiveLaunchFamily(
  facts: Pick<LaunchFacts, 'installations'>,
  selection: LaunchSelection
): string | undefined {
  return selection.harnessId ?? launchableFamilies(facts)[0]
}

/**
 * The Customize choices on offer, from what this machine reports. `effort` is a reasoning level
 * for the harness in effect; it is only ever offered, and only ever sent, for a harness whose CLI
 * takes one.
 */
/** This machine's agents as Switch agent, Fork from turn and Compare offer them (adea#399, #402). */
export function agentChoicesFromFacts(facts: LaunchFacts): AgentChoices {
  return {
    agentProfile: { id: facts.agent.profileId, version: facts.agent.profileVersion },
    harnesses: withLaunchableModels(facts.installations).map((installation) => ({
      installationId: installation.id,
      family: installation.family,
      name: installation.name,
      acp: installation.acp,
      models: installation.models.map((model) => ({
        id: model.id,
        displayName: model.displayName,
      })),
    })),
  }
}

export type LaunchSelection = Readonly<{ harnessId?: string; modelId?: string; effort?: string }>

export function launchCustomization(
  facts: LaunchFacts,
  selection: LaunchSelection,
  onChange: Readonly<{
    harness(id: string): void
    model(id: string): void
    effort(level: string | undefined): void
  }>
): ComposerCustomization {
  const families = launchableFamilies(facts)
  const family = selection.harnessId ?? families[0]
  const installations = withLaunchableModels(facts.installations)
  const models = installations
    .filter((installation) => installation.family === family)
    .flatMap((installation) => installation.models)
  // A model advertises the levels it takes (Codex); the harness's own pick has none to go on.
  const levels = offeredEffortLevels(
    family,
    models.find((model) => model.id === selection.modelId)
  )
  return {
    harnessOptions: families.map((id) => ({ id, label: harnessDisplayName(id) })),
    modelOptions: models.map((model) => ({ id: model.id, label: model.displayName })),
    // One tab per harness, in the order arranged in Settings › Providers, each with its models.
    harnessModels: families.map((id) => ({
      id,
      label: harnessDisplayName(id),
      models: installations
        .filter((installation) => installation.family === id)
        .flatMap((installation) => installation.models)
        .map((model) => ({ id: model.id, label: model.displayName })),
    })),
    effortOptions: levels.map((level) => ({ id: level, label: HARNESS_EFFORT_LABELS[level] })),
    ...(selection.harnessId ? { harnessId: selection.harnessId } : {}),
    ...(selection.modelId ? { modelId: selection.modelId } : {}),
    // Always a real level: the pick, else the harness's own default, pre-selected.
    ...(launchEffort(family, levels, selection.effort)
      ? { effortId: launchEffort(family, levels, selection.effort) }
      : {}),
    onHarnessChange: onChange.harness,
    onModelChange: onChange.model,
    onEffortChange: onChange.effort,
  }
}

const optionalEffort = (effort: string | undefined) => (effort ? { effort } : {})

/** The level a launch runs at: the pick when the harness takes it, else the harness's default. */
function launchEffort(
  family: string | undefined,
  levels: readonly string[],
  picked: string | undefined
): string | undefined {
  return levels.some((level) => level === picked) ? picked : defaultEffortLevel(family, levels)
}

/**
 * The harness and model remembered from the last Customize pick, kept only while this machine
 * still offers them: a harness that is no longer launchable, or a model it no longer lists, is
 * dropped rather than substituted.
 */
export function rememberedLaunchSelection(
  facts: Pick<LaunchFacts, 'installations'>,
  remembered: LaunchSelection
): LaunchSelection {
  const harnessId = remembered.harnessId
  if (!harnessId || !launchableFamilies(facts).includes(harnessId)) return {}
  const models = withLaunchableModels(facts.installations)
    .filter((installation) => installation.family === harnessId)
    .flatMap((installation) => installation.models)
  const modelId = remembered.modelId
  return modelId && models.some((model) => model.id === modelId)
    ? { harnessId, modelId }
    : { harnessId }
}

/**
 * The selection with the reasoning level last chosen for the harness in effect, kept only while
 * that harness still takes it. A selection that already holds a level is left as it is.
 */
export function launchSelectionWithEffort(
  facts: LaunchFacts,
  selection: LaunchSelection,
  efforts: Readonly<Record<string, string>>
): LaunchSelection {
  if (selection.effort !== undefined) return selection
  const family = effectiveLaunchFamily(facts, selection)
  const effort = family === undefined ? undefined : efforts[family]
  const model = facts.installations
    .filter((installation) => installation.family === family)
    .flatMap((installation) => installation.models)
    .find((candidate) => candidate.id === selection.modelId)
  return offeredEffortLevels(family, model).some((level) => level === effort)
    ? { ...selection, effort }
    : selection
}

/**
 * What a device launch starts with when the hosted decision is not asked: the harness and model
 * the person picked (or picked last on this device), else this machine's first launchable family
 * with no model named, so the workspace default applies at launch (see `deviceLaunchInput`). A
 * pick this machine no longer offers is dropped, never substituted.
 */
export type DeviceLaunchChoice = Readonly<{
  installation: LaunchInstallation
  modelId?: string
  /**
   * Nothing was picked: the default harness (the top of Settings › Providers) with the workspace's
   * default model. A picked harness with no model named runs on that harness's own default.
   */
  workspaceDefault?: true
}>

export function deviceLaunchChoice(
  installations: readonly LaunchInstallation[],
  selection: LaunchSelection
): DeviceLaunchChoice | undefined {
  const kept = rememberedLaunchSelection({ installations }, selection)
  // With two installations of one family, a named model launches on the one that offers it.
  const installation = kept.harnessId
    ? ((kept.modelId
        ? installations.find(
            (candidate) =>
              candidate.family === kept.harnessId &&
              candidate.models.some((model) => model.id === kept.modelId)
          )
        : undefined) ?? installations.find((candidate) => candidate.family === kept.harnessId))
    : preferredInstallation(installations)
  if (!installation) return undefined
  return {
    installation,
    ...(kept.modelId ? { modelId: kept.modelId } : {}),
    ...(kept.harnessId ? {} : { workspaceDefault: true as const }),
  }
}

/**
 * The launch the device panel asks the conversation model for, from the panel's choice.
 * `inTerminal` starts a harness that also speaks ACP in the terminal.
 */
export function deviceLaunchInput(
  facts: Pick<LaunchFacts, 'agent'>,
  chosen: DeviceLaunchChoice,
  initialPrompt: string,
  idempotencyKey: string,
  inTerminal = false
): ConversationLaunchInput {
  const ignoresModel = ignoresLaunchModel(chosen.installation, inTerminal)
  return {
    agentProfileId: facts.agent.profileId,
    agentProfileVersion: facts.agent.profileVersion,
    harnessInstallationId: chosen.installation.id,
    // Pi and OpenCode name a model `<provider>/<model>`; the listing already spells it so,
    // which is what lets the host credit usage and show Context (#246). No model named means
    // the workspace default, which the conversation model resolves at launch.
    ...(chosen.modelId && !ignoresModel ? { modelId: chosen.modelId } : {}),
    // A harness picked without a model starts on its own default, never on the workspace's
    // model, which may belong to another harness's provider. So does one that takes no model.
    ...(ignoresModel || (!chosen.modelId && !chosen.workspaceDefault)
      ? { harnessDefaultModel: true }
      : {}),
    ...(initialPrompt ? { initialPrompt } : {}),
    // An ACP harness runs as its own process; any other runs in the session's terminal.
    attachTerminal: inTerminal || !chosen.installation.acp,
    idempotencyKey,
  }
}

type DecisionInput = Readonly<{
  mode: 'auto' | 'customize'
  objective: string
  explicitPins: DecisionPins
}>

/** What one launch asked for: the composer's input and the ordering preference at that moment. */
type PendingDecision = DecisionInput &
  Readonly<{ costLatencyPreference: CostLatencyPreference; effort?: string }>

/** The request for one launch. Auto names the stored model; Customize carries the user's pins. */
function buildRequest(
  facts: LaunchFacts,
  scope: Scope,
  workspaceId: string,
  projectId: string,
  input: PendingDecision,
  ids: Readonly<{ requestId: string; traceId: string }>
): DecisionResolutionRequest {
  const harnessIds = launchableFamilies(facts)
  const family = input.explicitPins.harness?.harnessId ?? harnessIds[0]
  const installation = facts.installations.find((candidate) => candidate.family === family)
  // The person picks no model for a harness that takes none, but the resolver still asks for one:
  // it is named here, and left out of the launch.
  const unasked = input.mode === 'customize' && !!installation && ignoresLaunchModel(installation)
  if (
    facts.defaultModelBlocker !== undefined &&
    !unasked &&
    (input.mode !== 'customize' || !input.explicitPins.model)
  )
    throw new Error(facts.defaultModelBlocker || 'The stored direct-session model is unavailable.')
  if (!family) throw new Error('No harness on this machine can start a session.')
  const model =
    input.mode === 'customize'
      ? (input.explicitPins.model?.modelId ?? (unasked ? installation.models[0]?.id : undefined))
      : (facts.defaultModelId ?? installation?.models[0]?.id)
  // A machine deciding for itself may leave the model to the harness; a hosted workspace may not.
  if (!model && !facts.local)
    throw new Error('Choose a model for this session. None is set for this workspace.')
  return buildComposerDecisionRequest({
    caller: { servicePrincipalId: CALLER },
    requestId: ids.requestId,
    workspaceId,
    projectId,
    correlation: { traceId: ids.traceId },
    requestedAt: new Date().toISOString(),
    // The resolver ignores the objective; the full text rides as the launch prompt.
    objective: Array.from(input.objective.trim()).slice(0, MAX_OBJECTIVE_CHARS).join(''),
    mode: input.mode,
    agentProfile: { profileId: facts.agent.pinId, profileVersionId: facts.agent.pinVersionId },
    availableRuntimes: [
      {
        runtimeDefinitionId: runtimeDefinitionIdFor(scope.runtimeNodeId),
        kind: 'local',
        host: 'desktop',
        transport: 'direct-local',
        harnessIds,
        capabilities: [],
      },
    ],
    entitlements: { modelAccess: 'byok', grantedCapabilityNames: [] },
    requiredCapabilities: [],
    costLatencyPreference: input.costLatencyPreference,
    projectDefaults: input.mode === 'auto' && model ? { model: { modelId: model } } : {},
    profileDefaults: { harness: { harnessId: harnessIds[0]! } },
    explicitPins:
      input.mode === 'customize'
        ? { harness: { harnessId: family }, ...(model ? { model: { modelId: model } } : {}) }
        : {},
  })
}

type ConsumerInput = Readonly<{
  client: Pick<AgentHqApiClient, 'resolveDecision'>
  runtime: DevRuntimeService
  model: ChatConversationModel
  conversation: Pick<ChatConversation, 'scope' | 'projectId' | 'repoId' | 'worktreeId'>
  workspaceId: string
  /** Reads this machine's harnesses and the workspace agent. Called only when a launch is asked for. */
  loadFacts(): Promise<LaunchFacts>
  /** The person's Cost, Balanced or Latency preference, read when a launch is asked for. */
  costLatencyPreference?: () => CostLatencyPreference
  /** The reasoning level chosen in Customize, read when a launch is asked for. */
  effort?: () => string | undefined
  onLaunched(conversation: ChatConversation): void
}>

/**
 * The Dev composer's Resolve & launch: the Control Plane picks the harness and model, and this
 * machine launches exactly that pair as a new session in the same worktree. A choice that cannot
 * be launched is an error; no other harness or model is substituted. Nothing is read from the
 * machine or the workspace until a launch is requested: opening a session starts nothing.
 */
export function createDevLaunchDecision(input: ConsumerInput): Readonly<{
  decisionRequest(request: DecisionInput): DecisionResolutionRequest
  decisionConsumer: ComposerDecisionConsumer
}> {
  const { conversation } = input
  const pending = new Map<string, PendingDecision>()
  let loaded: LaunchFacts | undefined
  const factsFor = async () => (loaded ??= await input.loadFacts())
  const client = createControlPlaneDecisionLayerClient({
    transport: (_path, envelope) => input.client.resolveDecision(input.workspaceId, envelope),
    apiContractVersion: { major: 4, minor: 0 },
  })
  return {
    // The composer asks for the request synchronously. This one only carries the user's input
    // and identity; the facts the Control Plane decides from are added when it is resolved.
    decisionRequest(request) {
      const prompt = request.objective.trim()
      if (Array.from(prompt).length > MAX_PROMPT_CHARS)
        throw new Error('This message is too long to start a session.')
      const requestId = opaqueId('req')
      const costLatencyPreference = input.costLatencyPreference?.() ?? 'balanced'
      const effort = input.effort?.()
      pending.set(requestId, {
        ...request,
        costLatencyPreference,
        ...(effort !== undefined ? { effort } : {}),
      })
      return buildComposerDecisionRequest({
        caller: { servicePrincipalId: CALLER },
        requestId,
        workspaceId: input.workspaceId,
        projectId: conversation.projectId,
        correlation: { traceId: opaqueId('trc') },
        requestedAt: new Date().toISOString(),
        objective: Array.from(prompt).slice(0, MAX_OBJECTIVE_CHARS).join(''),
        mode: request.mode,
        agentProfile: {
          profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
          profileVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        },
        availableRuntimes: [],
        entitlements: { modelAccess: 'byok', grantedCapabilityNames: [] },
        requiredCapabilities: [],
        costLatencyPreference,
        projectDefaults: {},
        profileDefaults: {},
        explicitPins: request.explicitPins,
      })
    },
    decisionConsumer: {
      client: {
        async resolve(skeleton) {
          const request = pending.get(skeleton.requestId)
          if (!request) throw new Error('This launch decision is no longer current.')
          const facts = await factsFor()
          const decisionRequest = buildRequest(
            facts,
            conversation.scope,
            input.workspaceId,
            conversation.projectId,
            request,
            {
              requestId: skeleton.requestId,
              traceId: skeleton.correlation.traceId,
            }
          )
          try {
            return await client.resolve(decisionRequest)
          } catch (error) {
            // The Control Plane saying no is its answer. Anything else means it was not reached
            // (signed out, offline): this machine decides for itself, with what it holds.
            if (error instanceof DecisionLayerDeniedError) throw error
            return resolveLaunchLocally(decisionRequest)
          }
        },
      },
      async onResolved(resolution, skeleton) {
        const request = pending.get(skeleton.requestId)
        pending.delete(skeleton.requestId)
        const facts = loaded
        if (!request || !facts) throw new Error('This launch decision is no longer current.')
        const chosen = resolution.resolution.harness.harnessId
        const modelChoice = resolution.resolution.model
        if (!('modelId' in modelChoice))
          throw new Error('The Control Plane chose no model, so no session was started.')
        // Re-read: the inventory may have changed since the request was built.
        const installations = await readInstallations(input.runtime, conversation.scope)
        const installation = installations.find((candidate) => candidate.family === chosen)
        if (!installation)
          throw new Error(
            `${chosen} is not available on this machine. No other harness was substituted.`
          )
        const launched = await input.model.create({
          projectId: conversation.projectId,
          repoId: conversation.repoId,
          worktreeId: conversation.worktreeId,
          agentProfileId: facts.agent.profileId,
          agentProfileVersion: facts.agent.profileVersion,
          harnessInstallationId: installation.id,
          ...(ignoresLaunchModel(installation)
            ? { harnessDefaultModel: true }
            : modelChoice.modelId === HARNESS_DEFAULT_MODEL
              ? {}
              : { modelId: modelChoice.modelId }),
          // A level is the person's Customize pick for this launch, and only goes to a harness
          // that takes it: the host refuses one that does not, so it is never sent blind.
          // The Reasoning pill always shows a level, so Customize sends the one it shows.
          ...(request.mode === 'customize'
            ? optionalEffort(
                launchEffort(
                  installation.family,
                  offeredEffortLevels(
                    installation.family,
                    installation.models.find((model) => model.id === modelChoice.modelId)
                  ),
                  request.effort
                )
              )
            : {}),
          initialPrompt: request.objective.trim(),
          // An ACP harness runs as its own process; any other runs in the session's terminal,
          // since a run with no process could not receive the prompt.
          attachTerminal: !installation.acp,
          idempotencyKey: skeleton.requestId,
        })
        input.onLaunched(launched)
      },
    },
  }
}
