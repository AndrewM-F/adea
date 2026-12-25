import { MachineNotConnectedError, type AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelChoice, ApiModelRole } from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import { useProviderKeysQuery } from '@adea-ai/data/control-plane'
import {
  modelConnectionsQueryKeys,
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
  useSetWorkspaceModelDefaultsMutation,
} from '@adea-ai/data/model-connections'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { dismissNotice, notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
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
import { RefreshCw } from '@lucide/solid'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { type JSX } from '@solidjs/web'
import { connectLocalMachine } from './machine-connection'
import { createClientRequestId } from './request-id'
import { providerModelNotice } from './lead-model-notices'
import { modelDefaultsChoices, projectModelReadiness, subtasksFollowLead } from './lead-model-state'
import { pinnedSubtasksModel, pinSubtasksModel } from './subtasks-model-pin'
import { ModelPaneNotice, type ModelPaneNoticeTone } from './model-pane-notice'
import { focusWithAttention } from './focus-attention'
import { ProviderMark } from './provider-mark'
import { markWorkspaceLeadChanged } from './workspace-lead-revision'
import { openSettingsSection, useModelSetup } from './model-setup'
import { WorkspaceLeadStatus } from './workspace-lead-status'

const roles: readonly { role: ApiModelRole; label: string; verb: string }[] = [
  { role: 'lead', label: 'Lead', verb: 'Lead now uses' },
  { role: 'child', label: 'Tasks', verb: 'Tasks now use' },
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
  /** The provider's catalog id, for its mark. */
  providerId?: string
  choice: ApiModelChoice
  /** A saved default whose connection can no longer be chosen: shown, never offered. */
  disabled?: boolean
  /** Subtasks only: the entry that keeps Subtasks on whatever model the lead uses. */
  followsLead?: boolean
}>

/** The value of the Subtasks entry that follows the lead; never a connection's value. */
const FOLLOW_LEAD_VALUE = '\u0000follow-lead'

/** Names the toast for a failed save. */
const SAVE_FAILED = 'model-defaults-failed'

type Notice = Readonly<{
  tone: ModelPaneNoticeTone
  text: string
  action?: { label: string; onClick: () => void; busy?: boolean }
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
                {({ role, label }) => (
                  <ModelDefaultRow
                    role={role}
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
  // The same provider keys the Providers pane lists (one shared query): a key saved on the machine
  // whose models are not set up yet is named here, so the empty model rows explain themselves.
  const keys = useProviderKeysQuery(props.client, () => props.workspaceId)
  // A load that failed because the Pi host is down (or no provider key is held) says so, with
  // Start or Add provider key, instead of a bare "Couldn't load model settings".
  const setup = useModelSetup(props.client, () => props.workspaceId)
  // The models are read on the workspace's machine. Settings also opens from Dev view, Usage and
  // Home, which never mount the Agent view that connects it, so a machine this app serves is
  // connected here too; without it every read failed with "machine not connected" before any
  // request, and Retry could only fail the same way.
  const queryClient = useQueryClient()
  const connectMachine = () =>
    connectLocalMachine(props.client, props.workspaceId).then((connected) => {
      // Reads that failed before the drivers were registered are never retried on their own.
      if (connected)
        void queryClient.invalidateQueries({
          queryKey: modelConnectionsQueryKeys.all(props.workspaceId),
        })
    })
  createEffect(
    () => props.workspaceId,
    () => void connectMachine()
  )
  const [savingRole, setSavingRole] = createSignal<ApiModelRole>()
  // A refetch hides its earlier successful result until current metadata settles.
  const inventory = () => (connections.isFetching ? undefined : settledData(connections))
  const configured = () => (defaults.isFetching ? undefined : settledData(defaults))
  // The connection list keeps its last rows while it refreshes.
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
  // A save's outcome is a toast, so the rows never move under the picker.
  const saveNotice = () => `model-defaults:${props.workspaceId}`
  const dismissSaveNotices = () => {
    dismissNotice(saveNotice())
    dismissNotice(SAVE_FAILED)
  }
  // Its Retry saves through this pane, so the toast goes with it.
  createEffect(
    () => props.workspaceId,
    () => () => dismissNotice(SAVE_FAILED)
  )
  const refresh = () => {
    dismissSaveNotices()
    void connectMachine()
    markWorkspaceLeadChanged(props.workspaceId)
    // Refresh waits, disabled, for both reads; it has the keyboard's focus again when they end.
    const restoreFocus = keepFocus()
    void Promise.allSettled([connections.refetch(), defaults.refetch()]).then(restoreFocus)
  }
  /** The Subtasks model picked on purpose for this workspace, if any (see `subtasks-model-pin`). */
  const pinned = () => pinnedSubtasksModel(props.workspaceId)
  /**
   * Saves `choice` for `role`. For Subtasks, `follow` is the "Same as lead" entry: Subtasks follow
   * the lead from now on. Any other Subtasks pick is pinned, even when it is the lead's model.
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
    const modelName = modelDisplayName(choice.providerModel)
    const message =
      role === 'child' && follow
        ? 'Saved. Tasks now follow the lead.'
        : role === 'lead' && subtasksFollowLead(page?.defaults, pinned())
          ? `Saved. ${verb} ${modelName}. Tasks follow the lead.`
          : `Saved. ${verb} ${modelName}.`
    // Subtasks intent is kept beside the saved defaults, which have no room for it.
    const settleSubtasks = () => {
      if (role === 'child') pinSubtasksModel(workspaceId, follow ? null : choice)
    }
    const current = page?.defaults?.[role]
    // The saved model is already this one: only the Subtasks intent (if any) changes.
    if (current && sameModel(current, choice)) {
      const wasFollowing = subtasksFollowLead(page?.defaults, pinned())
      if (role !== 'child' || wasFollowing === follow) return
      settleSubtasks()
      notifySuccess(message, { key: saveNotice() })
      return
    }
    dismissSaveNotices()
    setSavingRole(role)
    // The pickers are disabled while the saved models are read again.
    const restoreFocus = keepFocus(() =>
      document.querySelector<HTMLElement>(`[data-model-role="${role}"] [role="combobox"]`)
    )
    try {
      await save.mutateAsync({
        ...modelDefaultsChoices(page?.defaults, role, choice, pinned()),
        expectedRevision: page?.defaults?.revision ?? 0,
        idempotencyKey: createClientRequestId(),
      })
      settleSubtasks()
      // Marked even if this pane was disposed mid-save: the default is persisted.
      markWorkspaceLeadChanged(workspaceId)
      if (workspaceId === props.workspaceId) notifySuccess(message, { key: saveNotice() })
    } catch {
      // Another window may have saved first, which moves the revision this save named: read the
      // defaults again, or Retry would name the old revision and be refused every time.
      await defaults.refetch()
      if (workspaceId === props.workspaceId)
        notifyError('Couldn’t save. Try again.', {
          key: SAVE_FAILED,
          action: () => (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => void setDefault(role, choice, follow)}
            >
              Retry
            </Button>
          ),
        })
    } finally {
      if (workspaceId === props.workspaceId) setSavingRole(undefined)
      restoreFocus()
    }
  }
  // The harness these models run on, beside the provider: a provider such as OpenCode Go shares a
  // name and mark with a harness, and the row has to say which one does the work.
  const runsOn = () => {
    const harness = inventory()?.target?.harness ?? listed()?.target?.harness
    return harness === 'pi' || harness === 'pi_durable' ? 'Pi' : undefined
  }
  const providerLabel = (provider: string) =>
    runsOn() ? `${providerName(provider)} · ${runsOn()}` : providerName(provider)
  // Only an active connection's ready models can become a default.
  const options = (): ModelOption[] =>
    (inventory()?.connections ?? [])
      .filter((connection) => connection.status === 'active')
      .flatMap((connection) =>
        connection.models
          .filter((model) => projectModelReadiness(model.readiness).ready)
          .map((model) => ({
            value: `${connection.connectionRef}\u0000${model.providerModel}`,
            label: modelDisplayName(model.providerModel),
            provider: providerLabel(connection.provider),
            providerId: connection.provider,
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
      label: modelDisplayName(choice.providerModel),
      provider: providerLabel(connection.provider),
      providerId: connection.provider,
      choice,
      disabled: true,
    }
  }
  /** The Subtasks entry that follows the lead: offered while the lead has a model. */
  const followOption = (): ModelOption | undefined => {
    const lead = configured()?.defaults?.lead
    if (!lead) return undefined
    const leadOption = rowOptions('lead').find((option) => sameChoice(option, lead))
    return {
      value: FOLLOW_LEAD_VALUE,
      label: 'Same as lead',
      provider: modelDisplayName(lead.providerModel),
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
      subtasksFollowLead(configured()?.defaults, pinned())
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
    const blocked = loadFailed() ? setup.block() : undefined
    if (blocked && (blocked.kind === 'host_down' || blocked.kind === 'host_starting'))
      return {
        tone: 'warn',
        text: blocked.text,
        // This page holds the switch already, so an "Open Octy" here would do nothing.
        ...(blocked.action && blocked.action.kind !== 'open_octy'
          ? {
              action: {
                label: blocked.action.label,
                busy: setup.busy(),
                onClick: () => void setup.run(blocked.action!.kind),
              },
            }
          : {}),
      }
    if (loadFailed())
      return {
        tone: 'warn',
        text:
          connections.error instanceof MachineNotConnectedError ||
          defaults.error instanceof MachineNotConnectedError
            ? 'Couldn’t load model settings: this workspace’s machine isn’t connected yet.'
            : 'Couldn’t load model settings.',
        action: { label: 'Retry', onClick: refresh },
      }
    const revoked = revokedLead()
    if (revoked)
      return {
        tone: 'info',
        text: `${providerName(revoked.provider)} disconnected. Pick another lead model.`,
      }
    const pending = canManage()
      ? providerModelNotice({
          keys: settledData(keys)?.connections,
          connections: inventory()?.connections,
          defaults: configured()?.defaults,
        })
      : undefined
    if (pending?.kind === 'key_found')
      return {
        tone: 'info',
        text: pending.text,
        action: { label: 'Review', onClick: () => reviewProviderKey(pending) },
      }
    if (pending)
      return { tone: 'info', text: pending.text, action: { label: 'Refresh', onClick: refresh } }
    if (!loading() && !canManage())
      return { tone: 'lock', text: 'Only admins can change connections.' }
    return undefined
  }
  const showEmptyConnections = () =>
    !loadFailed() && listed()?.availability === 'available' && listed()?.connections.length === 0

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
          <Show
            when={connections.isFetching || defaults.isFetching}
            fallback={<RefreshCw aria-hidden="true" />}
          >
            <Spinner size="inline" label={false} />
          </Show>
        </ActionButton>
      }
    >
      <div class="flex flex-col gap-3" aria-busy={loading() ? 'true' : undefined}>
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
                role={role}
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
        <p
          role="status"
          class={showEmptyConnections() ? 'text-sm text-muted-foreground' : 'sr-only'}
        >
          {showEmptyConnections() ? 'No model connections yet' : ''}
        </p>
      </div>
    </SettingsSection>
  )
}

/**
 * Leads to the key's Set up models: its row when it is on screen, else the Settings page that lists
 * the key (a key of this computer under Machines › Providers, a workspace's own under Overrides).
 */
function reviewProviderKey(key: Readonly<{ credentialId: string; inherited?: boolean }>) {
  const target = [...document.querySelectorAll<HTMLElement>('[data-provider-setup]')].find(
    (element) => element.dataset.providerSetup === key.credentialId
  )
  if (!target) {
    openSettingsSection(key.inherited ? 'machine-providers' : 'workspace-overrides')
    return
  }
  target.scrollIntoView({ block: 'center' })
  focusWithAttention(target)
}

function ModelRows(props: { children: JSX.Element }) {
  return (
    <div class="flex flex-col overflow-hidden rounded-lg border border-border divide-y divide-border">
      {props.children}
    </div>
  )
}

/**
 * One default-model row: a labelled Select over the eligible models. The shared
 * Select does not read the row's field context, so the trigger is named by its label.
 */
function ModelDefaultRow(props: {
  role: ApiModelRole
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
    <div
      class="flex min-h-12 flex-wrap items-center justify-end gap-x-3 gap-y-1 py-1.5 ps-3.5 pe-2"
      data-slot="model-default-row"
      data-model-role={props.role}
    >
      <span class="min-w-32 flex-1 truncate text-sm font-medium">{props.label}</span>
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
        // Never undefined: the shared Select would then keep showing a pick that did not save.
        value={props.selected ?? null}
        // A refreshed option list re-reports the current selection; only a real
        // change to an offered model is a save.
        onChange={(option) => {
          if (option && !option.disabled && option.value !== props.selected?.value)
            props.onSelect(option)
        }}
        optionValue="value"
        optionTextValue="label"
        optionDisabled="disabled"
        placeholder={
          props.loading ? (
            <Skeleton class="h-2.5 w-30" />
          ) : (
            <span class="block truncate" title={props.placeholder}>
              {props.placeholder}
            </span>
          )
        }
        disabled={props.disabled}
        itemComponent={(item) => (
          <SelectItem item={item.item} class="[&>div]:min-w-0">
            <span class="flex min-w-0 items-center gap-2">
              <Show when={item.item.rawValue.providerId && !item.item.rawValue.followsLead}>
                <ProviderMark
                  providerId={item.item.rawValue.providerId!}
                  name={item.item.rawValue.provider}
                  class="size-4"
                />
              </Show>
              <span class="flex min-w-0 flex-col">
                <span class="truncate">{item.item.rawValue.label}</span>
                <span class="truncate text-xs text-muted-foreground">
                  {item.item.rawValue.provider}
                </span>
              </span>
            </span>
          </SelectItem>
        )}
      >
        <SelectTrigger class="w-72 max-w-full" aria-label={props.label}>
          <SelectValue>
            {(state) => {
              const option = () => state.selectedOption() as ModelOption | undefined
              return (
                <span class="flex min-w-0 items-center gap-2">
                  <Show when={option()?.providerId && !option()?.followsLead}>
                    <ProviderMark
                      providerId={option()!.providerId!}
                      name={option()!.provider}
                      class="size-4"
                    />
                  </Show>
                  <span class="min-w-0 truncate font-medium">{option()?.label}</span>
                  {/* Only the room the model's name leaves, so the name is never the one cut. */}
                  <span class="min-w-0 flex-1 basis-0 truncate text-start text-xs text-muted-foreground">
                    {option()?.provider}
                  </span>
                </span>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent class="w-80" />
      </Select>
    </div>
  )
}
