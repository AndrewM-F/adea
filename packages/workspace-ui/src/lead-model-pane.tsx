import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  ApiModelChoice,
  ApiModelConnection,
  ApiModelRole,
} from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
  useSetWorkspaceModelDefaultsMutation,
} from '@adea-ai/data/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { RefreshCw } from 'lucide-solid'
import { createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createClientRequestId } from './request-id'
import { modelDefaultsChoices, projectModelReadiness, threadsFollowLead } from './lead-model-state'
import { pinnedThreadsModel, pinThreadsModel } from './threads-model-pin'
import { ModelPaneNotice, type ModelPaneNoticeTone } from './model-pane-notice'
import { markWorkspaceLeadChanged } from './workspace-lead-revision'
import { WorkspaceLeadStatus } from './workspace-lead-status'

const roles: readonly { role: ApiModelRole; label: string; verb: string }[] = [
  { role: 'lead', label: 'Lead', verb: 'Lead now uses' },
  { role: 'child', label: 'Threads', verb: 'Threads now use' },
  { role: 'direct', label: 'Direct sessions', verb: 'Direct sessions now use' },
]

const TITLE = 'Agent models'
const DESCRIPTION = 'Which model each kind of chat uses.'

/** One model a default can be set to: an active connection's ready model. */
type ModelOption = Readonly<{
  value: string
  /** The model's name; the provider is its sub-label. */
  label: string
  provider: string
  choice: ApiModelChoice
  /** A saved default whose connection can no longer be chosen: shown, never offered. */
  disabled?: boolean
  /** Threads only: the entry that keeps Threads on whatever model the lead uses. */
  followsLead?: boolean
}>

/** The value of the Threads entry that follows the lead; never a connection's value. */
const FOLLOW_LEAD_VALUE = '\u0000follow-lead'

type Notice = Readonly<{
  tone: ModelPaneNoticeTone
  text: string
  action?: { label: string; onClick: () => void }
}>

const sameModel = (left: ApiModelChoice, right: ApiModelChoice) =>
  left.connectionRef === right.connectionRef && left.providerModel === right.providerModel

/** A concrete model entry for the choice; the follow-the-lead entry is never one. */
const sameChoice = (option: ModelOption, choice: ApiModelChoice) =>
  !option.followsLead && sameModel(option.choice, choice)

export default function LeadModelPane(props: { client?: AgentHqApiClient; workspaceId: string }) {
  const scope = createMemo(() =>
    props.client ? { client: props.client, workspaceId: props.workspaceId } : undefined
  )
  return (
    <Show
      when={scope()}
      keyed
      fallback={
        <SettingsSection title={TITLE} description={DESCRIPTION} bodyLayout="content">
          <div class="flex flex-col gap-3">
            <ModelPaneNotice tone="info" text="Model setup isn’t available here." />
            <ModelRows>
              <For each={roles}>
                {({ label }) => (
                  <ModelDefaultRow
                    label={label}
                    options={[]}
                    selected={undefined}
                    placeholder="Unavailable"
                    disabled
                    onSelect={() => undefined}
                  />
                )}
              </For>
            </ModelRows>
          </div>
        </SettingsSection>
      }
    >
      {(current) => <LeadModelContent {...current} />}
    </Show>
  )
}

function LeadModelContent(props: { client: AgentHqApiClient; workspaceId: string }) {
  const connections = useModelConnectionsQuery(props.client, () => props.workspaceId)
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  const save = useSetWorkspaceModelDefaultsMutation(props.client, () => props.workspaceId)
  const [saved, setSaved] = createSignal<string>()
  const [failed, setFailed] = createSignal<{
    role: ApiModelRole
    choice: ApiModelChoice
    follow: boolean
  }>()
  const [savingRole, setSavingRole] = createSignal<ApiModelRole>()
  // A refetch hides its earlier successful result until current metadata settles.
  const inventory = () => (connections.isFetching ? undefined : settledData(connections))
  const configured = () => (defaults.isFetching ? undefined : settledData(defaults))
  // The connection list keeps its last rows while it refreshes, marked as updating.
  const listed = () => settledData(connections)
  const loading = () => !inventory() || !configured()
  const loadFailed = () =>
    connections.isError ||
    defaults.isError ||
    inventory()?.availability === 'unavailable' ||
    configured()?.availability === 'unavailable'
  const canManage = () =>
    inventory()?.availability === 'available' &&
    configured()?.availability === 'available' &&
    inventory()?.canManage &&
    configured()?.canManage
  const refresh = () => {
    setSaved(undefined)
    setFailed(undefined)
    markWorkspaceLeadChanged(props.workspaceId)
    void connections.refetch()
    void defaults.refetch()
  }
  /** The Threads model picked on purpose for this workspace, if any (see `threads-model-pin`). */
  const pinned = () => pinnedThreadsModel(props.workspaceId)
  /**
   * Saves `choice` for `role`. For Threads, `follow` is the "Same as lead" entry: Threads follow
   * the lead from now on. Any other Threads pick is pinned, even when it is the lead's model.
   */
  const setDefault = async (role: ApiModelRole, choice: ApiModelChoice, follow = false) => {
    const page = configured()
    const connection = inventory()?.connections.find(
      (item) => item.connectionRef === choice.connectionRef
    )
    const model = connection?.models.find((item) => item.providerModel === choice.providerModel)
    if (
      !canManage() ||
      save.isPending ||
      connection?.status !== 'active' ||
      !projectModelReadiness(model?.readiness).ready
    )
      return
    const workspaceId = props.workspaceId
    const verb = roles.find((item) => item.role === role)!.verb
    const message =
      role === 'child' && follow
        ? 'Saved. Threads now follow the lead.'
        : role === 'lead' && threadsFollowLead(page?.defaults, pinned())
          ? `Saved. ${verb} ${choice.providerModel}. Threads follow the lead.`
          : `Saved. ${verb} ${choice.providerModel}.`
    // Threads intent is kept beside the saved defaults, which have no room for it.
    const settleThreads = () => {
      if (role === 'child') pinThreadsModel(workspaceId, follow ? null : choice)
    }
    const current = page?.defaults?.[role]
    // The saved model is already this one: only the Threads intent (if any) changes.
    if (current && sameModel(current, choice)) {
      const wasFollowing = threadsFollowLead(page?.defaults, pinned())
      if (role !== 'child' || wasFollowing === follow) return
      settleThreads()
      setFailed(undefined)
      setSaved(message)
      return
    }
    setSaved(undefined)
    setFailed(undefined)
    setSavingRole(role)
    try {
      await save.mutateAsync({
        ...modelDefaultsChoices(page?.defaults, role, choice, pinned()),
        expectedRevision: page?.defaults?.revision ?? 0,
        idempotencyKey: createClientRequestId(),
      })
      settleThreads()
      // Marked even if this pane was disposed mid-save: the default is persisted.
      markWorkspaceLeadChanged(workspaceId)
      if (workspaceId === props.workspaceId) setSaved(message)
    } catch {
      if (workspaceId === props.workspaceId) setFailed({ role, choice, follow })
    } finally {
      if (workspaceId === props.workspaceId) setSavingRole(undefined)
    }
  }
  // Only an active connection's ready models can become a default.
  const options = (): ModelOption[] =>
    (inventory()?.connections ?? [])
      .filter((connection) => connection.status === 'active')
      .flatMap((connection) =>
        connection.models
          .filter((model) => projectModelReadiness(model.readiness).ready)
          .map((model) => ({
            value: `${connection.connectionRef}\u0000${model.providerModel}`,
            label: model.providerModel,
            provider: providerName(connection.provider),
            choice: {
              connectionRef: connection.connectionRef,
              providerModel: model.providerModel,
            },
          }))
      )
  const savedConnection = (role: ApiModelRole) => {
    const choice = configured()?.defaults?.[role]
    if (!choice) return undefined
    return inventory()?.connections.find((item) => item.connectionRef === choice.connectionRef)
  }
  // A saved default keeps naming its model after the connection is revoked or the
  // model stops being ready, so the row still reads it; only a connection missing
  // from the inventory reads as unavailable.
  const savedOption = (role: ApiModelRole): ModelOption | undefined => {
    const choice = configured()?.defaults?.[role]
    const connection = savedConnection(role)
    if (
      !choice ||
      !connection?.models.some((model) => model.providerModel === choice.providerModel)
    )
      return undefined
    return {
      value: `${choice.connectionRef}\u0000${choice.providerModel}`,
      label: choice.providerModel,
      provider: providerName(connection.provider),
      choice,
      disabled: true,
    }
  }
  /** Threads' entry that follows the lead: offered while the lead has a model. */
  const followOption = (): ModelOption | undefined => {
    const lead = configured()?.defaults?.lead
    if (!lead) return undefined
    const leadOption = rowOptions('lead').find((option) => sameChoice(option, lead))
    return {
      value: FOLLOW_LEAD_VALUE,
      label: 'Same as lead',
      provider: lead.providerModel,
      choice: lead,
      ...(leadOption && !leadOption.disabled ? {} : { disabled: true }),
      followsLead: true,
    }
  }
  const rowOptions = (role: ApiModelRole): ModelOption[] => {
    const kept = savedOption(role)
    const eligible = options()
    return kept && !eligible.some((option) => sameChoice(option, kept.choice))
      ? [...eligible, kept]
      : eligible
  }
  const listedOptions = (role: ApiModelRole): ModelOption[] => {
    const follow = role === 'child' ? followOption() : undefined
    return follow ? [follow, ...rowOptions(role)] : rowOptions(role)
  }
  const selectedOption = (role: ApiModelRole) => {
    const choice = configured()?.defaults?.[role]
    if (
      role === 'child' &&
      configured()?.defaults?.lead &&
      threadsFollowLead(configured()?.defaults, pinned())
    )
      return followOption()
    if (!choice) return undefined
    return rowOptions(role).find((option) => sameChoice(option, choice))
  }
  /**
   * A role whose saved model can no longer run: its connection was revoked or removed, or the
   * model is not ready. The row keeps naming the model and says setup is required.
   */
  const setupRequired = (role: ApiModelRole): { detail: string } | undefined => {
    if (loading() || loadFailed()) return undefined
    const choice = configured()?.defaults?.[role]
    if (!choice) return undefined
    const connection = savedConnection(role)
    if (!connection)
      return { detail: 'This model’s connection is gone. Add its provider or pick another model.' }
    if (connection.status === 'revoked')
      return {
        detail: `${providerName(connection.provider)} was removed. Add it again or pick another model.`,
      }
    const model = connection.models.find((item) => item.providerModel === choice.providerModel)
    const readiness = projectModelReadiness(model?.readiness)
    if (!model) return { detail: 'This model is no longer offered. Pick another model.' }
    return readiness.ready
      ? undefined
      : { detail: readiness.remedy?.message ?? 'Pick another model.' }
  }
  const placeholder = (role: ApiModelRole) => {
    if (loadFailed()) return 'Unavailable'
    if (configured()?.defaults?.[role]) return 'Saved model unavailable'
    return 'Choose a model'
  }
  /** A saved lead default whose connection was revoked: pick another. */
  const revokedLead = () => {
    const connection = savedConnection('lead')
    return connection?.status === 'revoked' ? connection : undefined
  }
  const [leadFailing, setLeadFailing] = createSignal(false)
  // Exactly one notice: the most pressing fact wins. A failed lead outranks a failed settings
  // load, because the lead's own retry is the one that can provision or re-read it.
  const notice = (): Notice | undefined => {
    if (loadFailed() && leadFailing()) return undefined
    if (loadFailed())
      return {
        tone: 'warn',
        text: 'Couldn’t load model settings.',
        action: { label: 'Retry', onClick: refresh },
      }
    const lost = failed()
    if (lost)
      return {
        tone: 'bad',
        text: 'Couldn’t save. Try again.',
        action: {
          label: 'Retry',
          onClick: () => void setDefault(lost.role, lost.choice, lost.follow),
        },
      }
    const message = saved()
    if (message) return { tone: 'ok', text: message }
    const revoked = revokedLead()
    if (revoked)
      return {
        tone: 'info',
        text: `${providerName(revoked.provider)} disconnected. Pick another lead model.`,
      }
    if (!loading() && !canManage())
      return { tone: 'lock', text: 'Only admins can change connections.' }
    return undefined
  }
  return (
    <SettingsSection
      title={TITLE}
      description={DESCRIPTION}
      bodyLayout="content"
      action={
        <ActionButton
          variant="outline"
          size="icon-sm"
          aria-label="Refresh models"
          tooltip="Refresh models"
          disabled={connections.isFetching || defaults.isFetching}
          onClick={refresh}
        >
          <RefreshCw
            aria-hidden="true"
            class={
              connections.isFetching || defaults.isFetching
                ? 'animate-spin motion-reduce:animate-none'
                : undefined
            }
          />
        </ActionButton>
      }
    >
      <div class="flex flex-col gap-3" aria-busy={loading() || undefined}>
        <Show when={notice()}>
          {(shown) => (
            <ModelPaneNotice tone={shown().tone} text={shown().text} action={shown().action} />
          )}
        </Show>
        <WorkspaceLeadStatus
          client={props.client}
          workspaceId={props.workspaceId}
          suppressNotice={Boolean(notice())}
          onFailingChange={setLeadFailing}
        />
        <ModelRows>
          <For each={roles}>
            {({ role, label }) => (
              <ModelDefaultRow
                label={label}
                options={listedOptions(role)}
                selected={selectedOption(role)}
                setupRequired={setupRequired(role)}
                placeholder={placeholder(role)}
                loading={loading() && !loadFailed()}
                saving={savingRole() === role}
                // Not disabled while a save is in flight: the trigger keeps focus, so Escape
                // still reaches the dialog. setDefault ignores a second choice until it settles.
                disabled={!canManage()}
                onSelect={(option) =>
                  void setDefault(role, option.choice, option.followsLead === true)
                }
              />
            )}
          </For>
        </ModelRows>
        <Show when={!loadFailed()}>
          <h3 class="mt-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Connections
          </h3>
          <Show
            when={listed()?.availability === 'available' ? listed() : undefined}
            fallback={
              <div class="flex min-h-13 items-center gap-3 rounded-lg border border-border px-3">
                <Skeleton class="size-7.5" />
                <Skeleton class="h-2.5 w-44" />
              </div>
            }
          >
            {(page) => (
              <Show
                when={page().connections.length}
                fallback={
                  <p
                    role="status"
                    class="rounded-lg border border-dashed border-border px-3.5 py-3 text-sm text-muted-foreground"
                  >
                    No model connections yet
                  </p>
                }
              >
                <ul aria-label="Model connections" class="flex flex-col gap-2">
                  <For each={page().connections}>
                    {(connection) => (
                      <ConnectionRow connection={connection} updating={connections.isFetching} />
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
        </Show>
      </div>
    </SettingsSection>
  )
}

function ModelRows(props: { children: JSX.Element }) {
  return (
    <div class="flex flex-col overflow-hidden rounded-lg border border-border divide-y divide-border">
      {props.children}
    </div>
  )
}

/** One connection: provider initial, name, "account · N models", and a status tag. */
function ConnectionRow(props: { connection: ApiModelConnection; updating: boolean }) {
  const name = () => providerName(props.connection.provider)
  const notReady = () =>
    props.connection.models.filter((model) => !projectModelReadiness(model.readiness).ready).length
  const models = () =>
    props.connection.models.length === 1
      ? props.connection.models[0]!.providerModel
      : `${props.connection.models.length} models`
  const tag = (): { text: string; class: string } =>
    props.connection.status === 'revoked'
      ? { text: 'Revoked', class: 'bg-destructive/14 text-destructive' }
      : notReady()
        ? { text: `${notReady()} needs setup`, class: 'bg-warning/14 text-warning' }
        : { text: 'Ready', class: 'bg-success/14 text-success' }
  return (
    <li
      class={cn(
        'flex min-h-13 items-center gap-3 rounded-lg border border-border py-1.5 ps-3 pe-2',
        {
          'opacity-75': props.updating,
        }
      )}
      aria-busy={props.updating || undefined}
    >
      <span
        aria-hidden="true"
        class="grid size-7.5 shrink-0 place-items-center rounded-lg bg-foreground/8 text-sm font-bold"
      >
        {name().charAt(0).toUpperCase()}
      </span>
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="text-sm font-medium">{name()}</span>
        <span class="truncate text-xs text-muted-foreground">
          {props.connection.accountRef} · {models()}
        </span>
      </span>
      <Show
        when={!props.updating}
        fallback={<span class="shrink-0 text-xs text-muted-foreground">Updating</span>}
      >
        <span
          class={`h-5.5 shrink-0 rounded-full px-2.5 text-xs leading-5.5 font-medium ${tag().class}`}
        >
          {tag().text}
        </span>
      </Show>
    </li>
  )
}

/**
 * One default-model row: a labelled Select over the eligible models. The shared
 * Select does not read the row's field context, so the trigger is named by its label.
 */
function ModelDefaultRow(props: {
  label: string
  options: readonly ModelOption[]
  selected: ModelOption | undefined
  placeholder: string
  loading?: boolean
  saving?: boolean
  /** The saved model cannot run until its provider is set up again. */
  setupRequired?: { detail: string } | undefined
  disabled: boolean
  onSelect: (option: ModelOption) => void
}) {
  return (
    <div class="flex min-h-12 items-center gap-3 py-1.5 ps-3.5 pe-2" data-slot="model-default-row">
      <span class="flex-1 text-sm font-medium">{props.label}</span>
      <Show when={props.setupRequired}>
        {(state) => (
          <StatusChip
            tone="warning"
            label="Setup required"
            detail={state().detail}
            data-slot="model-setup-required"
          />
        )}
      </Show>
      <Show when={props.saving}>
        <span role="status" class="text-xs text-muted-foreground">
          Saving
        </span>
      </Show>
      <Select<ModelOption>
        options={[...props.options]}
        value={props.selected}
        // A refreshed option list re-reports the current selection; only a real
        // change to an offered model is a save.
        onChange={(option) => {
          if (option && !option.disabled && option.value !== props.selected?.value)
            props.onSelect(option)
        }}
        optionValue="value"
        optionTextValue="label"
        optionDisabled="disabled"
        placeholder={props.loading ? <Skeleton class="h-2.5 w-30" /> : props.placeholder}
        disabled={props.disabled}
        itemComponent={(item) => (
          <SelectItem item={item.item}>
            <span class="flex min-w-0 flex-col">
              <span class="truncate">{item.item.rawValue.label}</span>
              <span class="truncate text-xs text-muted-foreground">
                {item.item.rawValue.provider}
              </span>
            </span>
          </SelectItem>
        )}
      >
        <SelectTrigger class="w-58 max-w-full" aria-label={props.label}>
          <SelectValue>
            {(state) => {
              const option = () => state.selectedOption() as ModelOption | undefined
              return (
                <span class="flex min-w-0 items-baseline gap-2">
                  <span class="truncate font-medium">{option()?.label}</span>
                  <span class="shrink-0 text-xs text-muted-foreground">{option()?.provider}</span>
                </span>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent />
      </Select>
    </div>
  )
}
