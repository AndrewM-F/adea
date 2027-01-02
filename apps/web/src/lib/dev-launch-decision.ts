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
const FAMILY_SET: ReadonlySet<string> = new Set(FAMILY_ORDER)
/** The launchable families in the person's order; any family the order lacks follows in the default. */
function preferredFamilies(): string[] {
  const families: string[] = []
  for (const family of harnessOrder.current()) if (FAMILY_SET.has(family)) families.push(family)
  return families
}
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const PROFILE_ID = /^prf_[0-9A-HJKMNP-TV-Z]{26}$/
const PROFILE_VERSION_ID = /^pfv_[0-9A-HJKMNP-TV-Z]{26}$/
const POSITIVE_INTEGER = /^[1-9]\d*$/
/** The envelope's caller is fixed by the device credential; the shell overwrites this anyway. */
const CALLER = 'svc_agent-hq'
const MAX_OBJECTIVE_CHARS = 4096
const MAX_PROMPT_CHARS = 65536

/** Whether `text` has more code points than `limit`, matching `Array.from(text).length > limit`. */
function exceedsCodePoints(text: string, limit: number): boolean {
  if (text.length <= limit) return false
  if (text.length > limit * 2) return true
  let count = 0
  for (let index = 0; index < text.length;) {
    const point = text.codePointAt(index)!
    index += point > 0xffff ? 2 : 1
    if (++count > limit) return true
  }
  return false
}

/** The first `limit` code points of `text`, matching `Array.from(text).slice(0, limit).join('')`. */
function sliceCodePoints(text: string, limit: number): string {
  if (text.length <= limit) return text
  let index = 0
  let count = 0
  while (index < text.length && count < limit) {
    const point = text.codePointAt(index)!
    index += point > 0xffff ? 2 : 1
    count++
  }
  return index >= text.length ? text : text.slice(0, index)
}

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
const launchableModelsCache = new WeakMap<
  readonly LaunchInstallation[],
  { normal?: readonly LaunchInstallation[]; terminal?: readonly LaunchInstallation[] }
>()

export function withLaunchableModels(
  installations: readonly LaunchInstallation[],
  inTerminal = false
): readonly LaunchInstallation[] {
  let cache = launchableModelsCache.get(installations)
  if (!cache) {
    cache = {}
    launchableModelsCache.set(installations, cache)
  }
  const cached = inTerminal ? cache.terminal : cache.normal
  if (cached !== undefined) return cached
  const launchable: LaunchInstallation[] = []
  for (let index = 0; index < installations.length; index++) {
    const installation = installations[index]!
    launchable.push(
      installation.models.length > 0 && ignoresLaunchModel(installation, inTerminal)
        ? { ...installation, models: [] }
        : installation
    )
  }
  if (inTerminal) cache.terminal = launchable
  else cache.normal = launchable
  return launchable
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
  const installations: LaunchInstallation[] = []
  for (const entry of snapshot.items) {
    if (!launchableEntry(entry) || !FAMILY_SET.has(entry.family)) continue
    installations.push({
      id: entry.id,
      family: entry.family,
      name: entry.displayName,
      acp: entry.acpAvailability === 'available',
      models: (entry.models ?? []).map((model) => ({
        id: model.id,
        displayName: model.displayName,
        capabilities: model.capabilities ?? [],
      })),
    })
  }
  return installations
}

/** True when a harness this machine could launch was last observed too long ago to be offered. */
function hasStaleEntry(snapshot: RuntimeConnectionInventorySnapshot): boolean {
  return snapshot.items.some(
    (entry, index) => snapshot.freshness[index] === 'stale' && FAMILY_SET.has(entry.family)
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
  const families = preferredFamilies()
  if (families.length === 0 || items.length === 0) return undefined
  const matches = (entry: InventoryItem) =>
    !launchableEntry(entry) && (installationId === undefined || entry.id === installationId)
  const resultOf = (entry: InventoryItem) => ({
    name: entry.displayName,
    signedOut: entry.auth === 'required' || entry.auth === 'expired',
  })
  const firstFamily = families[0]!
  for (const entry of items) {
    if (entry.family !== firstFamily) continue
    if (matches(entry)) return resultOf(entry)
  }
  if (families.length === 1) return undefined
  const ranks = familyRanks(families)
  const buckets: (InventoryItem[] | undefined)[] = []
  for (const entry of items) {
    const rank = ranks.get(entry.family)
    if (rank === undefined || rank === 0) continue
    const bucket = buckets[rank]
    if (bucket) bucket.push(entry)
    else buckets[rank] = [entry]
  }
  for (let rank = 1; rank < families.length; rank++) {
    const bucket = buckets[rank]
    if (!bucket) continue
    for (const entry of bucket) {
      if (matches(entry)) return resultOf(entry)
    }
  }
  return undefined
}

/** The installation a machine deciding for itself starts a conversation on: the first launchable family. */
function familyRanks(families: readonly string[]): Map<string, number> {
  const ranks = new Map<string, number>()
  for (let rank = 0; rank < families.length; rank++) {
    const family = families[rank]!
    if (!ranks.has(family)) ranks.set(family, rank)
  }
  return ranks
}

/** The first launchable family among installations, in the person's preferred order. */
function preferredFamilyFrom(
  installations: readonly LaunchInstallation[],
  families: readonly string[]
): string | undefined {
  if (families.length === 0 || installations.length === 0) return undefined
  const ranks = familyRanks(families)
  let bestRank = families.length
  let best: string | undefined
  for (const installation of installations) {
    const rank = ranks.get(installation.family)
    if (rank === undefined || rank >= bestRank) continue
    bestRank = rank
    best = families[rank]!
    if (rank === 0) break
  }
  return best
}

function preferredInstallationFrom(
  installations: readonly LaunchInstallation[],
  families: readonly string[]
): LaunchInstallation | undefined {
  if (families.length === 0 || installations.length === 0) return undefined
  const ranks = familyRanks(families)
  let bestRank = families.length
  let best: LaunchInstallation | undefined
  for (const installation of installations) {
    const rank = ranks.get(installation.family)
    if (rank === undefined || rank >= bestRank) continue
    bestRank = rank
    best = installation
    if (rank === 0) return installation
  }
  return best
}

type ModelOption = ComposerCustomization['modelOptions'][number]
type HarnessOption = ComposerCustomization['harnessOptions'][number]
type HarnessModelsOption = NonNullable<ComposerCustomization['harnessModels']>[number]
type EffortMatch = {
  levels: ReturnType<typeof offeredEffortLevels>
  options: readonly ModelOption[]
}
type DeviceChoiceTemplate = {
  installation: LaunchInstallation
  modelId?: string
  workspaceDefault?: true
}
type RememberedTemplate = { harnessId?: string; modelId?: string }

type InstallationCache = {
  firstByFamily?: Map<string, LaunchInstallation>
  modelsByFamily?: Map<string, LaunchModel[]>
  harnessChoices?: AgentChoices['harnesses']
  modelOptionsByFamily?: Map<string, readonly ModelOption[]>
  launchOptions?: {
    families: readonly string[]
    harnessOptions: readonly HarnessOption[]
    harnessModels: readonly HarnessModelsOption[]
  }
  effortLevels?: Map<string, EffortMatch>
  preferredInstallation?: {
    families: readonly string[]
    installation: LaunchInstallation | undefined
  }
  preferredFamily?: { families: readonly string[]; family: string | undefined }
  rememberedSelections?: {
    families: readonly string[]
    results: Map<string, RememberedTemplate | null>
  }
  deviceChoices?: {
    families: readonly string[]
    results: Map<string, DeviceChoiceTemplate | null>
  }
  effortMatches?: Map<string, boolean>
}

const installationCaches = new WeakMap<readonly LaunchInstallation[], InstallationCache>()
const CACHE_LIMIT = 64

function cacheFor(installations: readonly LaunchInstallation[]): InstallationCache {
  let cache = installationCaches.get(installations)
  if (!cache) {
    cache = {}
    installationCaches.set(installations, cache)
  }
  return cache
}

function sameOrder(first: readonly string[], second: readonly string[]): boolean {
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index++) {
    if (first[index] !== second[index]) return false
  }
  return true
}

function selectionKey(...parts: readonly (string | undefined)[]): string {
  let key = ''
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    key += part === undefined ? 'u;' : `s${part.length}:${part};`
  }
  return key
}

function firstByFamilyFor(
  installations: readonly LaunchInstallation[]
): Map<string, LaunchInstallation> {
  const cache = cacheFor(installations)
  if (cache.firstByFamily) return cache.firstByFamily
  const firstByFamily = new Map<string, LaunchInstallation>()
  for (let index = 0; index < installations.length; index++) {
    const installation = installations[index]!
    const family = installation.family
    if (!firstByFamily.has(family)) firstByFamily.set(family, installation)
  }
  cache.firstByFamily = firstByFamily
  return firstByFamily
}

function modelIndexFor(installations: readonly LaunchInstallation[]): Map<string, LaunchModel[]> {
  const cache = cacheFor(installations)
  if (cache.modelsByFamily) return cache.modelsByFamily
  const modelsByFamily = new Map<string, LaunchModel[]>()
  const firstByFamily = cache.firstByFamily ?? new Map<string, LaunchInstallation>()
  for (let index = 0; index < installations.length; index++) {
    const installation = installations[index]!
    const family = installation.family
    if (!firstByFamily.has(family)) firstByFamily.set(family, installation)
    let familyModels = modelsByFamily.get(family)
    if (!familyModels) {
      familyModels = []
      modelsByFamily.set(family, familyModels)
    }
    const rawModels = installation.models
    const count = rawModels.length
    if (count === 0 || ignoresLaunchModel(installation)) continue
    for (let modelIndex = 0; modelIndex < count; modelIndex++) {
      familyModels.push(rawModels[modelIndex]!)
    }
  }
  cache.modelsByFamily = modelsByFamily
  cache.firstByFamily = firstByFamily
  return modelsByFamily
}

function preferredFamilyFor(
  installations: readonly LaunchInstallation[],
  families: readonly string[]
): string | undefined {
  const cache = cacheFor(installations)
  const cached = cache.preferredFamily
  if (cached && sameOrder(cached.families, families)) return cached.family
  const family = preferredFamilyFrom(installations, families)
  cache.preferredFamily = { families, family }
  return family
}

function preferredInstallationFor(
  installations: readonly LaunchInstallation[],
  families: readonly string[]
): LaunchInstallation | undefined {
  const cache = cacheFor(installations)
  const cached = cache.preferredInstallation
  if (cached && sameOrder(cached.families, families)) return cached.installation
  const installation = preferredInstallationFrom(installations, families)
  cache.preferredInstallation = { families, installation }
  return installation
}

export function preferredInstallation(
  installations: readonly LaunchInstallation[]
): LaunchInstallation | undefined {
  return preferredInstallationFor(installations, preferredFamilies())
}

/**
 * The newest successfully read facts for a workspace on a machine, kept while the app runs. Opening a session
 * shows them at once and re-reads behind them, so nobody waits on the machine's harnesses to be
 * read again for every session. Only a successful read is kept.
 */
const rememberedFacts = new Map<string, { facts: LaunchFacts; revision: number }>()
let factsReadRevision = 0
let forgotThrough = 0
const factsKey = (scope: Scope, workspaceId: string) =>
  `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}\u0000${workspaceId}`

/** What the latest-started successful `readLaunchFacts` for this workspace and machine returned, if any. */
export function rememberedLaunchFacts(scope: Scope, workspaceId: string): LaunchFacts | undefined {
  return rememberedFacts.get(factsKey(scope, workspaceId))?.facts
}

/** Drops every remembered read (tests, sign-out). */
export function forgetLaunchFacts(): void {
  rememberedFacts.clear()
  forgotThrough = factsReadRevision
}

/** Fails closed: any unreadable fact means no launch decision is offered. */
export async function readLaunchFacts(input: FactsInput): Promise<LaunchFacts> {
  const revision = ++factsReadRevision
  const key = factsKey(input.scope, input.workspaceId)
  const facts = await loadLaunchFacts(input)
  // Each caller receives its own facts. A slower, older read cannot replace newer successful
  // facts for the next launch; a newer failed read changes nothing.
  if (revision > forgotThrough && revision > (rememberedFacts.get(key)?.revision ?? 0))
    rememberedFacts.set(key, { facts, revision })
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
  let agent: NonNullable<typeof workspace>['agents'][number] | undefined
  if (workspace) {
    for (const candidate of workspace.agents) {
      if (candidate.lifecycleState !== 'active' || candidate.profile.state !== 'available') continue
      const version = candidate.profile.version
      if (!POSITIVE_INTEGER.test(version) || !Number.isSafeInteger(Number(version))) continue
      agent = candidate
      break
    }
  }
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
  const families = preferredFamilies()
  if (families.length === 0) return []
  const present = firstByFamilyFor(facts.installations)
  const launchable: string[] = []
  for (const family of families) if (present.has(family)) launchable.push(family)
  return launchable
}

const RUNTIME_ID_CACHE_LIMIT = 64
const runtimeIds = new Map<string, string>()

/** The runtime definition id for this machine: its node id, spelled as a Crockford id. */
export function runtimeDefinitionIdFor(runtimeNodeId: string): string {
  const cached = runtimeIds.get(runtimeNodeId)
  if (cached !== undefined) return cached
  const hex = runtimeNodeId.replaceAll('-', '')
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('This machine has no stable runtime identity.')
  let value = BigInt(`0x${hex}`)
  let out = ''
  for (let index = 0; index < 26; index++) {
    out = CROCKFORD[Number(value & 31n)]! + out
    value >>= 5n
  }
  const id = `rtd_${out}`
  if (runtimeIds.size >= RUNTIME_ID_CACHE_LIMIT) runtimeIds.clear()
  runtimeIds.set(runtimeNodeId, id)
  return id
}

function opaqueId(prefix: 'req' | 'trc'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(26))
  let out = `${prefix}_`
  for (let index = 0; index < bytes.length; index++) out += CROCKFORD[bytes[index]! & 31]
  return out
}

/** The harness a Customize pick belongs to: the one chosen, else the first this machine offers. */
export function effectiveLaunchFamily(
  facts: Pick<LaunchFacts, 'installations'>,
  selection: LaunchSelection
): string | undefined {
  return selection.harnessId ?? preferredFamilyFor(facts.installations, preferredFamilies())
}

/**
 * The Customize choices on offer, from what this machine reports. `effort` is a reasoning level
 * for the harness in effect; it is only ever offered, and only ever sent, for a harness whose CLI
 * takes one.
 */
/** This machine's agents as Switch agent, Fork from turn and Compare offer them (adea#399, #402). */
export function agentChoicesFromFacts(facts: LaunchFacts): AgentChoices {
  const cache = cacheFor(facts.installations)
  let harnesses = cache.harnessChoices
  if (!harnesses) {
    const installations = facts.installations
    const choices: AgentChoices['harnesses'][number][] = []
    for (let index = 0; index < installations.length; index++) {
      const installation = installations[index]!
      const rawModels = installation.models
      const ignored = rawModels.length > 0 && ignoresLaunchModel(installation)
      choices.push({
        installationId: installation.id,
        family: installation.family,
        name: installation.name,
        acp: installation.acp,
        models: ignored
          ? []
          : rawModels.map((model) => ({ id: model.id, displayName: model.displayName })),
      })
    }
    harnesses = choices
    cache.harnessChoices = harnesses
  }
  return {
    agentProfile: { id: facts.agent.profileId, version: facts.agent.profileVersion },
    harnesses,
  }
}

export type LaunchSelection = Readonly<{ harnessId?: string; modelId?: string; effort?: string }>

type LaunchModel = LaunchInstallation['models'][number]

function offeredLevelsFor(
  family: string | undefined,
  models: readonly LaunchModel[],
  modelId: string | undefined
): ReturnType<typeof offeredEffortLevels> {
  // Only a Codex model's capabilities change the offered levels; a family's own list needs no lookup.
  let model: LaunchModel | undefined
  if (family === 'codex' && modelId !== undefined) {
    for (let index = 0; index < models.length; index++) {
      const candidate = models[index]!
      if (candidate.id === modelId) {
        model = candidate
        break
      }
    }
  }
  return offeredEffortLevels(family, model)
}

export function launchCustomization(
  facts: LaunchFacts,
  selection: LaunchSelection,
  onChange: Readonly<{
    harness(id: string): void
    model(id: string): void
    effort(level: string | undefined): void
  }>
): ComposerCustomization {
  const installations = facts.installations
  const cache = cacheFor(installations)
  const modelsByFamily = modelIndexFor(installations)
  const preferred = preferredFamilies()
  const families: string[] = []
  for (const id of preferred) if (modelsByFamily.has(id)) families.push(id)
  const family = selection.harnessId ?? families[0]
  const selectedModels = family === undefined ? [] : (modelsByFamily.get(family) ?? [])
  let launchOptions = cache.launchOptions
  if (!launchOptions || !sameOrder(launchOptions.families, families)) {
    const harnessOptions: HarnessOption[] = []
    const harnessModels: HarnessModelsOption[] = []
    for (let index = 0; index < families.length; index++) {
      const id = families[index]!
      const label = harnessDisplayName(id)
      harnessOptions.push({ id, label })
      harnessModels.push({
        id,
        label,
        models: (modelsByFamily.get(id) ?? []).map((model) => ({
          id: model.id,
          label: model.displayName,
        })),
      })
    }
    launchOptions = { families, harnessOptions, harnessModels }
    cache.launchOptions = launchOptions
  }
  let modelOptions: readonly ModelOption[]
  if (family === undefined || !modelsByFamily.has(family)) {
    modelOptions = []
  } else {
    const cachedOptions = cache.modelOptionsByFamily?.get(family)
    if (cachedOptions) modelOptions = cachedOptions
    else {
      modelOptions = (modelsByFamily.get(family) ?? []).map((model) => ({
        id: model.id,
        label: model.displayName,
      }))
      if (!cache.modelOptionsByFamily) cache.modelOptionsByFamily = new Map()
      cache.modelOptionsByFamily.set(family, modelOptions)
    }
  }
  // A model advertises the levels it takes (Codex); the harness's own pick has none to go on.
  const effortKey = selectionKey(family, selection.modelId)
  let effort = cache.effortLevels?.get(effortKey)
  if (!effort) {
    const levels = offeredLevelsFor(family, selectedModels, selection.modelId)
    effort = {
      levels,
      options: levels.map((level) => ({ id: level, label: HARNESS_EFFORT_LABELS[level] })),
    }
    if (!cache.effortLevels) cache.effortLevels = new Map()
    if (cache.effortLevels.size >= CACHE_LIMIT) cache.effortLevels.clear()
    cache.effortLevels.set(effortKey, effort)
  }
  const effortId = launchEffort(family, effort.levels, selection.effort)
  return {
    harnessOptions: launchOptions.harnessOptions,
    modelOptions,
    // One tab per harness, in the order arranged in Settings › Providers, each with its models.
    harnessModels: launchOptions.harnessModels,
    effortOptions: effort.options,
    ...(selection.harnessId ? { harnessId: selection.harnessId } : {}),
    ...(selection.modelId ? { modelId: selection.modelId } : {}),
    // Always a real level: the pick, else the harness's own default, pre-selected.
    ...(effortId ? { effortId } : {}),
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
function rememberedResult(template: RememberedTemplate | null): LaunchSelection {
  if (!template) return {}
  return template.modelId
    ? { harnessId: template.harnessId!, modelId: template.modelId }
    : { harnessId: template.harnessId! }
}

export function rememberedLaunchSelection(
  facts: Pick<LaunchFacts, 'installations'>,
  remembered: LaunchSelection
): LaunchSelection {
  const installations = facts.installations
  const families = preferredFamilies()
  const cache = cacheFor(installations)
  let slot = cache.rememberedSelections
  if (!slot || !sameOrder(slot.families, families)) {
    slot = { families, results: new Map() }
    cache.rememberedSelections = slot
  }
  const key = selectionKey(remembered.harnessId, remembered.modelId)
  if (slot.results.has(key)) return rememberedResult(slot.results.get(key) ?? null)
  const harnessId = remembered.harnessId
  let template: RememberedTemplate | null = null
  if (harnessId && families.includes(harnessId)) {
    let familyPresent = false
    for (let index = 0; index < installations.length; index++) {
      if (installations[index]!.family === harnessId) {
        familyPresent = true
        break
      }
    }
    if (familyPresent) {
      const modelId = remembered.modelId
      let modelKept = false
      if (modelId) {
        for (let index = 0; index < installations.length && !modelKept; index++) {
          const installation = installations[index]!
          if (installation.family !== harnessId) continue
          const models = installation.models
          if (models.length === 0 || ignoresLaunchModel(installation)) continue
          for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
            if (models[modelIndex]!.id === modelId) {
              modelKept = true
              break
            }
          }
        }
      }
      template = modelKept ? { harnessId, modelId } : { harnessId }
    }
  }
  if (slot.results.size >= CACHE_LIMIT) slot.results.clear()
  slot.results.set(key, template)
  return rememberedResult(template)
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
  if (family === undefined) return selection
  const effort = efforts[family]
  if (effort === undefined) return selection
  const installations = facts.installations
  const cache = cacheFor(installations)
  const key = selectionKey(family, selection.modelId, effort)
  let allowed = cache.effortMatches?.get(key)
  if (allowed === undefined) {
    let model: LaunchModel | undefined
    if (family === 'codex' && selection.modelId !== undefined) {
      for (let index = 0; index < installations.length && !model; index++) {
        const installation = installations[index]!
        if (installation.family !== family) continue
        const models = installation.models
        for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
          const candidate = models[modelIndex]!
          if (candidate.id === selection.modelId) {
            model = candidate
            break
          }
        }
      }
    }
    const next = offeredEffortLevels(family, model).some((level) => level === effort)
    allowed = next
    if (!cache.effortMatches) cache.effortMatches = new Map()
    if (cache.effortMatches.size >= CACHE_LIMIT) cache.effortMatches.clear()
    cache.effortMatches.set(key, next)
  }
  return allowed ? { ...selection, effort } : selection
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

function deviceChoiceResult(template: DeviceChoiceTemplate | null): DeviceLaunchChoice | undefined {
  if (!template) return undefined
  return {
    installation: template.installation,
    ...(template.modelId ? { modelId: template.modelId } : {}),
    ...(template.workspaceDefault ? { workspaceDefault: true as const } : {}),
  }
}

export function deviceLaunchChoice(
  installations: readonly LaunchInstallation[],
  selection: LaunchSelection
): DeviceLaunchChoice | undefined {
  const families = preferredFamilies()
  const cache = cacheFor(installations)
  let slot = cache.deviceChoices
  if (!slot || !sameOrder(slot.families, families)) {
    slot = { families, results: new Map() }
    cache.deviceChoices = slot
  }
  const key = selectionKey(selection.harnessId, selection.modelId)
  if (slot.results.has(key)) return deviceChoiceResult(slot.results.get(key) ?? null)
  const rememberedHarnessId = selection.harnessId
  let keptHarnessId: string | undefined
  let keptModelId: string | undefined
  let firstFamilyInstallation: LaunchInstallation | undefined
  if (rememberedHarnessId && families.includes(rememberedHarnessId)) {
    const rememberedModelId = selection.modelId
    let familyPresent = false
    let modelPresent = false
    for (let index = 0; index < installations.length; index++) {
      const installation = installations[index]!
      if (installation.family !== rememberedHarnessId) continue
      familyPresent = true
      if (!firstFamilyInstallation) firstFamilyInstallation = installation
      if (!rememberedModelId) break
      const models = installation.models
      if (models.length === 0 || ignoresLaunchModel(installation)) continue
      for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
        if (models[modelIndex]!.id === rememberedModelId) {
          modelPresent = true
          break
        }
      }
      if (modelPresent) break
    }
    if (familyPresent) {
      keptHarnessId = rememberedHarnessId
      if (rememberedModelId && modelPresent) keptModelId = rememberedModelId
    }
  }
  let installation: LaunchInstallation | undefined
  if (keptHarnessId) {
    // With two installations of one family, a named model launches on the one that offers it.
    if (keptModelId) {
      for (let index = 0; index < installations.length; index++) {
        const candidate = installations[index]!
        if (candidate.family !== keptHarnessId) continue
        const models = candidate.models
        for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
          if (models[modelIndex]!.id === keptModelId) {
            installation = candidate
            break
          }
        }
        if (installation) break
      }
    }
    if (!installation) {
      if (firstFamilyInstallation) installation = firstFamilyInstallation
      else {
        for (let index = 0; index < installations.length; index++) {
          const candidate = installations[index]!
          if (candidate.family === keptHarnessId) {
            installation = candidate
            break
          }
        }
      }
    }
  } else {
    installation = preferredInstallationFor(installations, families)
  }
  const template: DeviceChoiceTemplate | null = installation
    ? {
        installation,
        ...(keptModelId ? { modelId: keptModelId } : {}),
        ...(keptHarnessId ? {} : { workspaceDefault: true as const }),
      }
    : null
  if (slot.results.size >= CACHE_LIMIT) slot.results.clear()
  slot.results.set(key, template)
  return deviceChoiceResult(template)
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

/** What one launch asked for: the composer's input and the reasoning level at that moment. */
type PendingDecision = DecisionInput &
  Readonly<{
    effort?: string
    decisionObjective: string
  }>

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
  const installation =
    family === undefined ? undefined : firstByFamilyFor(facts.installations).get(family)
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
    objective: input.decisionObjective,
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
    costLatencyPreference: 'balanced',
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
      if (exceedsCodePoints(prompt, MAX_PROMPT_CHARS))
        throw new Error('This message is too long to start a session.')
      const decisionObjective = sliceCodePoints(prompt, MAX_OBJECTIVE_CHARS)
      const requestId = opaqueId('req')
      const effort = input.effort?.()
      pending.set(requestId, {
        ...request,
        objective: prompt,
        decisionObjective,
        ...(effort !== undefined ? { effort } : {}),
      })
      return buildComposerDecisionRequest({
        caller: { servicePrincipalId: CALLER },
        requestId,
        workspaceId: input.workspaceId,
        projectId: conversation.projectId,
        correlation: { traceId: opaqueId('trc') },
        requestedAt: new Date().toISOString(),
        objective: decisionObjective,
        mode: request.mode,
        agentProfile: {
          profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
          profileVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        },
        availableRuntimes: [],
        entitlements: { modelAccess: 'byok', grantedCapabilityNames: [] },
        requiredCapabilities: [],
        costLatencyPreference: 'balanced',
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
        let installation: LaunchInstallation | undefined
        for (const candidate of installations) {
          if (candidate.family === chosen) {
            installation = candidate
            break
          }
        }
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
                  offeredLevelsFor(installation.family, installation.models, modelChoice.modelId),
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
