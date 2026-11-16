import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelChoice } from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { DropdownMenuTrigger } from '@adea-ai/ui/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@adea-ai/ui/components/ui/tooltip'
import { ChevronDown, CreditCard, RefreshCw, Sparkles, Users } from 'lucide-solid'
import { createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { readCostLatencyPreference, writeCostLatencyPreference } from './cost-latency-preference'
import {
  COST_LATENCY_PREFERENCES,
  modelCostLatencyHint,
  rankSelectableModels,
  type CostLatencyPreference,
} from './lead-model-ranking'
import {
  projectModelReadiness,
  projectRoleModel,
  projectSelectableModels,
  type SelectableModel,
} from './lead-model-state'
import type { LeadRequestedChoices } from './lead-model-request'
import { payerConflict, payerLabel, payerOptions } from './lead-payer'
import { executionTargetLabel } from './workspace-lead-presentation'

type Role = 'lead' | 'child'
const DEFAULT = 'default'
const ANY_PAYER = 'any'

const choiceId = (choice: ApiModelChoice) => `${choice.connectionRef}\u0000${choice.providerModel}`

/**
 * The lead conversation's model controls, drawn as compact dropdowns in the composer bar: the lead
 * model, the model delegated agents use, and who pays. A pick applies to the next saved message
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
  // How the menus are ordered. It only sorts models the machine already reported as ready; the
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
  const target = () => executionTargetLabel(currentInventory()?.target ?? null)
  const pick = (role: Role, id: string) => {
    const next = { ...props.choices }
    if (id === DEFAULT) delete next[role]
    else {
      const model = models().find((item) => choiceId(item.choice) === id)
      if (!model) return
      next[role] = model.choice
    }
    props.onChange(next)
  }
  /** The model the next lead turn asks for: the pick, else the workspace default. */
  const effective = (role: Role): SelectableModel | null => {
    const chosen = props.choices[role]
    if (chosen) return models().find((item) => choiceId(item.choice) === choiceId(chosen)) ?? null
    return defaultModel(role)
  }
  const triggerText = (role: Role) => {
    const chosen = props.choices[role]
    if (role === 'lead')
      return chosen?.providerModel ?? effective('lead')?.choice.providerModel ?? 'Lead: default'
    return chosen ? `Agents: ${chosen.providerModel}` : 'Agents: default'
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
  const refresh = (
    <div class="border-border text-muted-foreground mt-1 flex items-center justify-between gap-2 border-t px-2 pt-1.5 text-xs">
      <span class="truncate">{target() ?? 'Execution target not set'}</span>
      <ActionButton
        variant="ghost"
        size="icon-2xs"
        aria-label="Refresh models"
        tooltip="Refresh models"
        disabled={inventory.isFetching}
        onClick={() => void inventory.refetch()}
      >
        <RefreshCw aria-hidden="true" />
      </ActionButton>
    </div>
  )
  const modelMenu = (role: Role) => (
    <>
      <DropdownMenuRadioGroup
        value={props.choices[role] ? choiceId(props.choices[role]!) : DEFAULT}
        onChange={(id: unknown) => typeof id === 'string' && pick(role, id)}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            {role === 'lead' ? 'Lead model' : 'Model for delegated agents'}
          </DropdownMenuLabel>
          <DropdownMenuRadioItem closeOnSelect value={DEFAULT}>
            <OptionText
              name="Workspace default"
              detail={defaultModel(role)?.choice.providerModel ?? 'Set in workspace settings'}
            />
          </DropdownMenuRadioItem>
          <For each={models()}>
            {(model) => (
              <Tooltip disabled={!modelCostLatencyHint(model.costLatency)}>
                <TooltipTrigger
                  as={DropdownMenuRadioItem}
                  closeOnSelect
                  value={choiceId(model.choice)}
                >
                  <OptionText
                    name={model.choice.providerModel}
                    detail={`${providerName(model.provider)} · ${model.accountRef}`}
                  />
                </TooltipTrigger>
                <Show when={modelCostLatencyHint(model.costLatency)}>
                  {(hint) => <TooltipContent>{hint()}</TooltipContent>}
                </Show>
              </Tooltip>
            )}
          </For>
          <For each={unready()}>
            {(model) => (
              <DropdownMenuRadioItem closeOnSelect value={`unready:${model.id}`} disabled>
                <OptionText name={model.name} detail={model.reason} />
              </DropdownMenuRadioItem>
            )}
          </For>
        </DropdownMenuGroup>
      </DropdownMenuRadioGroup>
      <Show when={!models().length}>
        <p role="status" class="text-muted-foreground px-2 py-1.5 text-xs">
          {inventory.isFetching ? 'Checking models…' : 'No ready models right now.'}
        </p>
      </Show>
      <Show when={role === 'lead' && models().some((model) => model.costLatency)}>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={preference()}
          onChange={(value: unknown) => {
            const next = COST_LATENCY_PREFERENCES.find((option) => option.value === value)
            if (next) setPreference(next.value)
          }}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Order by</DropdownMenuLabel>
            <For each={COST_LATENCY_PREFERENCES}>
              {(option) => (
                <DropdownMenuRadioItem closeOnSelect value={option.value}>
                  <OptionText name={option.label} detail={option.hint} />
                </DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
      </Show>
      {refresh}
    </>
  )
  return (
    <div
      role="group"
      aria-label={props.payerOnly ? 'Payer for the next lead turn' : 'Models for next lead turn'}
      class="flex min-w-0 items-center gap-0.5"
    >
      <Show when={!props.payerOnly}>
        <ComposerPicker
          label="Lead model"
          text={triggerText('lead')}
          icon={<Sparkles aria-hidden="true" />}
          active={Boolean(props.choices.lead)}
        >
          {modelMenu('lead')}
        </ComposerPicker>
        <ComposerPicker
          label="Model for delegated agents"
          text={triggerText('child')}
          icon={<Users aria-hidden="true" />}
          active={Boolean(props.choices.child)}
        >
          {modelMenu('child')}
        </ComposerPicker>
      </Show>
      <ComposerPicker
        label="Who pays"
        text={payerLabel(props.choices.payer)}
        icon={<CreditCard aria-hidden="true" />}
        active={Boolean(props.choices.payer)}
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
  active: boolean
  children: JSX.Element
}) {
  const [open, setOpen] = createSignal(false)
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} placement="top-start" gutter={6}>
      <DropdownMenuTrigger
        as={Button}
        variant={props.active || open() ? 'secondary' : 'ghost'}
        size="xs"
        aria-label={`${props.label}: ${props.text}`}
        title={props.label}
        class="max-w-44 min-w-0"
      >
        {props.icon}
        <span class="truncate">{props.text}</span>
        <ChevronDown aria-hidden="true" class="shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent class="w-72 max-w-full">{props.children}</DropdownMenuContent>
    </DropdownMenu>
  )
}
