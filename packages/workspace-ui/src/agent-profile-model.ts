// What the Profile and Skills sections of an Agent's Customize dialog show, as plain functions: the
// choices for model, effort and machine, the draft they edit, and the lines of the preview.
import type {
  ApiAgentProfileDraft,
  ApiAgentProfileEffective,
  ApiAgentProfileOptions,
  ApiAgentProfileSettings,
  ApiAgentRunsOn,
} from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'

export type AgentProfileChoice = Readonly<{ value: string; label: string; detail?: string }>

const EFFORT_LABELS: Readonly<Record<ApiModelThinkingLevel, string>> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

export const effortLabel = (level: ApiModelThinkingLevel | undefined | null) =>
  level ? EFFORT_LABELS[level] : 'Auto'

// Model and provider ids repeat across every Agent's profile and every preview. Their readable
// names depend only on the id, so formatting each id once removes the regex and catalog scan from
// the render path.
const modelNameCache = new Map<string, string>()
const providerNameCache = new Map<string, string>()

export function modelDisplayNameCached(id: string): string {
  const cached = modelNameCache.get(id)
  if (cached !== undefined) return cached
  const name = modelDisplayName(id)
  modelNameCache.set(id, name)
  return name
}

export function providerNameCached(id: string): string {
  const cached = providerNameCache.get(id)
  if (cached !== undefined) return cached
  const name = providerName(id)
  providerNameCache.set(id, name)
  return name
}

const MODEL_KEY_SEPARATOR = '\u0000'
export const modelKey = (pick: { connectionRef: string; providerModel: string } | null) =>
  pick ? `${pick.connectionRef}${MODEL_KEY_SEPARATOR}${pick.providerModel}` : ''

export function modelOfKey(key: string): ApiAgentProfileDraft['model'] {
  const separator = key.indexOf(MODEL_KEY_SEPARATOR)
  if (separator < 0) return null
  const end = key.indexOf(MODEL_KEY_SEPARATOR, separator + 1)
  const connectionRef = key.slice(0, separator)
  const providerModel = key.slice(separator + 1, end < 0 ? undefined : end)
  return connectionRef && providerModel ? { connectionRef, providerModel } : null
}

export function runsOnKey(runsOn: ApiAgentRunsOn): string {
  if (runsOn.kind === 'machine') return `machine:${runsOn.machineId}`
  return runsOn.kind
}

export function runsOnOfKey(key: string): ApiAgentRunsOn {
  if (key === 'this_machine') return { kind: 'this_machine' }
  if (key.startsWith('machine:')) return { kind: 'machine', machineId: key.slice(8) }
  return { kind: 'default' }
}

/** The models the agent can be set to, the inherited one first; a saved pick stays listed. */
export function modelChoices(
  options: ApiAgentProfileOptions,
  saved: ApiAgentProfileSettings['model']
): AgentProfileChoice[] {
  const choices: AgentProfileChoice[] = [
    {
      value: '',
      label: 'Default',
      ...(options.workspaceModel
        ? { detail: modelDisplayNameCached(options.workspaceModel.providerModel) }
        : {}),
    },
  ]
  const savedKey = saved ? modelKey(saved) : ''
  let listedSaved = false
  for (const model of options.models) {
    if (!model.ready) continue
    const value = modelKey(model)
    choices.push({
      value,
      label: modelDisplayNameCached(model.providerModel),
      detail: providerNameCached(model.provider),
    })
    if (saved && value === savedKey) listedSaved = true
  }
  if (saved && !listedSaved)
    choices.push({
      value: savedKey,
      label: modelDisplayNameCached(saved.providerModel),
      detail: 'Not available',
    })
  return choices
}

/** The effort levels the chosen (or inherited) model runs at, Auto first. */
export function effortChoices(
  options: ApiAgentProfileOptions,
  modelValue: string,
  saved: ApiModelThinkingLevel | null
): AgentProfileChoice[] {
  const pick = modelOfKey(modelValue)
  const model = pick
    ? options.models.find(
        (entry) =>
          entry.connectionRef === pick.connectionRef && entry.providerModel === pick.providerModel
      )
    : options.models.find((entry) => entry.providerModel === options.workspaceModel?.providerModel)
  const levels = model?.thinkingLevels ?? []
  const choices: AgentProfileChoice[] = [
    {
      value: '',
      label: 'Auto',
      ...(!pick && options.workspaceModel?.thinkingLevel
        ? { detail: effortLabel(options.workspaceModel.thinkingLevel) }
        : {}),
    },
  ]
  let listedSaved = false
  for (const level of levels) {
    choices.push({ value: level, label: effortLabel(level) })
    if (saved && level === saved) listedSaved = true
  }
  if (saved && !listedSaved)
    choices.push({ value: saved, label: effortLabel(saved), detail: 'Not available' })
  return choices
}

/** Where the agent can run: the default machine, this machine, and each paired machine. */
export function runsOnChoices(
  options: ApiAgentProfileOptions,
  saved: ApiAgentRunsOn
): AgentProfileChoice[] {
  const choices: AgentProfileChoice[] = [
    { value: 'default', label: 'Default', detail: options.defaultMachine },
    { value: 'this_machine', label: 'This machine' },
  ]
  const savedKey = saved.kind === 'machine' ? runsOnKey(saved) : undefined
  let listedSaved = false
  for (const machine of options.machines) {
    const value = `machine:${machine.id}`
    choices.push({
      value,
      label: machine.name,
      ...(machine.usable ? {} : { detail: 'Not available' }),
    })
    if (savedKey !== undefined && value === savedKey) listedSaved = true
  }
  if (savedKey !== undefined && !listedSaved)
    choices.push({ value: savedKey, label: 'A removed machine', detail: 'Not available' })
  return choices
}

/** The saved settings as a draft. */
export function draftOfSettings(settings: ApiAgentProfileSettings): ApiAgentProfileDraft {
  const skillIds: string[] = []
  for (const skill of settings.skills) skillIds.push(skill.id)
  return {
    instructions: settings.instructions,
    skillIds,
    model: settings.model,
    effort: settings.effort,
    runsOn: settings.runsOn,
  }
}

/**
 * What the person changed of the settings `from`, on top of `onto`, which someone else saved since:
 * only the settings the person touched are theirs, and of the skills only those turned on or off.
 */
export function draftOnto(
  draft: ApiAgentProfileDraft,
  from: ApiAgentProfileSettings,
  onto: ApiAgentProfileSettings
): ApiAgentProfileDraft {
  const beforeSkillIds = new Set<string>()
  for (const skill of from.skills) beforeSkillIds.add(skill.id)
  const draftSkillIds = new Set(draft.skillIds)
  const latestSkillIds = new Set<string>()
  for (const skill of onto.skills) latestSkillIds.add(skill.id)
  const skillIds: string[] = []
  for (const skill of onto.skills) {
    const id = skill.id
    if (!beforeSkillIds.has(id) || draftSkillIds.has(id)) skillIds.push(id)
  }
  for (const id of draft.skillIds) {
    if (!beforeSkillIds.has(id) && !latestSkillIds.has(id)) skillIds.push(id)
  }
  const keptSkillIds = new Set(skillIds)
  const modelPicked = modelKey(draft.model) !== modelKey(from.model)
  return {
    instructions:
      (draft.instructions?.trim() || null) === from.instructions
        ? onto.instructions
        : draft.instructions,
    skillIds,
    renewSkillIds: (draft.renewSkillIds ?? []).filter((id) => keptSkillIds.has(id)),
    model: modelPicked ? draft.model : onto.model,
    // An effort goes with the model it was picked for.
    effort: modelPicked || draft.effort !== from.effort ? draft.effort : onto.effort,
    runsOn: runsOnKey(draft.runsOn) === runsOnKey(from.runsOn) ? onto.runsOn : draft.runsOn,
  }
}

const joinedSkillsOfPicks = (skills: readonly { id: string }[]) => {
  let joined = ''
  for (let index = 0; index < skills.length; index++) {
    if (index) joined += '\n'
    joined += skills[index]?.id ?? ''
  }
  return joined
}

const joinedSkillIds = (skillIds: readonly string[]) => {
  let joined = ''
  for (let index = 0; index < skillIds.length; index++) {
    if (index) joined += '\n'
    joined += skillIds[index]! ?? ''
  }
  return joined
}

/** Whether a draft says something other than the saved settings. */
export function draftChanged(
  draft: ApiAgentProfileDraft,
  settings: ApiAgentProfileSettings
): boolean {
  return (
    (draft.instructions?.trim() || null) !== settings.instructions ||
    Boolean(draft.renewSkillIds?.length) ||
    modelKey(draft.model) !== modelKey(settings.model) ||
    draft.effort !== settings.effort ||
    runsOnKey(draft.runsOn) !== runsOnKey(settings.runsOn) ||
    joinedSkillIds(draft.skillIds) !== joinedSkillsOfPicks(settings.skills)
  )
}

const SKILL_STATE_TEXT = {
  missing: 'not installed',
  changed: 'changed since turned on',
  invalid: 'can’t be read',
  unknown: 'not checked',
} as const

const inherited = (source: string) => (source === 'agent' ? '' : ' · inherited')
const unavailable = (state: string) =>
  state === 'unavailable' ? ' · not available' : state === 'unknown' ? ' · not checked' : ''

/** One line per part of the effective settings, as the preview shows them. */
export function effectiveLines(
  effective: ApiAgentProfileEffective
): readonly Readonly<{ label: string; value: string; problem: boolean }>[] {
  let skillsValue = 'None'
  let skillsProblem = false
  if (effective.skills.length) {
    skillsValue = ''
    for (let index = 0; index < effective.skills.length; index++) {
      const skill = effective.skills[index]!
      if (index) skillsValue += ', '
      skillsValue +=
        skill.state === 'on' ? skill.name : `${skill.name} (${SKILL_STATE_TEXT[skill.state]})`
      if (skill.state !== 'on') skillsProblem = true
    }
  }
  return [
    {
      label: 'Model',
      value: `${effective.model.providerModel ? modelDisplayNameCached(effective.model.providerModel) : 'Default'}${inherited(effective.model.source)}${unavailable(effective.model.state)}`,
      problem: effective.model.state === 'unavailable',
    },
    {
      label: 'Effort',
      value: `${effortLabel(effective.effort.level)}${effective.effort.level ? inherited(effective.effort.source) : ''}${unavailable(effective.effort.state)}`,
      problem: effective.effort.state === 'unavailable',
    },
    {
      label: 'Runs on',
      value: `${effective.runsOn.name}${effective.runsOn.source === 'default' ? ' · inherited' : ''}${unavailable(effective.runsOn.state)}`,
      problem: effective.runsOn.state === 'unavailable',
    },
    {
      label: 'Skills',
      value: skillsValue,
      problem: skillsProblem,
    },
  ]
}

/** The preview's last line: which chats take the change, and which running turns keep theirs. */
export function affectedLine(affected: Readonly<{ conversations: number; running: number }>) {
  const chats = `Next turn in ${affected.conversations} ${affected.conversations === 1 ? 'chat' : 'chats'}.`
  if (!affected.running) return chats
  return affected.running === 1
    ? `${chats} 1 running turn keeps its settings.`
    : `${chats} ${affected.running} running turns keep their settings.`
}
