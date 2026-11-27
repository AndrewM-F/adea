import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelChoice, ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { DropdownMenuTrigger } from '@adea-ai/ui/components/ui/dropdown-menu'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { PromptInputControl } from '@adea-ai/ui/components/composites/prompt-input'
import { Brain, ChevronDown, CreditCard } from '@lucide/solid'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { readCostLatencyPreference } from './cost-latency-preference'
import { HarnessMark } from './harness-mark'
import { modelCostLatencyHint, rankSelectableModels } from './lead-model-ranking'
import {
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
  const currentInventory = () => (inventory.isFetching ? undefined : settledData(inventory))
  const currentDefaults = () => {
    const page = defaults.isFetching ? undefined : settledData(defaults)
    return page?.availability === 'available' ? page.defaults : undefined
  }
  /** The model the workspace default names for a role, when it is ready on this target. */
  const defaultModel = (role: Role) => projectRoleModel(currentInventory(), currentDefaults(), role)
  return { inventory, currentInventory, defaultModel }
}

function LeadTurnModelChoicesForClient(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
  onChange: (choices: LeadRequestedChoices) => void
  payerOnly?: boolean
}) {
  const { inventory, currentInventory, defaultModel } = useLeadModelInventory(props)
  // Why no model can run (the Pi host is down, no provider key yet), named in the menu with its fix.
  const setup = useModelSetup(props.client, () => props.workspaceId)
  // How the menus are ordered. It only sorts models the machine already reported as ready; the
  // pick, the workspace defaults and what is admitted do not change with it.
  const preference = readCostLatencyPreference()
  const models = createMemo(() =>
    rankSelectableModels(projectSelectableModels(currentInventory()), preference)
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
   * that effort for the next turn; "Harness default" drops the effort and keeps the model.
   */
  const pickEffort = (role: Role, effort: string) => {
    const model = effective(role)
    if (!model) return
    if (effort === DEFAULT) {
      const chosen = props.choices[role]
      if (!chosen?.thinkingLevel) return
      const { thinkingLevel: _dropped, ...rest } = chosen
      props.onChange({ ...props.choices, [role]: rest })
      return
    }
    const level = model.thinkingLevels?.find((item) => item === effort)
    if (!level) return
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
      label: 'Workspace default',
      provider: 'Workspace',
      description: defaultModel(role)?.choice.providerModel ?? 'Set in workspace settings',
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
  const leadEffort = () => props.choices.lead?.thinkingLevel
  const leadEffortLabel = () =>
    leadEfforts().find((option) => option.id === leadEffort())?.label ?? 'Harness default'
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
          {...(!models().length && inventory.isFetching
            ? { disabledReason: 'Checking models…' }
            : {})}
        />
        {/* Always beside the model, as in the Dev chat composer. A model with one level states
            the harness default and cannot change it. */}
        <Show
          when={leadEfforts().length > 0}
          fallback={
            <PromptInputControl
              type="button"
              class="shrink"
              aria-disabled="true"
              aria-label="Reasoning: Harness default"
              title={
                effective('lead')
                  ? 'This model has one reasoning level'
                  : 'Reasoning levels appear once a model is ready'
              }
            >
              <Brain aria-hidden="true" />
              <span data-control-label="">Harness default</span>
            </PromptInputControl>
          }
        >
          <ComposerPicker
            label="Reasoning"
            text={leadEffortLabel()}
            icon={<Brain aria-hidden="true" />}
          >
            <DropdownMenuRadioGroup
              value={leadEffort() ?? DEFAULT}
              onChange={(value: unknown) => typeof value === 'string' && pickEffort('lead', value)}
            >
              <DropdownMenuGroup>
                <DropdownMenuLabel>Reasoning</DropdownMenuLabel>
                <DropdownMenuRadioItem closeOnSelect value={DEFAULT}>
                  <OptionText name="Harness default" />
                </DropdownMenuRadioItem>
                <For each={leadEfforts()}>
                  {(option) => (
                    <DropdownMenuRadioItem closeOnSelect value={option.id}>
                      <OptionText name={option.label} />
                    </DropdownMenuRadioItem>
                  )}
                </For>
              </DropdownMenuGroup>
            </DropdownMenuRadioGroup>
          </ComposerPicker>
        </Show>
      </Show>
      <ComposerPicker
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
            <For each={payers()}>
              {(payer) => (
                <DropdownMenuRadioItem closeOnSelect value={payer.fundingSource}>
                  <OptionText name={payer.label} detail={payer.detail} />
                </DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
        <Show when={!payers().length}>
          <p role="status" class="text-muted-foreground px-2 py-1.5 text-xs">
            {inventory.isFetching ? 'Checking payers…' : 'No ready payers right now.'}
          </p>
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
            ? 'Adea holds the group lead’s turn to this payer. You still review the exact payer before it starts.'
            : 'Adea holds the turn to this payer. You still review the exact payer before the lead starts.'}
        </p>
      </ComposerPicker>
    </div>
  )
}

/** One line under the composer: whether the lead has a ready model, and when the payer is reviewed. */
export function LeadTurnReadyLine(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
}) {
  return (
    <Show when={props.client} keyed>
      {(client) => <LeadTurnReadyLineForClient {...props} client={client} />}
    </Show>
  )
}

function LeadTurnReadyLineForClient(props: {
  client: AgentHqApiClient
  workspaceId: string
  choices: LeadRequestedChoices
}) {
  const { currentInventory, defaultModel } = useLeadModelInventory(props)
  const setup = useModelSetup(props.client, () => props.workspaceId)
  const lead = () => {
    const chosen = props.choices.lead
    if (!chosen) return defaultModel('lead')
    return (
      projectSelectableModels(currentInventory()).find(
        (model) => choiceId(model.choice) === choiceId(chosen)
      ) ?? null
    )
  }
  // A lead whose model is paid another way than the payer asked for would be refused at prepare.
  const ready = () => Boolean(lead()) && !payerConflict(props.choices.payer, lead())
  const line = () =>
    `${ready() ? 'Lead ready' : 'Choose a lead model'} · ${
      props.choices.payer
        ? `${payerLabel(props.choices.payer)} pays, reviewed when you send`
        : 'payer reviewed when you send'
    }`
  return (
    <Show
      when={!setup.block()}
      fallback={
        <div class="px-1 pt-1.5">
          <ModelSetupLine setup={setup} />
        </div>
      }
    >
      <Show when={currentInventory()}>
        <p
          class="text-muted-foreground flex items-center gap-1.5 px-1 pt-1.5 text-xs"
          data-lead-ready={ready() ? 'ready' : 'blocked'}
        >
          <span
            aria-hidden="true"
            class={`size-1.5 shrink-0 rounded-full ${ready() ? 'bg-success' : 'bg-warning'}`}
          />
          {line()}
        </p>
      </Show>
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

/** A compact pill in the composer bar that opens a menu of choices (T3 Code style). */
function ComposerPicker(props: {
  label: string
  text: string
  icon: JSX.Element
  children: JSX.Element
}) {
  const [open, setOpen] = createSignal(false)
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} placement="top-start" gutter={6}>
      {/* The Dev chat composer's pill (PromptInputControl), so both composers' controls match: the
          value truncates in a narrow composer and, below its container breakpoint, the pill shows
          only its icon (app-ui base.css), the tooltip keeping the full choice. */}
      <DropdownMenuTrigger
        as={PromptInputControl}
        class="shrink"
        aria-label={`${props.label}: ${props.text}`}
        title={`${props.label}: ${props.text}`}
      >
        {props.icon}
        <span data-control-label="">{props.text}</span>
        <ChevronDown aria-hidden="true" class="shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent class="w-72 max-w-full">{props.children}</DropdownMenuContent>
    </DropdownMenu>
  )
}
