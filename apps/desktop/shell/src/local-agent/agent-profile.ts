// One agent's profile settings (#437): its own instructions, the skills turned on for it, an
// optional model and effort, and where its turns run. Pure rules over what the service reads:
// - a draft is checked and normalized against the skills installed now (a skill is pinned to the
//   content it had when it was turned on, and a skill already on keeps its pin until it is renewed);
// - the effective settings say what a turn would run with, which part is inherited, and which
//   requirement is missing, changed or unavailable;
// - the preview digest binds a save to exactly what the person was shown.
// Installed, turned on for this agent, and authorized are three separate facts: only a skill that is
// installed, turned on, and still the content that was turned on reaches a turn. Nothing here grants
// a permission; tools still ask at admission.
import { createHash } from 'node:crypto'

import type {
  ApiAgentMachineOption,
  ApiAgentModelOption,
  ApiAgentProfileDraft,
  ApiAgentProfileEffective,
  ApiAgentProfileSettings,
  ApiAgentRunsOn,
  ApiAgentSkillPick,
  ApiAgentSkillState,
} from '@adea-ai/api-client'
import {
  API_MODEL_THINKING_LEVELS,
  type ApiModelThinkingLevel,
} from '@adea-ai/api-client/model-connections'

/** The longest set of personal instructions one agent keeps. */
const AGENT_INSTRUCTIONS_MAX = 2_000
/** The most skills one agent can have turned on. */
const AGENT_SKILLS_MAX = 24

const ID = /^[A-Za-z0-9._:-]{1,128}$/
const REF = /^[A-Za-z0-9._:/@+-]{1,256}$/

/** A skill installed on this machine, as the agent's profile sees it. */
export type AgentSkillSource = Readonly<{
  id: string
  name: string
  description?: string
  /** Absent when the folder could not be read whole. */
  digest?: string
  /** Global skills only: a project's skills belong to that project, never to an agent. */
  scope: 'global' | 'project'
  valid: boolean
}>

/** The settings of an agent that never saved any: everything is inherited. */
const DEFAULT_AGENT_PROFILE: ApiAgentProfileSettings = Object.freeze({
  instructions: null,
  skills: [],
  model: null,
  effort: null,
  runsOn: { kind: 'default' as const },
})

export class AgentProfileRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AgentProfileRefusal'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isLevel = (value: unknown): value is ApiModelThinkingLevel =>
  typeof value === 'string' && (API_MODEL_THINKING_LEVELS as readonly string[]).includes(value)

function runsOnOf(value: unknown): ApiAgentRunsOn | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'default' && Object.keys(value).length === 1) return { kind: 'default' }
  if (value.kind === 'this_machine' && Object.keys(value).length === 1)
    return { kind: 'this_machine' }
  if (
    value.kind === 'machine' &&
    Object.keys(value).length === 2 &&
    typeof value.machineId === 'string' &&
    ID.test(value.machineId)
  )
    return { kind: 'machine', machineId: value.machineId }
  return undefined
}

function idsOf(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > AGENT_SKILLS_MAX) return undefined
  if (!value.every((id) => typeof id === 'string' && ID.test(id))) return undefined
  return [...new Set(value as string[])]
}

/** The draft a request carries, or undefined when its shape is wrong. */
export function parseAgentProfileDraft(value: unknown): ApiAgentProfileDraft | undefined {
  if (!isRecord(value)) return undefined
  const allowed = new Set([
    'instructions',
    'skillIds',
    'renewSkillIds',
    'model',
    'effort',
    'runsOn',
  ])
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined
  const instructions =
    value.instructions === null || value.instructions === undefined
      ? null
      : typeof value.instructions === 'string'
        ? value.instructions.replace(/\r\n?/g, '\n').trim()
        : undefined
  if (
    instructions === undefined ||
    (instructions !== null &&
      (instructions.length > AGENT_INSTRUCTIONS_MAX || instructions.includes('\0')))
  )
    return undefined
  const skillIds = idsOf(value.skillIds)
  const renewSkillIds = idsOf(value.renewSkillIds)
  if (!skillIds || !renewSkillIds) return undefined
  let model: ApiAgentProfileDraft['model'] = null
  if (value.model !== null && value.model !== undefined) {
    const pick = value.model
    if (
      !isRecord(pick) ||
      Object.keys(pick).length !== 2 ||
      typeof pick.connectionRef !== 'string' ||
      typeof pick.providerModel !== 'string' ||
      !REF.test(pick.connectionRef) ||
      !REF.test(pick.providerModel)
    )
      return undefined
    model = { connectionRef: pick.connectionRef, providerModel: pick.providerModel }
  }
  const effort = value.effort === null || value.effort === undefined ? null : value.effort
  if (effort !== null && !isLevel(effort)) return undefined
  const runsOn = value.runsOn === undefined ? { kind: 'default' as const } : runsOnOf(value.runsOn)
  if (!runsOn) return undefined
  return {
    instructions: instructions || null,
    skillIds,
    ...(renewSkillIds.length ? { renewSkillIds } : {}),
    model,
    effort,
    runsOn,
  }
}

/**
 * The settings a draft saves as. A skill turned on now is pinned to its content now; one already on
 * keeps the pin it has (even when its files changed since), unless the draft renews it. A skill that
 * is not installed, belongs to a project, or cannot be read whole cannot be turned on: the save is
 * refused, never widened to something else.
 */
export function normalizeAgentProfile(
  draft: ApiAgentProfileDraft,
  current: ApiAgentProfileSettings,
  installed: readonly AgentSkillSource[] | undefined
): ApiAgentProfileSettings {
  const pinned = new Map(current.skills.map((skill) => [skill.id, skill]))
  const byId = new Map((installed ?? []).map((skill) => [skill.id, skill]))
  const renew = new Set(draft.renewSkillIds ?? [])
  const skills: ApiAgentSkillPick[] = []
  for (const id of draft.skillIds) {
    const kept = pinned.get(id)
    if (kept && !renew.has(id)) {
      skills.push(kept)
      continue
    }
    if (!installed) throw new AgentProfileRefusal('skills_unavailable')
    const skill = byId.get(id)
    if (!skill) throw new AgentProfileRefusal('skill_not_installed')
    if (skill.scope !== 'global') throw new AgentProfileRefusal('skill_out_of_scope')
    if (!skill.valid || !skill.digest) throw new AgentProfileRefusal('skill_invalid')
    skills.push({ id: skill.id, name: skill.name, digest: skill.digest })
  }
  if ([...renew].some((id) => !draft.skillIds.includes(id)))
    throw new AgentProfileRefusal('invalid_request')
  return {
    instructions: draft.instructions,
    skills,
    model: draft.model,
    effort: draft.effort,
    runsOn: draft.runsOn,
  }
}

/** A turned-on skill against what is installed now. */
export function agentSkillState(
  pick: ApiAgentSkillPick,
  installed: readonly AgentSkillSource[] | undefined
): ApiAgentSkillState {
  if (!installed) return 'unknown'
  const skill = installed.find((entry) => entry.id === pick.id)
  if (!skill) return 'missing'
  if (!skill.valid || !skill.digest || skill.scope !== 'global') return 'invalid'
  return skill.digest === pick.digest ? 'on' : 'changed'
}

export type AgentProfileContext = Readonly<{
  /** The skills installed on this machine; undefined when they could not be read. */
  skills: readonly AgentSkillSource[] | undefined
  /** The models the agent's machine serves; undefined when it could not be asked. */
  models: readonly ApiAgentModelOption[] | undefined
  /** The workspace's default lead model and effort, when it has one. */
  workspaceModel?: Readonly<{
    connectionRef: string
    providerModel: string
    thinkingLevel?: ApiModelThinkingLevel
  }>
  machines: readonly ApiAgentMachineOption[]
  /** Where new turns go when the agent names no machine (the choice in Settings). */
  defaultMachine: Readonly<{
    kind: 'this_machine' | 'machine'
    id?: string
    name: string
    usable: boolean
  }>
}>

/** The model and effort a turn would ask for, before the machine resolves them. */
export function agentModelOverride(
  settings: ApiAgentProfileSettings,
  workspaceModel: AgentProfileContext['workspaceModel']
):
  | Readonly<{
      connectionRef: string
      providerModel: string
      thinkingLevel?: ApiModelThinkingLevel
    }>
  | 'none'
  | 'unavailable' {
  if (!settings.model && !settings.effort) return 'none'
  const base = settings.model ?? workspaceModel
  if (!base) return 'unavailable'
  const level = settings.effort ?? (settings.model ? undefined : workspaceModel?.thinkingLevel)
  return {
    connectionRef: base.connectionRef,
    providerModel: base.providerModel,
    ...(level ? { thinkingLevel: level } : {}),
  }
}

/** What the settings run with: each part's value, where it comes from, and whether it is there. */
export function effectiveAgentProfile(
  settings: ApiAgentProfileSettings,
  context: AgentProfileContext
): ApiAgentProfileEffective {
  const option = (pick: { connectionRef: string; providerModel: string }) =>
    context.models?.find(
      (model) =>
        model.connectionRef === pick.connectionRef && model.providerModel === pick.providerModel
    )
  const modelPick = settings.model ?? context.workspaceModel
  const modelSource = settings.model ? 'agent' : context.workspaceModel ? 'workspace' : 'host'
  const listed = modelPick ? option(modelPick) : undefined
  const modelState = !modelPick
    ? 'ready'
    : context.models === undefined
      ? 'unknown'
      : listed?.ready
        ? 'ready'
        : 'unavailable'
  const level =
    settings.effort ?? (settings.model ? undefined : context.workspaceModel?.thinkingLevel)
  const effortSource = settings.effort
    ? 'agent'
    : !settings.model && context.workspaceModel?.thinkingLevel
      ? 'workspace'
      : 'host'
  const effortState = !level
    ? 'ready'
    : !modelPick
      ? 'unavailable'
      : context.models === undefined
        ? 'unknown'
        : listed?.thinkingLevels.includes(level)
          ? 'ready'
          : 'unavailable'
  let runsOn: ApiAgentProfileEffective['runsOn']
  if (settings.runsOn.kind === 'this_machine')
    runsOn = { source: 'agent', kind: 'this_machine', name: 'This machine', state: 'ready' }
  else if (settings.runsOn.kind === 'machine') {
    const id = settings.runsOn.machineId
    const machine = context.machines.find((entry) => entry.id === id)
    runsOn = {
      source: 'agent',
      kind: 'machine',
      machineId: id,
      name: machine?.name ?? 'A removed machine',
      state: machine?.usable ? 'ready' : 'unavailable',
    }
  } else
    runsOn = {
      source: 'default',
      kind: context.defaultMachine.kind,
      ...(context.defaultMachine.id ? { machineId: context.defaultMachine.id } : {}),
      name: context.defaultMachine.name,
      state: context.defaultMachine.usable ? 'ready' : 'unavailable',
    }
  return {
    instructions: settings.instructions,
    model: {
      source: modelSource,
      ...(modelPick ? { providerModel: modelPick.providerModel } : {}),
      state: modelState,
    },
    effort: { source: effortSource, ...(level ? { level } : {}), state: effortState },
    runsOn,
    skills: settings.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      state: agentSkillState(skill, context.skills),
    })),
  }
}

/** Binds a save to the revision, settings and effective settings the person was shown. */
export function agentProfilePreviewDigest(
  agentId: string,
  revision: number,
  settings: ApiAgentProfileSettings,
  effective: ApiAgentProfileEffective
): string {
  return createHash('sha256')
    .update(JSON.stringify(['agent-profile-preview/v1', agentId, revision, settings, effective]))
    .digest('hex')
}

/** Stored settings as read back; anything malformed reads as the defaults, never as a widening. */
export function parseStoredAgentProfile(text: string | undefined): ApiAgentProfileSettings {
  if (!text) return DEFAULT_AGENT_PROFILE
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    const draft = parseAgentProfileDraft({
      instructions: value.instructions,
      skillIds: [],
      model: value.model,
      effort: value.effort,
      runsOn: value.runsOn,
    })
    const skills = Array.isArray(value.skills)
      ? value.skills.filter(
          (skill): skill is ApiAgentSkillPick =>
            isRecord(skill) &&
            typeof skill.id === 'string' &&
            typeof skill.name === 'string' &&
            typeof skill.digest === 'string'
        )
      : []
    if (!draft) return DEFAULT_AGENT_PROFILE
    return {
      instructions: draft.instructions,
      skills: skills.map(({ id, name, digest }) => ({ id, name, digest })),
      model: draft.model,
      effort: draft.effort,
      runsOn: draft.runsOn,
    }
  } catch {
    return DEFAULT_AGENT_PROFILE
  }
}

/** The body of a SKILL.md without its frontmatter. */
export function skillBody(text: string): string {
  return text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
}
