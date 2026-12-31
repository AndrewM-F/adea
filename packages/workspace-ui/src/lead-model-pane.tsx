import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  ApiModelChoice,
  ApiModelConnection,
  ApiModelRole,
} from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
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
import {
  modelDefaultsChoices,
  modelReadinessReady,
  projectModelReadiness,
  subtasksFollowLead,
} from './lead-model-state'
import { pinnedSubtasksModel, pinSubtasksModel } from './subtasks-model-pin'
import { ModelPaneNotice, type ModelPaneNoticeTone } from './model-pane-notice'
import { ProviderMark } from './provider-mark'
import { markWorkspaceLeadChanged } from './workspace-lead-revision'
import { useModelSetup } from './model-setup'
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

/** No eligible models; shared so unchanged rows keep the same option list. */
const EMPTY_OPTIONS: readonly ModelOption[] = Object.freeze([])

/** Names the toast for a failed save. */
const SAVE_FAILED = 'model-defaults-failed'

type Notice = Readonly<{
  tone: ModelPaneNoticeTone
  text: string
  action?: { label: string; onClick: () => void; busy?: boolean }
}>

const sameModel = (left: ApiModelChoice, right: ApiModelChoice) =>
  left.connectionRef === right.connectionRef && left.providerModel === right.providerModel

const sameChoiceValue = (left: ApiModelChoice, right: ApiModelChoice) =>
  sameModel(left, right) && left.thinkingLevel === right.thinkingLevel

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
  // Why nothing can be picked (no provider yet, or the machine's agents still starting) is said here,
  // with what fixes it.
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
  const inventory = createMemo(() =>
    connections.isFetching ? undefined : settledData(connections)
  )
  const configured = createMemo(() => (defaults.isFetching ? undefined : settledData(defaults)))
  // The connection list keeps its last rows while it refreshes.
  const listed = createMemo(() => settledData(connections))
  const loading = createMemo(() => !inventory() || !configured())
  const loadFailed = createMemo(
    () =>
      connections.isError ||
      defaults.isError ||
      inventory()?.availability === 'unavailable' ||
      configured()?.availability === 'unavailable'
  )
  const canManage = createMemo(
    () =>
      inventory()?.availability === 'available' &&
      configured()?.availability === 'available' &&
      inventory()?.canManage &&
      configured()?.canManage
  )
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
  const pinned = createMemo(() => pinnedSubtasksModel(props.workspaceId))
  // Names are pure functions of their ids; cache them per mounted pane so refreshes and row
  // projections reuse them instead of reformatting every model and provider each time.
  const modelNames = new Map<string, string>()
  const modelName = (providerModel: string): string => {
    let name = modelNames.get(providerModel)
    if (name === undefined) {
      const formatted: string = modelDisplayName(providerModel)
      modelNames.set(providerModel, formatted)
      name = formatted
    }
    return name
  }
  const providerNames = new Map<string, string>()
  const baseProviderName = (provider: string): string => {
    let name = providerNames.get(provider)
    if (name === undefined) {
      const formatted: string = providerName(provider)
      providerNames.set(provider, formatted)
      name = formatted
    }
    return name
  }
  /**
   * Saves `choice` for `role`. For Subtasks, `follow` is the "Same as lead" entry: Subtasks follow
   * the lead from now on. Any other Subtasks pick is pinned, even when it is the lead's model.
   */
  const setDefault = async (role: ApiModelRole, choice: ApiModelChoice, follow = false) => {
    const page = configured()
    const lookup = inventoryLookup()
    const connection = lookup.connectionsByRef.get(choice.connectionRef)
    const model = lookup.modelsByRef.get(choice.connectionRef)?.get(choice.providerModel)
    if (
      !canManage() ||
      save.isPending ||
      connection?.status !== 'active' ||
      !modelReadinessReady(model?.readiness)
    )
      return
    const workspaceId = props.workspaceId
    const verb = roles.find((item) => item.role === role)!.verb
    const modelLabel = modelName(choice.providerModel)
    const message =
      role === 'child' && follow
        ? 'Saved. Tasks now follow the lead.'
        : role === 'lead' && subtasksFollowLead(page?.defaults, pinned())
          ? `Saved. ${verb} ${modelLabel}. Tasks follow the lead.`
          : `Saved. ${verb} ${modelLabel}.`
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
  const runsOn = createMemo(() => {
    const harness = inventory()?.target?.harness ?? listed()?.target?.harness
    return harness === 'pi' || harness === 'pi_durable' ? 'Pi' : undefined
  })
  const providerLabeler = createMemo(() => {
    const suffix = runsOn()
    const labels = new Map<string, string>()
    return (provider: string) => {
      let label = labels.get(provider)
      if (label === undefined) {
        const base = baseProviderName(provider)
        label = suffix ? `${base} · ${suffix}` : base
        labels.set(provider, label)
      }
      return label
    }
  })
  // Connection and model lookups for the current settled inventory, read once per change instead
  // of scanning every connection and model list for each row and save.
  const inventoryLookup = createMemo(() => {
    const connectionsByRef = new Map<string, ApiModelConnection>()
    const modelsByRef = new Map<string, Map<string, ApiModelConnection['models'][number]>>()
    const list = inventory()?.connections
    if (!list) return { connectionsByRef, modelsByRef }
    for (const connection of list) {
      if (connectionsByRef.has(connection.connectionRef)) continue
      connectionsByRef.set(connection.connectionRef, connection)
      const models = new Map<string, ApiModelConnection['models'][number]>()
      for (const model of connection.models) {
        if (!models.has(model.providerModel)) models.set(model.providerModel, model)
      }
      modelsByRef.set(connection.connectionRef, models)
    }
    return { connectionsByRef, modelsByRef }
  })
  // Only an active connection's ready models can become a default. The option list and its
  // objects are reused when a refresh returns the same inventory, so rows and the picker keep
  // their identity instead of rebuilding every option and formatting every name again.
  let eligibleCache = new Map<string, Map<string, ModelOption>>()
  let previousReadyOptions: readonly ModelOption[] = EMPTY_OPTIONS
  const readyOptions = createMemo(() => {
    const data = inventory()
    if (!data) return EMPTY_OPTIONS
    const labelOf = providerLabeler()
    const options: ModelOption[] = []
    const nextCache = new Map<string, Map<string, ModelOption>>()
    for (const connection of data.connections) {
      if (connection.status !== 'active') continue
      const provider = labelOf(connection.provider)
      let nextByModel = nextCache.get(connection.connectionRef)
      for (const model of connection.models) {
        if (!modelReadinessReady(model.readiness)) continue
        const previous = eligibleCache.get(connection.connectionRef)?.get(model.providerModel)
        const choice = {
          connectionRef: connection.connectionRef,
          providerModel: model.providerModel,
        }
        const label = modelName(model.providerModel)
        const option =
          previous &&
          previous.label === label &&
          previous.provider === provider &&
          previous.providerId === connection.provider &&
          !previous.disabled &&
          !previous.followsLead &&
          sameChoiceValue(previous.choice, choice)
            ? previous
            : {
                value: `${connection.connectionRef}\u0000${model.providerModel}`,
                label,
                provider,
                providerId: connection.provider,
                choice,
              }
        options.push(option)
        if (!nextByModel) {
          nextByModel = new Map()
          nextCache.set(connection.connectionRef, nextByModel)
        }
        if (!nextByModel.has(model.providerModel)) nextByModel.set(model.providerModel, option)
      }
    }
    eligibleCache = nextCache
    if (
      options.length === previousReadyOptions.length &&
      options.every((option, index) => option === previousReadyOptions[index])
    )
      return previousReadyOptions
    previousReadyOptions = options
    return options
  })
  const readyIndex = createMemo(() => {
    const index = new Map<string, Map<string, ModelOption>>()
    for (const option of readyOptions()) {
      let byModel = index.get(option.choice.connectionRef)
      if (!byModel) {
        byModel = new Map()
        index.set(option.choice.connectionRef, byModel)
      }
      if (!byModel.has(option.choice.providerModel))
        byModel.set(option.choice.providerModel, option)
    }
    return index
  })
  const readyOptionFor = (choice: ApiModelChoice) =>
    readyIndex().get(choice.connectionRef)?.get(choice.providerModel)
  const savedConnection = (role: ApiModelRole) => {
    const choice = configured()?.defaults?.[role]
    if (!choice) return undefined
    return inventoryLookup().connectionsByRef.get(choice.connectionRef)
  }
  // A saved default keeps naming its model after the connection is revoked or the
  // model stops being ready, so the row still reads it; only a connection missing
  // from the inventory reads as unavailable.
  const savedByRole = new Map<ApiModelRole, () => ModelOption | undefined>()
  for (const { role } of roles) {
    let previous: ModelOption | undefined
    savedByRole.set(
      role,
      createMemo(() => {
        const choice = configured()?.defaults?.[role]
        const connection = savedConnection(role)
        const models = connection
          ? inventoryLookup().modelsByRef.get(connection.connectionRef)
          : undefined
        if (!choice || !connection || !models?.has(choice.providerModel)) {
          previous = undefined
          return undefined
        }
        const label = modelName(choice.providerModel)
        const provider = providerLabeler()(connection.provider)
        if (
          previous &&
          previous.label === label &&
          previous.provider === provider &&
          previous.providerId === connection.provider &&
          previous.disabled === true &&
          !previous.followsLead &&
          sameChoiceValue(previous.choice, choice)
        )
          return previous
        const option: ModelOption = {
          value: `${choice.connectionRef}\u0000${choice.providerModel}`,
          label,
          provider,
          providerId: connection.provider,
          choice,
          disabled: true,
        }
        previous = option
        return option
      })
    )
  }
  /** The Subtasks entry that follows the lead: offered while the lead has a model. */
  let previousFollow: ModelOption | undefined
  const followOption = createMemo(() => {
    const lead = configured()?.defaults?.lead
    if (!lead) {
      previousFollow = undefined
      return undefined
    }
    const disabled = !readyOptionFor(lead)
    const provider = modelName(lead.providerModel)
    if (
      previousFollow &&
      previousFollow.provider === provider &&
      (previousFollow.disabled === true) === disabled &&
      sameChoiceValue(previousFollow.choice, lead)
    )
      return previousFollow
    const option: ModelOption = {
      value: FOLLOW_LEAD_VALUE,
      label: 'Same as lead',
      provider,
      choice: lead,
      ...(disabled ? { disabled: true } : {}),
      followsLead: true,
    }
    previousFollow = option
    return option
  })
  const rowOptionsByRole = new Map<ApiModelRole, () => readonly ModelOption[]>()
  for (const { role } of roles) {
    let previous: readonly ModelOption[] | undefined
    rowOptionsByRole.set(
      role,
      createMemo(() => {
        const kept = savedByRole.get(role)!()
        const eligible = readyOptions()
        const eligibleHasKept =
          kept !== undefined &&
          readyIndex().get(kept.choice.connectionRef)?.has(kept.choice.providerModel) === true
        const next = kept && !eligibleHasKept ? [...eligible, kept] : eligible
        if (
          previous &&
          previous.length === next.length &&
          next.every((option, index) => option === previous![index])
        )
          return previous
        previous = next
        return next
      })
    )
  }
  const listedOptionsByRole = new Map<ApiModelRole, () => readonly ModelOption[]>()
  for (const { role } of roles) {
    let previous: readonly ModelOption[] | undefined
    listedOptionsByRole.set(
      role,
      createMemo(() => {
        const row = rowOptionsByRole.get(role)!()
        const follow = role === 'child' ? followOption() : undefined
        const next = follow ? [follow, ...row] : row
        if (
          previous &&
          previous.length === next.length &&
          next.every((option, index) => option === previous![index])
        )
          return previous
        previous = next
        return next
      })
    )
  }
  const selectedOptionByRole = new Map<ApiModelRole, () => ModelOption | undefined>()
  for (const { role } of roles) {
    selectedOptionByRole.set(
      role,
      createMemo(() => {
        const page = configured()
        const choice = page?.defaults?.[role]
        if (
          role === 'child' &&
          page?.defaults?.lead &&
          subtasksFollowLead(page?.defaults, pinned())
        )
          return followOption()
        if (!choice) return undefined
        return (
          readyOptionFor(choice) ??
          (() => {
            const kept = savedByRole.get(role)!()
            return kept && sameChoice(kept, choice) ? kept : undefined
          })()
        )
      })
    )
  }
  /**
   * A role whose saved model can no longer run: its connection was revoked or removed, or the
   * model is not ready. The row keeps naming the model and says setup is required.
   */
  const setupRequiredByRole = new Map<ApiModelRole, () => { detail: string } | undefined>()
  for (const { role } of roles) {
    let previous: { detail: string } | undefined
    const detailOf = (detail: string) => {
      if (previous?.detail === detail) return previous
      previous = { detail }
      return previous
    }
    setupRequiredByRole.set(
      role,
      createMemo(() => {
        if (loading() || loadFailed()) return undefined
        const choice = configured()?.defaults?.[role]
        if (!choice) return undefined
        const connection = savedConnection(role)
        if (!connection)
          return detailOf(
            'This model’s connection is gone. Add its provider or pick another model.'
          )
        if (connection.status === 'revoked')
          return detailOf(
            `${baseProviderName(connection.provider)} was removed. Add it again or pick another model.`
          )
        const model = inventoryLookup()
          .modelsByRef.get(connection.connectionRef)
          ?.get(choice.providerModel)
        if (!model) return detailOf('This model is no longer offered. Pick another model.')
        if (modelReadinessReady(model.readiness)) return undefined
        const readiness = projectModelReadiness(model.readiness)
        return detailOf(readiness.remedy?.message ?? 'Pick another model.')
      })
    )
  }
  const placeholderByRole = new Map<ApiModelRole, () => string>()
  for (const { role } of roles) {
    placeholderByRole.set(
      role,
      createMemo(() => {
        if (loadFailed()) return 'Unavailable'
        if (configured()?.defaults?.[role]) return 'Saved model unavailable'
        return 'Choose a model'
      })
    )
  }
  /** A saved lead default whose connection was revoked: pick another. */
  const revokedLead = () => {
    const connection = savedConnection('lead')
    return connection?.status === 'revoked' ? connection : undefined
  }
  const [leadFailing, setLeadFailing] = createSignal(false)
  // Exactly one notice: the most pressing fact wins. A failed lead outranks a failed settings
  // load, because the lead's own retry is the one that can provision or re-read it.
  const notice = createMemo<Notice | undefined>(() => {
    if (loadFailed() && leadFailing()) return undefined
    const blocked = setup.block()
    if (blocked && blocked.kind !== 'failed')
      return {
        tone: 'warn',
        text: blocked.text,
        ...(blocked.action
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
        text: blocked?.text ?? 'Couldn’t load model settings.',
        action: { label: 'Retry', onClick: refresh },
      }
    const revoked = revokedLead()
    if (revoked)
      return {
        tone: 'info',
        text: `${baseProviderName(revoked.provider)} disconnected. Pick another lead model.`,
      }
    if (!loading() && !canManage())
      return { tone: 'lock', text: 'Only admins can change connections.' }
    return undefined
  })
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
                options={listedOptionsByRole.get(role)!()}
                selected={selectedOptionByRole.get(role)!()}
                setupRequired={setupRequiredByRole.get(role)!()}
                placeholder={placeholderByRole.get(role)!()}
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
        options={props.options}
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
