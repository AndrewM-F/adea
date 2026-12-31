// The dialog's model choices are a projection of the machine's selectable models:
// keep its order and values, reuse option objects across an unchanged refresh so
// the Select keeps its nodes/rows, and format each model/provider label once.
import type { ApiAgentModelProfile } from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'

import type { SelectableModel } from './lead-model-state'

export type ModelProfileChoice = Readonly<{
  value: string
  label: string
  detail: string
  connectionRef: string
  providerModel: string
  levels: readonly ApiModelThinkingLevel[]
}>

export type ModelProfileChoicesProjection = Readonly<{
  choices: ModelProfileChoice[]
  choiceByValue: ReadonlyMap<string, ModelProfileChoice>
}>

const SEPARATOR = '\u0000'
const EMPTY_LEVELS: readonly ApiModelThinkingLevel[] = []
const MAX_LABEL_CACHE_ENTRIES = 4096
const modelLabels = new Map<string, string>()
const providerLabels = new Map<string, string>()

function cachedLabel(
  cache: Map<string, string>,
  id: string,
  format: (id: string) => string
): string {
  const cached = cache.get(id)
  if (cached !== undefined) return cached
  const label = format(id)
  if (cache.size >= MAX_LABEL_CACHE_ENTRIES) cache.clear()
  cache.set(id, label)
  return label
}

const modelLabel = (id: string) => cachedLabel(modelLabels, id, modelDisplayName)
const providerLabel = (id: string) => cachedLabel(providerLabels, id, providerName)

export const modelProfileChoiceValue = (connectionRef: string, providerModel: string) =>
  `${connectionRef}${SEPARATOR}${providerModel}`

function sameLevels(
  levels: readonly ApiModelThinkingLevel[],
  modelLevels: readonly ApiModelThinkingLevel[] | undefined
): boolean {
  if (modelLevels === undefined) return levels.length === 0
  if (levels === modelLevels) return true
  const count = levels.length
  if (count !== modelLevels.length) return false
  for (let index = 0; index < count; index++) {
    if (levels[index] !== modelLevels[index]) return false
  }
  return true
}

function choiceMatchesModel(
  choice: ModelProfileChoice,
  connectionRef: string,
  providerModel: string,
  provider: string,
  modelLevels: readonly ApiModelThinkingLevel[] | undefined
): boolean {
  return (
    choice.connectionRef === connectionRef &&
    choice.providerModel === providerModel &&
    choice.label === modelLabel(providerModel) &&
    choice.detail === providerLabel(provider) &&
    sameLevels(choice.levels, modelLevels)
  )
}

function choiceOfModel(
  connectionRef: string,
  providerModel: string,
  provider: string,
  modelLevels: readonly ApiModelThinkingLevel[] | undefined
): ModelProfileChoice {
  return {
    value: modelProfileChoiceValue(connectionRef, providerModel),
    label: modelLabel(providerModel),
    detail: providerLabel(provider),
    connectionRef,
    providerModel,
    levels: modelLevels ?? EMPTY_LEVELS,
  }
}

function savedChoiceMatches(
  choice: ModelProfileChoice,
  connectionRef: string,
  providerModel: string,
  thinkingLevel: ApiModelThinkingLevel | null
): boolean {
  if (
    choice.connectionRef !== connectionRef ||
    choice.providerModel !== providerModel ||
    choice.detail !== 'Not available' ||
    choice.label !== modelLabel(providerModel)
  )
    return false
  if (thinkingLevel === null) return choice.levels.length === 0
  return choice.levels.length === 1 && choice.levels[0] === thinkingLevel
}

function bucketsOf(
  choices: readonly ModelProfileChoice[],
  start: number
): Map<string, ModelProfileChoice[]> {
  const buckets = new Map<string, ModelProfileChoice[]>()
  for (let index = start; index < choices.length; index++) {
    const choice = choices[index]!
    const bucket = buckets.get(choice.value)
    if (bucket) bucket.push(choice)
    else buckets.set(choice.value, [choice])
  }
  return buckets
}

/**
 * Projects `models` into the dialog's choices. When a previous projection is
 * given and every semantic field is unchanged, the previous projection (and
 * its choices/options objects) is returned as is.
 */
export function projectModelProfileChoices(
  models: readonly SelectableModel[],
  saved?: Pick<ApiAgentModelProfile, 'connectionRef' | 'providerModel' | 'thinkingLevel'>,
  previous?: ModelProfileChoicesProjection
): ModelProfileChoicesProjection {
  const count = models.length
  let savedConnectionRef = ''
  let savedProviderModel = ''
  let savedThinkingLevel: ApiModelThinkingLevel | null = null
  if (saved) {
    savedConnectionRef = saved.connectionRef
    savedProviderModel = saved.providerModel
    savedThinkingLevel = saved.thinkingLevel ?? null
  }
  const hasSaved = saved !== undefined
  let savedListed = false
  let prefix = 0
  let reuseAll = previous !== undefined
  if (previous) {
    const previousCount = previous.choices.length
    if (previousCount < count || previousCount > count + (hasSaved ? 1 : 0)) {
      reuseAll = false
    } else {
      for (; prefix < count; prefix++) {
        const model = models[prefix]!
        const pick = model.choice
        const connectionRef = pick.connectionRef
        const providerModel = pick.providerModel
        const prior = previous.choices[prefix]!
        if (
          !choiceMatchesModel(
            prior,
            connectionRef,
            providerModel,
            model.provider,
            model.thinkingLevels
          )
        ) {
          reuseAll = false
          break
        }
        if (
          hasSaved &&
          !savedListed &&
          connectionRef === savedConnectionRef &&
          providerModel === savedProviderModel
        )
          savedListed = true
      }
      if (reuseAll) {
        const expectedCount = count + (hasSaved && !savedListed ? 1 : 0)
        if (previousCount === expectedCount) {
          if (expectedCount === count) return previous
          const priorSaved = previous.choices[count]
          if (
            priorSaved &&
            savedChoiceMatches(
              priorSaved,
              savedConnectionRef,
              savedProviderModel,
              savedThinkingLevel
            )
          )
            return previous
        }
      }
    }
  }

  const choices: ModelProfileChoice[] = []
  const choiceByValue = new Map<string, ModelProfileChoice>()
  const add = (choice: ModelProfileChoice) => {
    choices.push(choice)
    if (!choiceByValue.has(choice.value)) choiceByValue.set(choice.value, choice)
  }
  if (previous && prefix > 0) {
    for (let index = 0; index < prefix; index++) add(previous.choices[index]!)
  }
  const buckets = previous && prefix < count ? bucketsOf(previous.choices, prefix) : undefined
  for (let index = prefix; index < count; index++) {
    const model = models[index]!
    const pick = model.choice
    const connectionRef = pick.connectionRef
    const providerModel = pick.providerModel
    const provider = model.provider
    const modelLevels = model.thinkingLevels
    if (
      hasSaved &&
      !savedListed &&
      connectionRef === savedConnectionRef &&
      providerModel === savedProviderModel
    )
      savedListed = true
    let choice: ModelProfileChoice | undefined
    if (buckets) {
      const value = modelProfileChoiceValue(connectionRef, providerModel)
      const bucket = buckets.get(value)
      if (bucket) {
        for (let candidateIndex = 0; candidateIndex < bucket.length; candidateIndex++) {
          const candidate = bucket[candidateIndex]!
          if (choiceMatchesModel(candidate, connectionRef, providerModel, provider, modelLevels)) {
            choice = candidate
            bucket.splice(candidateIndex, 1)
            if (bucket.length === 0) buckets.delete(value)
            break
          }
        }
      }
    }
    add(choice ?? choiceOfModel(connectionRef, providerModel, provider, modelLevels))
  }
  if (hasSaved && !savedListed) {
    const priorSaved =
      previous && previous.choices.length === count + 1 ? previous.choices[count] : undefined
    if (
      priorSaved &&
      savedChoiceMatches(priorSaved, savedConnectionRef, savedProviderModel, savedThinkingLevel)
    ) {
      add(priorSaved)
    } else {
      add({
        value: modelProfileChoiceValue(savedConnectionRef, savedProviderModel),
        label: modelLabel(savedProviderModel),
        detail: 'Not available',
        connectionRef: savedConnectionRef,
        providerModel: savedProviderModel,
        levels: savedThinkingLevel ? [savedThinkingLevel] : EMPTY_LEVELS,
      })
    }
  }
  return { choices, choiceByValue }
}
