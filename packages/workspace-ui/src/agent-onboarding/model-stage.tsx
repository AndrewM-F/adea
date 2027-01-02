/*
 * Choose a model: what new conversations start with, how hard it thinks, and whether agents may
 * call other models by themselves. Nothing is picked for the person.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { apiKeyProvider } from '@adea-ai/types/model-providers'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamModelToolsOps } from '@adea-ai/types/roam/model-tools'
import type { RoamProviderModels, RoamSetupOps, RoamSetupStatus } from '@adea-ai/types/roam/setup'
import { ModelSelector } from '@adea-ai/ui/components/composites/model-selector'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createMemo, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { RoamModelToolsSettings } from '../roam/model-tools-settings'
import { createSetupModels, setupModelId } from '../roam/setup-models'

/** The models ADEA recommends of those on offer, one for each provider. */
export const recommendedModels = (offers: readonly RoamProviderModels[]): ReadonlySet<string> =>
  new Set(
    offers.flatMap(({ provider, models }) => {
      const model = apiKeyProvider(provider)?.recommendedModel
      return models.flatMap((each) =>
        each.model === model ? [setupModelId(provider, each.model)] : []
      )
    })
  )

export function ModelStage(props: {
  connection: RoamConnection<RoamSetupOps & RoamModelToolsOps>
  status: RoamSetupStatus
}): JSX.Element {
  const models = createSetupModels({
    connection: () => props.connection,
    workspace: () => undefined,
    status: () => props.status,
  })
  const recommended = createMemo(() => {
    const ids = recommendedModels(models.offers() ?? [])
    return models.options().filter(({ id }) => ids.has(id))
  })
  const choose = (id: string) => {
    if (!models.saving() && id !== models.shown()) void models.choose(id)
  }
  const gone = () => {
    const { model } = props.status
    return model && !model.offered && !models.current()
      ? `${model.model} is no longer available. Pick another one.`
      : undefined
  }
  return (
    <div class="flex flex-col gap-4" data-onboarding-model>
      <Show
        when={props.status.modelEditable}
        fallback={<Text tone="muted">A workspace owner chooses the model here.</Text>}
      >
        <Show when={gone()}>{(text) => <Text role="status">{text()}</Text>}</Show>
        <Show
          when={!models.failed()}
          fallback={
            <Item
              role="status"
              variant="outline"
              trailing={
                <Button type="button" variant="outline" size="sm" onClick={models.reload}>
                  Try again
                </Button>
              }
            >
              <ItemTitle>Models could not be read</ItemTitle>
            </Item>
          }
        >
          <Show
            when={models.offers()}
            fallback={<LoadingSkeleton label="Loading models" count={2} />}
          >
            <Show when={recommended().length > 0}>
              <RadioGroup
                aria-label="Recommended models"
                value={models.shown() ?? ''}
                onChange={choose}
              >
                <For each={recommended()} keyed={({ id }) => id}>
                  {(model) => (
                    <RadioGroupItem
                      variant="card"
                      value={model().id}
                      label={model().label}
                      description={model().provider}
                      media={models.icon(model())}
                    />
                  )}
                </For>
              </RadioGroup>
            </Show>
            <Item
              variant="outline"
              stackTrailing
              trailing={
                <ModelSelector
                  label="Model for new conversations"
                  models={models.options()}
                  value={models.shown()}
                  effort={models.current()?.thinking}
                  onChange={choose}
                  onEffortChange={(effort) => {
                    const id = models.shown()
                    if (id && !models.saving()) void models.choose(id, effort)
                  }}
                  modelIcon={models.icon}
                  disabledReason={
                    models.options().length === 0
                      ? 'Your providers offer no chat models right now.'
                      : undefined
                  }
                />
              }
            >
              <ItemTitle>{recommended().length > 0 ? 'All models' : 'Model'}</ItemTitle>
              <ItemDescription>
                New conversations start with it. Switch at any time.
              </ItemDescription>
            </Item>
          </Show>
        </Show>
      </Show>
      <Show when={models.current()}>
        <div class="-mx-5 -mb-5">
          <RoamModelToolsSettings connection={props.connection} />
        </div>
      </Show>
    </div>
  )
}
