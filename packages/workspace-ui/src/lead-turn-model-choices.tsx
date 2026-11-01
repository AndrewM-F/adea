import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import { useModelConnectionsQuery } from '@adea-ai/data/model-connections'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { readCostLatencyPreference, writeCostLatencyPreference } from './cost-latency-preference'
import {
  COST_LATENCY_PREFERENCES,
  modelCostLatencyHint,
  rankSelectableModels,
  type CostLatencyPreference,
} from './lead-model-ranking'
import { projectModelReadiness, projectSelectableModels } from './lead-model-state'
import type { LeadRequestedChoices } from './lead-model-request'

/** Per-turn choices do not change workspace defaults or authorize a model call. */
export function LeadTurnModelChoices(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
  onChange: (choices: LeadRequestedChoices) => void
}) {
  return (
    <Show when={props.client} keyed>
      {(client) => <LeadTurnModelChoicesForClient {...props} client={client} />}
    </Show>
  )
}

function LeadTurnModelChoicesForClient(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
  onChange: (choices: LeadRequestedChoices) => void
}) {
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId)
  const currentInventory = () => (inventory.isFetching ? undefined : settledData(inventory))
  // How the pickers are ordered. It only sorts models the machine already reported as ready; the
  // pick, the workspace defaults and what is admitted do not change with it.
  const [preference, setPreferenceSignal] = createSignal<CostLatencyPreference>(
    readCostLatencyPreference()
  )
  const setPreference = (next: CostLatencyPreference) => {
    setPreferenceSignal(next)
    writeCostLatencyPreference(next)
  }
  const models = createMemo(() =>
    rankSelectableModels(projectSelectableModels(currentInventory()), preference())
  )
  // Auto sends no model picks and the workspace defaults decide; Customize shows the pickers.
  // Returning to Auto drops earlier picks, so a turn carries picks exactly when it is Customize.
  const [mode, setMode] = createSignal<'auto' | 'customize'>(
    props.choices.lead || props.choices.child ? 'customize' : 'auto'
  )
  const chooseMode = (next: 'auto' | 'customize') => {
    setMode(next)
    if (next === 'auto') props.onChange({})
  }
  return (
    <section aria-label="Models for next lead turn" class="flex flex-col gap-2">
      <p>Models for your next saved message</p>
      <div role="group" aria-label="Mode" class="flex gap-1">
        <For each={['auto', 'customize'] as const}>
          {(option) => (
            <Button
              size="sm"
              variant={mode() === option ? 'secondary' : 'ghost'}
              aria-pressed={mode() === option}
              onClick={() => chooseMode(option)}
            >
              {option === 'auto' ? 'Auto' : 'Customize'}
            </Button>
          )}
        </For>
      </div>
      <Show
        when={mode() === 'customize'}
        fallback={<EmptyDescription>The workspace defaults choose the models.</EmptyDescription>}
      >
        <Show when={currentInventory()?.target}>
          {(target) => (
            <p>
              Execution location: {target().location} · Runtime: {target().harness}{' '}
              {target().harnessVersion}
            </p>
          )}
        </Show>
        <Button
          size="sm"
          variant="outline"
          disabled={inventory.isFetching}
          onClick={() => void inventory.refetch()}
        >
          Refresh available models
        </Button>
        <div role="group" aria-label="Order models by" class="flex flex-wrap items-center gap-1">
          <span>Order models by</span>
          <For each={COST_LATENCY_PREFERENCES}>
            {(option) => (
              <Button
                size="sm"
                variant={preference() === option.value ? 'secondary' : 'ghost'}
                aria-pressed={preference() === option.value}
                title={option.hint}
                onClick={() => setPreference(option.value)}
              >
                {option.label}
              </Button>
            )}
          </For>
        </div>
        <For each={['lead', 'child'] as const}>
          {(role) => (
            <div
              class="flex flex-wrap items-center gap-2"
              aria-label={role === 'lead' ? 'Lead model choice' : 'Delegated agent model choice'}
            >
              <span>{role === 'lead' ? 'Lead' : 'Delegated agents'}</span>
              <Show when={props.choices[role]}>
                {(choice) => <span>Requested: {choice().providerModel}</span>}
              </Show>
              <Button
                size="sm"
                variant="outline"
                aria-pressed={!props.choices[role]}
                onClick={() => {
                  const next = { ...props.choices }
                  delete next[role]
                  props.onChange(next)
                }}
              >
                Use {role} workspace default
              </Button>
              <For each={models()}>
                {(model) => {
                  const hintId = createUniqueId()
                  const hint = modelCostLatencyHint(model.costLatency)
                  return (
                    <div class="flex flex-col items-start gap-1">
                      <Button
                        size="sm"
                        variant="outline"
                        aria-pressed={
                          props.choices[role]?.connectionRef === model.choice.connectionRef &&
                          props.choices[role]?.providerModel === model.choice.providerModel
                        }
                        aria-describedby={hint ? hintId : undefined}
                        onClick={() => props.onChange({ ...props.choices, [role]: model.choice })}
                      >
                        {model.provider} / {model.choice.providerModel} ({model.accountRef})
                      </Button>
                      <Show when={hint}>
                        <EmptyDescription id={hintId}>{hint}</EmptyDescription>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </div>
          )}
        </For>
        <For each={currentInventory()?.connections ?? []}>
          {(connection) => (
            <For each={connection.models}>
              {(model) => (
                <div class="flex flex-col gap-1">
                  <p>
                    {connection.provider} / {model.providerModel}: Account {connection.accountRef} ·
                    Authentication {connection.authKind} · Funding {connection.fundingSource}
                  </p>
                  <Show when={!projectModelReadiness(model.readiness).ready}>
                    <EmptyDescription role="status">
                      {projectModelReadiness(model.readiness).remedy?.message}
                    </EmptyDescription>
                  </Show>
                </div>
              )}
            </For>
          )}
        </For>
        <Show when={!models().length}>
          <EmptyDescription role="status">
            Current eligible models are unavailable. Existing choices will be checked again before
            saving; your draft is preserved if setup is blocked.
          </EmptyDescription>
        </Show>
        <EmptyDescription>
          Saved turns keep their requested models. Delegated agents use their own selected model or
          child workspace default. Review the lead’s actual model and payer before starting.
        </EmptyDescription>
      </Show>
    </section>
  )
}
