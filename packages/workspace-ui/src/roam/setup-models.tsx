// The models a setup offers, and choosing the one new conversations start with.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamDefaultModel,
  RoamModelThinking,
  RoamProviderModels,
  RoamSetupOps,
  RoamSetupStatus,
} from '@adea-ai/types/roam/setup'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

import { ProviderMark } from '../provider-mark'
import { roamErrorText } from './setup-state'

const LEVELS: readonly { id: RoamModelThinking; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'minimal', label: 'Minimal' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
]
export const setupModelId = (provider: string, model: string) => `${provider}\u0000${model}`

/** The models the connected providers offer now. Nothing is picked for the person. */
export function createSetupModels(
  from: Readonly<{
    connection: Accessor<RoamConnection<RoamSetupOps>>
    workspace: Accessor<string | undefined>
    status: Accessor<RoamSetupStatus>
  }>
) {
  const [offers, setOffers] = createSignal<readonly RoamProviderModels[]>()
  const [failed, setFailed] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  const [saving, setSaving] = createSignal<string>()
  // What Roam took, until its watch says so too.
  const [taken, setTaken] = createSignal<RoamDefaultModel>()
  createEffect(
    () => from.status().model,
    () => void setTaken(undefined)
  )
  /** The model new conversations start with, while it is still offered. */
  const current = (): RoamDefaultModel | undefined => {
    const { model } = from.status()
    return taken() ?? (model?.offered ? model : undefined)
  }
  const providers = createMemo(() =>
    from
      .status()
      .providers.map(({ provider }) => provider)
      .join('\u0000')
  )

  // Read again when a provider is connected or removed.
  createEffect(
    () => [from.connection(), from.workspace(), providers(), attempt()] as const,
    ([connection, workspace]) => {
      const asked = new AbortController()
      setFailed(false)
      connection
        .call('setup.models', workspace ? { workspace } : {}, { signal: asked.signal })
        .then((read) => {
          if (!asked.signal.aborted) setOffers(read)
        })
        .catch(() => {
          if (!asked.signal.aborted) setFailed(true)
        })
      return () => asked.abort()
    }
  )

  const options = createMemo<readonly ModelOption[]>(() =>
    (offers() ?? []).flatMap(({ provider, name, models }) =>
      models.map((each) => ({
        id: setupModelId(provider, each.model),
        label: each.name,
        provider: name,
        ...(each.reasoning ? { efforts: LEVELS } : {}),
      }))
    )
  )

  return {
    offers,
    failed,
    options,
    current,
    /** The model being saved. */
    saving,
    /** The id of the one to show as chosen. */
    shown: () => {
      const now = current()
      return saving() ?? (now && setupModelId(now.provider, now.model))
    },
    reload: () => void setAttempt((count) => count + 1),
    icon: (model: Pick<ModelOption, 'provider'>) => (
      <ProviderMark
        providerId={
          offers()?.find((each) => each.name === model.provider)?.provider ?? model.provider
        }
        name={model.provider}
      />
    ),
    choose: async (id: string, effort?: string): Promise<void> => {
      const [provider = '', model = ''] = id.split('\u0000')
      const thinking = LEVELS.find((level) => level.id === effort)?.id
      const workspace = from.workspace()
      setSaving(id)
      try {
        const answer = await from.connection().call('setup.setModel', {
          ...(workspace ? { workspace } : {}),
          provider,
          model,
          ...(thinking ? { thinking } : {}),
        })
        setTaken(answer.model)
      } catch (error) {
        notifyError('The model was not saved', { description: roamErrorText(error) })
      } finally {
        setSaving(undefined)
      }
    },
  }
}
