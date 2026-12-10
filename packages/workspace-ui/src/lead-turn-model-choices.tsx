import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelChoice, ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { ComposerEffortPill, ComposerMenuPill } from '@adea-ai/dev-view/chat/composer-controls'
import { CreditCard } from '@lucide/solid'
import { createEffect, createMemo, For, Show } from 'solid-js'
import { readCostLatencyPreference } from './cost-latency-preference'
import { HarnessMark } from './harness-mark'
import { modelCostLatencyHint, rankSelectableModels } from './lead-model-ranking'
import {
  leadEffortLevel,
  projectModelReadiness,
  projectRoleModel,
  projectSelectableModels,
  type SelectableModel,
} from './lead-model-state'
import type { LeadRequestedChoices } from './lead-model-request'
import { ModelSetupLine, useModelSetup } from './model-setup'
import { payerConflict, payerLabel, payerOptions } from './lead-payer'
import { ProviderMark } from './provider-mark'

type Role = 'lead' | 'child'
const DEFAULT = 'default'
const ANY_PAYER = 'any'

const choiceId = (choice: ApiModelChoice) => `${choice.connectionRef}\u0000${choice.providerModel}`

/** Effort names for the levels a bare capitalised id would get wrong. */
const EFFORT_LABELS: Partial<Record<ApiModelThinkingLevel, string>> = { xhigh: 'Extra high' }
const effortOptions = (levels: readonly ApiModelThinkingLevel[] | undefined) =>
  levels?.map((id) => ({ id, label: EFFORT_LABELS[id] ?? id[0]!.toUpperCase() + id.slice(1) }))

/**
 * The lead conversation's model controls, drawn as compact dropdowns in the composer bar: the lead
 * model, its reasoning effort, and who pays. A pick applies to the next saved message
 * only. It never changes workspace defaults or authorizes a model call: a payer pick is a request
 * Adea enforces at prepare, and the exact payer is still shown for review before the lead starts.
 */
export function LeadTurnModelChoices(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
  onChange: (choices: LeadRequestedChoices) => void
  /**
   * Only the "Who pays" pill: a group composer, whose addressed lead turn takes a payer pick with
   * the same meaning as a direct lead turn's, while its models are the group lead's own.
   */
  payerOnly?: boolean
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
  payerOnly?: boolean
}) {
  const { inventory, currentInventory, defaultModel, defaultLevel, settled } =
    useLeadModelInventory(props)
  // Why no model can run (the Pi host is down, no provider key yet), named in the menu with its fix.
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
      !props.payerOnly &&
      settled() &&
      !props.choices.lead &&
      !defaultModel('lead') &&
      models().length > 0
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
              'Not ready on this machine.',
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
    if (chosen) return models().find((item) => choiceId(item.choice) === choiceId(chosen)) ?? null
    return defaultModel(role)
  }
  /** The payers the machine's inventory offers: each funding source with a ready model. */
  const payers = createMemo(() => payerOptions(models()))
  const pickPayer = (value: string) => {
    const next = { ...props.choices }
    const payer = payers().find((option) => option.fundingSource === value)
    if (payer) next.payer = payer.fundingSource
    else if (value === ANY_PAYER) delete next.payer
    else return
    props.onChange(next)
  }
  // A group's lead runs its own models, so only the 1:1 lead's model can be checked against the payer.
  const conflict = () =>
    props.payerOnly ? null : payerConflict(props.choices.payer, effective('lead'))
  /**
   * The role's menu as the shared ModelSelector (the chat composer's picker): one searchable,
   * scrolling list. The lead runs on Pi Durable, so there is no harness to choose, only a model.
   */
  const modelOptions = (role: Role): ModelOption[] => [
    {
      id: DEFAULT,
      label: 'Default',
      provider: 'Workspace',
      description: defaultModel(role)?.choice.providerModel ?? 'None set yet',
    },
    ...models().map((model) => ({
      id: choiceId(model.choice),
      label: model.choice.providerModel,
      provider: providerName(model.provider),
      description: modelCostLatencyHint(model.costLatency) ?? model.accountRef,
    })),
    ...unready().map((model) => ({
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
            disabledReason: block.text,
          },
        ]
      : []
  }
  /** Its fix, under the list: start the Pi host, or open Settings › Providers. */
  const setupFooter = () => {
    const action = setup.block()?.action
    return action ? { label: action.label, onSelect: () => void setup.run(action.kind) } : undefined
  }
  /** Provider names back to ids, so each row and trigger draws the provider's mark. */
  const providerIds = createMemo(
    () => new Map(models().map((model) => [providerName(model.provider), model.provider]))
  )
  // The same marks as the Dev chat picker. The workspace default runs on Pi Durable, so it wears Pi's.
  const providerIcon = (provider: string) =>
    provider === 'Workspace' ? (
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
      aria-label={props.payerOnly ? 'Payer for the next lead turn' : 'Models for next lead turn'}
      class="flex min-w-0 items-center gap-0.5"
    >
      <Show when={!props.payerOnly}>
        <ModelSelector
          label="Lead model"
          providerIcon={providerIcon}
          models={modelOptions('lead')}
          value={props.choices.lead ? choiceId(props.choices.lead) : DEFAULT}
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
      </Show>
      <ComposerMenuPill
        label="Who pays"
        text={payerLabel(props.choices.payer)}
        icon={<CreditCard aria-hidden="true" />}
      >
        <DropdownMenuRadioGroup
          value={props.choices.payer ?? ANY_PAYER}
          onChange={(value: unknown) => typeof value === 'string' && pickPayer(value)}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Who pays</DropdownMenuLabel>
            <DropdownMenuRadioItem closeOnSelect value={ANY_PAYER}>
              <OptionText
                name={payerLabel(undefined)}
                detail={
                  props.payerOnly
                    ? 'Whoever pays for the group lead’s model'
                    : 'Whoever pays for the lead model'
                }
              />
            </DropdownMenuRadioItem>
            <For each={payers()} keyed={(payer) => payer.fundingSource}>
              {(payer) => (
                <DropdownMenuRadioItem closeOnSelect value={payer().fundingSource}>
                  <OptionText name={payer().label} detail={payer().detail} />
                </DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
        <Show when={!payers().length}>
          <Show
            when={!inventory.isFetching}
            fallback={
              <div class="px-2 py-1.5">
                <Spinner size="inline" label="Checking payers" />
              </div>
            }
          >
            <p role="status" class="text-muted-foreground px-2 py-1.5 text-xs">
              No ready payers right now.
            </p>
          </Show>
        </Show>
        <Show when={conflict()}>
          {(text) => (
            <p role="status" class="text-warning px-2 py-1.5 text-xs" data-payer-conflict="">
              {text()}
            </p>
          )}
        </Show>
        <p class="border-border text-muted-foreground mt-1 border-t px-2 pt-1.5 text-xs">
          {props.payerOnly
            ? 'ADEA holds the group lead’s turn to this payer. You still review the exact payer before it starts.'
            : 'ADEA holds the turn to this payer. You still review the exact payer before the lead starts.'}
        </p>
      </ComposerMenuPill>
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

function OptionText(props: { name: string; detail?: string }) {
  return (
    <span class="flex min-w-0 items-baseline gap-2">
      <span class="shrink-0 truncate text-sm font-medium">{props.name}</span>
      <Show when={props.detail}>
        <span class="text-muted-foreground min-w-0 truncate text-xs">{props.detail}</span>
      </Show>
    </span>
  )
}
