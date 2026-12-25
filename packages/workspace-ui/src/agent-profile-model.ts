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

const MODEL_KEY_SEPARATOR = '\u0000'
export const modelKey = (pick: { connectionRef: string; providerModel: string } | null) =>
  pick ? `${pick.connectionRef}${MODEL_KEY_SEPARATOR}${pick.providerModel}` : ''

export function modelOfKey(key: string): ApiAgentProfileDraft['model'] {
  const [connectionRef, providerModel] = key.split(MODEL_KEY_SEPARATOR)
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
        ? { detail: modelDisplayName(options.workspaceModel.providerModel) }
        : {}),
    },
    ...options.models
      .filter((model) => model.ready)
      .map((model) => ({
        value: modelKey(model),
        label: modelDisplayName(model.providerModel),
        detail: providerName(model.provider),
      })),
  ]
  if (saved && !choices.some((choice) => choice.value === modelKey(saved)))
    choices.push({
      value: modelKey(saved),
      label: modelDisplayName(saved.providerModel),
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
    ...levels.map((level) => ({ value: level, label: effortLabel(level) })),
  ]
  if (saved && !levels.includes(saved))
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
    ...options.machines.map((machine) => ({
      value: `machine:${machine.id}`,
      label: machine.name,
      ...(machine.usable ? {} : { detail: 'Not available' }),
    })),
  ]
  if (saved.kind === 'machine' && !choices.some((choice) => choice.value === runsOnKey(saved)))
    choices.push({ value: runsOnKey(saved), label: 'A removed machine', detail: 'Not available' })
  return choices
}

/** The saved settings as a draft. */
export function draftOfSettings(settings: ApiAgentProfileSettings): ApiAgentProfileDraft {
  return {
    instructions: settings.instructions,
    skillIds: settings.skills.map((skill) => skill.id),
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
  const before = draftOfSettings(from)
  const latest = draftOfSettings(onto)
  const skillIds = [
    ...latest.skillIds.filter((id) => !before.skillIds.includes(id) || draft.skillIds.includes(id)),
    ...draft.skillIds.filter(
      (id) => !before.skillIds.includes(id) && !latest.skillIds.includes(id)
    ),
  ]
  const modelPicked = modelKey(draft.model) !== modelKey(before.model)
  return {
    instructions:
      (draft.instructions?.trim() || null) === before.instructions
        ? latest.instructions
        : draft.instructions,
    skillIds,
    renewSkillIds: (draft.renewSkillIds ?? []).filter((id) => skillIds.includes(id)),
    model: modelPicked ? draft.model : latest.model,
    // An effort goes with the model it was picked for.
    effort: modelPicked || draft.effort !== before.effort ? draft.effort : latest.effort,
    runsOn: runsOnKey(draft.runsOn) === runsOnKey(before.runsOn) ? latest.runsOn : draft.runsOn,
  }
}

/** Whether a draft says something other than the saved settings. */
export function draftChanged(
  draft: ApiAgentProfileDraft,
  settings: ApiAgentProfileSettings
): boolean {
  const saved = draftOfSettings(settings)
  return (
    (draft.instructions?.trim() || null) !== saved.instructions ||
    draft.skillIds.join('\n') !== saved.skillIds.join('\n') ||
    Boolean(draft.renewSkillIds?.length) ||
    modelKey(draft.model) !== modelKey(saved.model) ||
    draft.effort !== saved.effort ||
    runsOnKey(draft.runsOn) !== runsOnKey(saved.runsOn)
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
  const lines = [
    {
      label: 'Model',
      value: `${effective.model.providerModel ? modelDisplayName(effective.model.providerModel) : 'Default'}${inherited(effective.model.source)}${unavailable(effective.model.state)}`,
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
      value: effective.skills.length
        ? effective.skills
            .map((skill) =>
              skill.state === 'on' ? skill.name : `${skill.name} (${SKILL_STATE_TEXT[skill.state]})`
            )
            .join(', ')
        : 'None',
      problem: effective.skills.some((skill) => skill.state !== 'on'),
    },
  ]
  return lines
}

/** The preview's last line: which chats take the change, and which running turns keep theirs. */
export function affectedLine(affected: Readonly<{ conversations: number; running: number }>) {
  const chats = `Next turn in ${affected.conversations} ${affected.conversations === 1 ? 'chat' : 'chats'}.`
  if (!affected.running) return chats
  return affected.running === 1
    ? `${chats} 1 running turn keeps its settings.`
    : `${chats} ${affected.running} running turns keep their settings.`
}
