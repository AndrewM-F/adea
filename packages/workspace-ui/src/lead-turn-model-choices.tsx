import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelChoice, ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import type { AgentSummary } from '@adea-ai/types'
import { settledData } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { ComposerEffortPill } from '@adea-ai/dev-view/chat/composer-controls'
import { createEffect, createMemo, Show } from 'solid-js'
import { AgentStatusBadge } from './agent-status'
import { readCostLatencyPreference } from './cost-latency-preference'
import { HarnessMark } from './harness-mark'
import { modelCostLatencyHint, rankSelectableModels } from './lead-model-ranking'
import {
  leadEffortLevel,
  pickedModel,
  pickedModelProblem,
  projectModelReadiness,
  projectRoleModel,
  projectSelectableModels,
  type SelectableModel,
} from './lead-model-state'
import type { LeadRequestedChoices } from './lead-model-request'
import { agentSetupBlocked, ModelSetupLine, useModelSetup } from './model-setup'
import { ProviderMark } from './provider-mark'

type Role = 'lead' | 'child'
const DEFAULT = 'default'

const choiceId = (choice: ApiModelChoice) => `${choice.connectionRef}\u0000${choice.providerModel}`

/** Effort names for the levels a bare capitalised id would get wrong. */
const EFFORT_LABELS: Partial<Record<ApiModelThinkingLevel, string>> = { xhigh: 'Extra high' }
const effortOptions = (levels: readonly ApiModelThinkingLevel[] | undefined) =>
  levels?.map((id) => ({ id, label: EFFORT_LABELS[id] ?? id[0]!.toUpperCase() + id.slice(1) }))

/**
 * The lead conversation's model controls, drawn as compact dropdowns in the composer bar: the lead
 * model and its reasoning effort. A pick applies to the next saved message only and never changes
 * workspace defaults. Who pays is set once per machine in Settings › Machines › Octy.
 */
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

function useLeadModelInventory(props: { client: AgentHqApiClient; workspaceId: string }) {
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId)
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  // A read again (a reconnect, the machine coming back, a stale read on mount) keeps the last
  // answer on show until the new one lands. Blanking it for the read unmounted the Reasoning pill
  // and disabled the model pill under an open menu, which closed it the moment it was clicked.
  // What runs is still checked when the turn is prepared, never against this list.
  const currentInventory = () => settledData(inventory)
  const currentDefaults = () => {
    const page = settledData(defaults)
    return page?.availability === 'available' ? page.defaults : undefined
  }
  /** The model the workspace default names for a role, when it is ready on this target. */
  const defaultModel = (role: Role) => projectRoleModel(currentInventory(), currentDefaults(), role)
  /** The reasoning level the workspace default names for a role, if any. */
  const defaultLevel = (role: Role) => currentDefaults()?.[role]?.thinkingLevel
  /** Both reads answered, so a missing default model is a fact rather than a pending read. */
  const settled = () =>
    Boolean(currentInventory()) &&
    !inventory.isFetching &&
    !defaults.isFetching &&
    settledData(defaults)?.availability === 'available'
  return { inventory, currentInventory, defaultModel, defaultLevel, settled }
}

function LeadTurnModelChoicesForClient(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
  onChange: (choices: LeadRequestedChoices) => void
}) {
  const { inventory, currentInventory, defaultModel, defaultLevel, settled } =
    useLeadModelInventory(props)
  // Why no model can run (Pi Roam isn't running, no provider yet), named in the menu with its fix.
  const setup = useModelSetup(props.client, () => props.workspaceId)
  // How the menus are ordered. It only sorts models the machine already reported as ready; the
  // pick, the workspace defaults and what is admitted do not change with it.
  const preference = readCostLatencyPreference()
  const models = createMemo(() =>
    rankSelectableModels(projectSelectableModels(currentInventory()), preference)
  )
  // With no workspace default the lead can run on (none saved yet, as after adding a provider with
  // many models, or the saved one is not ready), "Default" would send a turn that is refused with
  // "Nothing ran". The pill starts on the first ready model instead, so the next message runs.
  createEffect(
    () =>
      settled() && !props.choices.lead && !defaultModel('lead') && models().length > 0
        ? models()[0]!.choice
        : undefined,
    (first) => {
      if (first && !props.choices.lead) props.onChange({ ...props.choices, lead: first })
    }
  )
  /** Models listed on an active connection that are not ready: shown disabled with their remedy. */
  const unready = createMemo(() =>
    (currentInventory()?.connections ?? [])
      .filter((connection) => connection.status === 'active')
      .flatMap((connection) =>
        connection.models
          .filter((model) => !projectModelReadiness(model.readiness).ready)
          .map((model) => ({
            id: choiceId({
              connectionRef: connection.connectionRef,
              providerModel: model.providerModel,
            }),
            name: model.providerModel,
            reason:
              projectModelReadiness(model.readiness).remedy?.message ??
              'Not ready on this computer.',
          }))
      )
  )
  const pick = (role: Role, id: string) => {
    const next = { ...props.choices }
    if (id === DEFAULT) delete next[role]
    else {
      const model = models().find((item) => choiceId(item.choice) === id)
      if (!model) return
      // An effort carries over only to a model that can run at it; otherwise the harness default.
      const level = props.choices[role]?.thinkingLevel
      next[role] =
        level && model.thinkingLevels?.includes(level)
          ? { ...model.choice, thinkingLevel: level }
          : model.choice
    }
    props.onChange(next)
  }
  /**
   * Sets the lead's reasoning effort. On the workspace default it pins the default's model with
   * that effort for the next turn. Every option is a real level; there is no "default" row.
   */
  const pickEffort = (role: Role, effort: string) => {
    const model = effective(role)
    if (!model) return
    const level = model.thinkingLevels?.find((item) => item === effort)
    if (!level) return
    if (level === leadEffort() && !props.choices[role]?.thinkingLevel) return
    props.onChange({ ...props.choices, [role]: { ...model.choice, thinkingLevel: level } })
  }
  /** The model the next lead turn asks for: the pick, else the workspace default. */
  const effective = (role: Role): SelectableModel | null => {
    const chosen = props.choices[role]
    return chosen ? pickedModel(currentInventory(), chosen) : defaultModel(role)
  }
  /** The menu row the pill names: the pick, on the connection that serves it now. */
  const pickedId = (role: Role) => {
    const chosen = props.choices[role]
    return chosen ? choiceId(effective(role)?.choice ?? chosen) : DEFAULT
  }
  /** A pick that cannot run now keeps its name in the pill and says why in its row. */
  const lostRow = (role: Role): ModelOption[] => {
    const chosen = props.choices[role]
    return chosen && !effective(role)
      ? [
          {
            id: choiceId(chosen),
            label: chosen.providerModel,
            provider: 'Not ready',
            disabledReason: pickedModelProblem(currentInventory(), chosen),
          },
        ]
      : []
  }
  /**
   * The role's menu as the shared ModelSelector (the chat composer's picker): one searchable,
   * scrolling list. The lead runs on Pi Durable, so there is no harness to choose, only a model.
   */
  const defaultName = (role: Role) => {
    const model = defaultModel(role)
    return model && modelDisplayName(model.choice.providerModel)
  }
  const modelOptions = (role: Role): ModelOption[] => [
    {
      id: DEFAULT,
      label: 'Default',
      provider: 'Workspace',
      description: defaultName(role) ?? 'None set yet',
    },
    ...models().map((model) => ({
      id: choiceId(model.choice),
      label: modelDisplayName(model.choice.providerModel),
      provider: providerName(model.provider),
      description: modelCostLatencyHint(model.costLatency) || model.accountRef,
    })),
    ...lostRow(role),
    ...unready()
      .filter((model) => model.id !== pickedId(role))
      .map((model) => ({
        id: `unready:${model.id}`,
        label: model.name,
        provider: 'Not ready',
        disabledReason: model.reason,
      })),
    ...setupRow(),
  ]
  /** The menu's own line for a workspace with no model to run: why, as a row that cannot be picked. */
  const setupRow = (): ModelOption[] => {
    const block = setup.block()
    return block
      ? [
          {
            id: `setup:${block.kind}`,
            label: block.text,
            provider: 'Setup',
            // The label is the reason: naming it again would show it twice in the row.
            disabledReason: '',
          },
        ]
      : []
  }
  /** Its fix, under the list: read again, or open Settings › Providers. */
  const setupFooter = () => {
    const action = setup.block()?.action
    return action ? { label: action.label, onSelect: () => void setup.run(action.kind) } : undefined
  }
  /** Provider names back to ids, so each row and trigger draws the provider's mark. */
  const providerIds = createMemo(
    () => new Map(models().map((model) => [providerName(model.provider), model.provider]))
  )
  // The same marks as the Dev chat picker. The workspace default runs on Pi Durable, so it wears Pi's.
  const modelIcon = (provider: string) =>
    // A line that cannot be picked names a reason, not a company.
    provider === 'Not ready' || provider === 'Setup' ? undefined : provider === 'Workspace' ? (
      <HarnessMark harnessId="pi" name="Pi Durable" class="size-4" />
    ) : (
      <ProviderMark
        providerId={providerIds().get(provider) ?? provider}
        name={provider}
        class="size-4"
      />
    )
  // The same controls as the Dev chat composer: one model selector with each provider's mark, then
  // Reasoning as its own pill with the Dev composer's icon. Delegated agents use the workspace's model for them
  // (Settings › Agent models), so the composer has no second model selector.
  const leadEfforts = () => effortOptions(effective('lead')?.thinkingLevels) ?? []
  /** The level the next turn runs at: the pick, else the workspace default's, else Pi's own. */
  const leadEffort = () =>
    leadEffortLevel(
      effective('lead')?.thinkingLevels,
      props.choices.lead?.thinkingLevel,
      props.choices.lead ? undefined : defaultLevel('lead')
    )
  return (
    <div
      role="group"
      aria-label="Models for next lead turn"
      class="flex min-w-0 items-center gap-0.5"
    >
      <ModelSelector
        label="Lead model"
        modelIcon={(model) => modelIcon(model.provider)}
        // A pick that cannot run now: the lead itself runs on Pi Durable.
        providerIcon={() => <HarnessMark harnessId="pi" name="Pi Durable" class="size-4" />}
        models={modelOptions('lead')}
        value={pickedId('lead')}
        searchThreshold={0}
        footer={setupFooter()}
        onChange={(id) => pick('lead', id)}
        {...(!models().length && inventory.isFetching ? { disabledReason: '' } : {})}
      />
      <Show when={!models().length && inventory.isFetching}>
        <Spinner size="inline" label="Checking models" />
      </Show>
      {/* Beside the model, as in the Dev chat composer: always a real level. */}
      <ComposerEffortPill
        options={leadEfforts()}
        value={leadEffort()}
        onChange={(level) => pickEffort('lead', level)}
      />
    </div>
  )
}

/** One line under the composer, only when no model can run: why, and its one-click fix. */
export function LeadTurnSetupLine(props: { client: AgentHqApiClient; workspaceId: string }) {
  return (
    <Show when={props.client} keyed>
      {(client) => <LeadTurnSetupLineForClient workspaceId={props.workspaceId} client={client} />}
    </Show>
  )
}

/** The lead Agent's status in its conversation's header: never Configured while no model can run. */
export function LeadAgentStatus(props: {
  agent: AgentSummary
  client: AgentHqApiClient
  workspaceId: string
}) {
  const setup = useModelSetup(props.client, () => props.workspaceId)
  return <AgentStatusBadge agent={props.agent} blocked={agentSetupBlocked(setup)} />
}

function LeadTurnSetupLineForClient(props: { client: AgentHqApiClient; workspaceId: string }) {
  const setup = useModelSetup(props.client, () => props.workspaceId)
  return (
    <Show when={setup.block()}>
      <div class="px-1 pt-1.5">
        <ModelSetupLine setup={setup} />
      </div>
    </Show>
  )
}
