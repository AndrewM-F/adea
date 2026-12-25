import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import { settledData } from '@adea-ai/data'
import {
  modelConnectionsQueryKeys,
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import {
  isOctySpendCap,
  OCTY_NO_SPEND_CAP,
  OCTY_SPEND_CAP_PRESETS_USD,
} from '@adea-ai/types/octy-spend-cap'
import { useQueryClient } from '@tanstack/solid-query'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { useProviderKeysQuery } from '@adea-ai/data/control-plane'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { payerConflict, payerLabel, payerOptions } from './lead-payer'
import { projectRoleModel, projectSelectableModels } from './lead-model-state'
import { octyDefaultPayer, setOctyDefaultPayer } from './octy-payer'
import { errorFields } from './pi-host-status'
import { chooseMachine, machineSelection } from './machine-selection'
import type { RelayApprovalService } from './platform'
import LeadModelPane from './lead-model-pane'

const HOST_HELP =
  'Octy runs on this computer’s Pi host, which holds its provider keys and runs its turns. Off stops the host and keeps it from starting until you turn it back on.'
const RUNS_ON_HELP =
  'One machine runs Octy for the whole workspace: its agents, history and spend. Pick one that stays on. Your other machines stay reachable for projects and sessions.'
const PAYER_HELP =
  'Who pays for Octy’s turns unless a turn asks otherwise. ADEA holds each turn to it, and you still review the exact payer before Octy starts.'

/** The Pi host's status as a chip: what the desktop names it (`PiDeviceStatus`). */
function hostChip(status: string | undefined): Readonly<{ label: string; tone: StatusTone }> {
  switch (status) {
    case 'running':
      return { label: 'Running', tone: 'success' }
    case 'disabled':
      return { label: 'Off', tone: 'neutral' }
    case 'host_starting':
    case 'idle':
      return { label: 'Starting', tone: 'pending' }
    case undefined:
      return { label: 'Checking', tone: 'unknown' }
    default:
      return { label: 'Not running', tone: 'warning' }
  }
}

/**
 * Why the switch can't be used here, or undefined for a read that only failed for now (offline, a
 * restart): a browser and an app without a host have no switch, and only managers may see it.
 */
function hostSwitchBlock(error: unknown): string | undefined {
  const { code, status } = errorFields(error)
  if (status === 404 || code === 'pi_device_unavailable')
    return 'Needs ADEA Desktop on this computer.'
  return status === 403 ? 'Only a workspace manager can change this.' : undefined
}

/**
 * Settings › Machines › Octy, "Pi host": whether Octy's Pi host runs on this machine. Only the
 * desktop app hosts one, so a browser shows the row read-only.
 */
export function OctyHostSection(props: { client: AgentHqApiClient; workspaceId: string }) {
  const queryClient = useQueryClient()
  const keys = useProviderKeysQuery(props.client, () => props.workspaceId)
  const [state, setState] = createSignal<Readonly<{ status: string; enabled: boolean }>>()
  /** Why this row can't be used here, in words. */
  const [blocked, setBlocked] = createSignal<string>()
  const [misses, setMisses] = createSignal(0)
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  // Only the newest answer counts: a read that was under way when the switch moved says the old state.
  let asked = 0
  const read = async (workspaceId: string) => {
    const own = ++asked
    const current = () => own === asked && workspaceId === props.workspaceId
    try {
      const next = await props.client.piHostSwitch(workspaceId)
      if (!current()) return
      setState(next)
      setBlocked(undefined)
      setMisses(0)
    } catch (error) {
      if (!current()) return
      const why = hostSwitchBlock(error)
      if (why) setBlocked(why)
      else setMisses((count) => count + 1)
    }
  }
  createEffect(
    () => props.workspaceId,
    (workspaceId) => {
      setState(undefined)
      setBlocked(undefined)
      setMisses(0)
      void read(workspaceId)
    }
  )
  // The keys answer (or refuse) anew each time the host starts or stops, wherever that was asked:
  // Start Pi host under Agent models, or another window. The chip follows it.
  createEffect(
    () => `${keys.dataUpdatedAt}:${keys.errorUpdatedAt}`,
    (_, before) => {
      if (before !== undefined && !busy()) void read(props.workspaceId)
    }
  )
  // A host on its way up, or one that did not answer, is asked again shortly, so the chip settles
  // on its own.
  createEffect(
    () => ({ status: state()?.status, missed: misses() > 0 }),
    ({ status, missed }) => {
      if (!missed && status !== 'host_starting' && status !== 'idle') return
      const timer = setTimeout(() => void read(props.workspaceId), missed ? 5_000 : 1_500)
      return () => clearTimeout(timer)
    }
  )
  const toggle = async (enabled: boolean) => {
    const workspaceId = props.workspaceId
    asked += 1
    setBusy(true)
    try {
      const next = await props.client.setPiHostEnabled(workspaceId, enabled)
      if (workspaceId === props.workspaceId) setState(next)
      // The keys and models live behind the host: read them again for its new state.
      await keys.refetch()
      void queryClient.invalidateQueries({
        queryKey: modelConnectionsQueryKeys.all(workspaceId),
      })
    } catch {
      notify('error', 'Couldn’t change it. Try again.', { key: 'octy-pi-host' })
      // The read this replaced is not coming back, so a chip on Starting would stay there.
      if (workspaceId === props.workspaceId) void read(workspaceId)
    } finally {
      setBusy(false)
    }
  }
  const chip = () => hostChip(state()?.status)
  return (
    <SettingsSection title="Pi host" help={HOST_HELP}>
      <SettingsRow
        label="Run Octy on this computer"
        help="Turn off to stop Octy’s Pi host here. Octy can’t run turns on this computer while it is off."
        description={blocked()}
      >
        <div class="flex items-center gap-2">
          <Show when={!blocked()}>
            <StatusChip tone={chip().tone} label={chip().label} data-pi-host-status="" />
            <Switch
              checked={state()?.enabled ?? true}
              disabled={busy() || !state()}
              onChange={(checked: boolean) => void toggle(checked)}
              aria-label="Run Octy on this computer"
              children={false}
            />
          </Show>
        </div>
      </SettingsRow>
    </SettingsSection>
  )
}

type HostChoice = Readonly<{ value: string; label: string; detail?: string }>
const ADD_MACHINE = '\u0000add-machine'
const OFF = 'off'

/** One paired machine Octy can run on, as the Runs on menu lists it. */
export type OctyHostMachine = Readonly<{ deviceId: string; name: string }>

/**
 * The Runs on menu: every machine by name (this computer as "This computer", with its name under
 * it), then Add machine, then Off. Add machine changes nothing; it opens Your machines.
 */
export function octyHostChoices(
  machines: readonly OctyHostMachine[],
  thisDeviceId: string | undefined
): HostChoice[] {
  return [
    ...machines
      .map((machine) =>
        machine.deviceId === thisDeviceId
          ? { value: machine.deviceId, label: 'This computer', detail: machine.name }
          : { value: machine.deviceId, label: machine.name }
      )
      .toSorted(
        (left, right) =>
          Number(right.value === thisDeviceId) - Number(left.value === thisDeviceId) ||
          left.label.localeCompare(right.label)
      ),
    { value: ADD_MACHINE, label: 'Add machine' },
    { value: OFF, label: 'Off', detail: 'Octy runs nowhere' },
  ]
}

/**
 * The machine that runs Octy while none is chosen: the one the workspace's connection resolved
 * (its first machine), else the only machine there is.
 */
export function defaultOctyHost(
  machines: readonly OctyHostMachine[],
  resolved: string | undefined
): string | undefined {
  if (resolved && machines.some((machine) => machine.deviceId === resolved)) return resolved
  return machines.length === 1 ? machines[0]!.deviceId : undefined
}

/**
 * Settings › Octy, "Runs on": which of the workspace's machines runs Octy, for every member and
 * every machine. With no choice, the workspace's first machine runs it, and the menu names that
 * machine. A workspace this computer serves itself has one machine, so it shows only the Pi host
 * switch.
 */
export function OctyRunsOnSection(props: {
  client: AgentHqApiClient
  workspaceId: string
  /** This computer's pairing ids, so its machine reads "This computer". */
  thisDevice?: RelayApprovalService['thisDevice']
  /** Opens Settings › Machines › Your machines, where Add machine is. */
  onAddMachine?: () => void
}) {
  const [host, setHost] = createSignal<string | 'off' | null>()
  const [machines, setMachines] = createSignal<readonly OctyHostMachine[]>([])
  const [thisDeviceId, setThisDeviceId] = createSignal<string>()
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  /** The choice or the machines could not be read, so nothing is named as Octy's machine. */
  const [unread, setUnread] = createSignal(false)
  const request = <T,>(path: string, init: RequestInit) => props.client.relayJson<T>(path, init)
  createEffect(
    () => props.workspaceId,
    (workspaceId) => {
      setHost(undefined)
      setUnread(false)
      void (async () => {
        const { readOctyHost } = await import('@adea-ai/api-client/relay-machines')
        const [read, nodes, device] = await Promise.all([
          readOctyHost(request, workspaceId).catch(() => undefined),
          props.client.listRuntimeNodes(workspaceId).catch(() => undefined),
          props.thisDevice?.(workspaceId).catch(() => null) ?? null,
        ])
        if (workspaceId !== props.workspaceId) return
        setUnread(!read || !nodes)
        setHost(read?.host ?? null)
        setThisDeviceId(device?.deviceId)
        setMachines(
          (nodes?.nodes ?? []).flatMap((node) =>
            node.pairingState === 'paired' && node.controlPlaneRuntimeNodeRefId
              ? [{ deviceId: node.controlPlaneRuntimeNodeRefId, name: node.displayName }]
              : []
          )
        )
      })()
    }
  )
  const options = createMemo(() => octyHostChoices(machines(), thisDeviceId()))
  /** The machine that answers while none is chosen, from the workspace's connection. */
  const fallback = () =>
    defaultOctyHost(
      machines(),
      machineSelection(props.workspaceId)?.choice?.machine?.deviceId ?? undefined
    )
  const selected = () => {
    const current = host()
    if (current === undefined || unread()) return undefined
    const value = current ?? fallback()
    if (value === undefined) return undefined
    return (
      options().find((option) => option.value === value) ?? {
        value,
        label: 'A removed machine',
      }
    )
  }
  const choose = async (option: HostChoice) => {
    if (option.value === ADD_MACHINE) {
      props.onAddMachine?.()
      return
    }
    // The machine that already answers by default stays the default: nothing to keep.
    if (!unread() && host() === null && option.value === fallback()) return
    const next = option.value
    if (!unread() && next === host()) return
    const workspaceId = props.workspaceId
    setBusy(true)
    try {
      const { writeOctyHost } = await import('@adea-ai/api-client/relay-machines')
      const saved = await writeOctyHost(request, workspaceId, next)
      chooseMachine(workspaceId, saved.host)
      if (workspaceId !== props.workspaceId) return
      setHost(saved.host)
      setUnread(false)
    } catch (error) {
      notify(
        'error',
        errorFields(error).status === 403
          ? 'Couldn’t change it. Only workspace admins can.'
          : 'Couldn’t change it. Try again.',
        { key: 'octy-runs-on' }
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsSection title="Runs on" help={RUNS_ON_HELP}>
      <SettingsRow label="Octy machine" help="Every member’s Octy turns run here.">
        <div class="flex max-w-full min-w-0 items-center gap-2">
          <Select<HostChoice>
            options={options()}
            // Never undefined: the shared Select would then keep showing its last pick.
            value={selected() ?? null}
            disabled={busy() || host() === undefined}
            placeholder={unread() ? 'Couldn’t load' : 'Choose a machine'}
            onChange={(option) => {
              if (option) void choose(option)
            }}
            optionValue="value"
            optionTextValue="label"
            itemComponent={(item) => (
              <SelectItem item={item.item} class="[&>div]:min-w-0">
                <span class="flex min-w-0 flex-col">
                  <span class="truncate" title={item.item.rawValue.label}>
                    {item.item.rawValue.label}
                  </span>
                  <Show when={item.item.rawValue.detail}>
                    {(detail) => (
                      <span class="truncate text-xs text-muted-foreground" title={detail()}>
                        {detail()}
                      </span>
                    )}
                  </Show>
                </span>
              </SelectItem>
            )}
          >
            <SelectTrigger class="w-58 max-w-full" aria-label="Octy machine">
              <SelectValue>
                {(state) => (
                  <span class="truncate font-medium">
                    {(state.selectedOption() as HostChoice | undefined)?.label}
                  </span>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent class="w-80" />
          </Select>
        </div>
      </SettingsRow>
    </SettingsSection>
  )
}

/** "$50", the way a cap reads in its menu. */
const capLabel = (cap: string) => (cap === OCTY_NO_SPEND_CAP ? 'No cap' : `$${cap}`)

/**
 * Settings › Octy › Who pays, "Spend cap": the most this workspace's Octy turns may spend and set
 * aside on this computer's Pi host, from a few presets. The host refuses a turn that would go past
 * it, and alerts at 40% of it. Shown only where this computer runs the host (Adea Desktop); a
 * change restarts the host with the new cap.
 */
export function OctySpendCapRow(props: { client: AgentHqApiClient; workspaceId: string }) {
  const [capUsd, setCapUsd] = createSignal<string>()
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  createEffect(
    () => props.workspaceId,
    (workspaceId) => {
      setCapUsd(undefined)
      let timer: ReturnType<typeof setTimeout> | undefined
      let left = false
      const read = () =>
        void props.client.piHostSwitch(workspaceId).then(
          (state) => {
            if (!left) setCapUsd(state.spendCapUsd)
          },
          (error: unknown) => {
            // One that only failed for now is asked again, or the row would stay away.
            if (!left && !hostSwitchBlock(error)) timer = setTimeout(read, 5_000)
          }
        )
      read()
      return () => {
        left = true
        clearTimeout(timer)
      }
    }
  )
  const change = async (next: string) => {
    if (!isOctySpendCap(next) || next === capUsd()) return
    const before = capUsd()
    const workspaceId = props.workspaceId
    // The answer belongs to the workspace it was asked for, not one opened meanwhile.
    const show = (cap: string | undefined) => {
      if (workspaceId === props.workspaceId) setCapUsd(cap)
    }
    setCapUsd(next)
    setBusy(true)
    try {
      const state = await props.client.setPiHostSpendCap(workspaceId, next)
      show(state.spendCapUsd ?? next)
    } catch {
      show(before)
      notify('error', 'Couldn’t change the spend cap. Try again.', { key: 'octy-spend-cap' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={capUsd()}>
      {(current) => (
        <SettingsRow
          label="Spend cap"
          help="Stop agents in this workspace when they have spent this much on this computer. Changing it restarts Octy here."
        >
          <NativeSelect
            aria-label="Spend cap"
            size="sm"
            disabled={busy()}
            value={current()}
            options={[OCTY_NO_SPEND_CAP, ...OCTY_SPEND_CAP_PRESETS_USD].map((preset) => ({
              value: preset,
              label: capLabel(preset),
            }))}
            onChange={(event) => void change(event.currentTarget.value)}
          />
        </SettingsRow>
      )}
    </Show>
  )
}

type PayerChoice = Readonly<{ value: string; label: string; detail: string }>
const ANY = 'any'

/**
 * Settings › Machines › Octy, "Who pays": the payer Octy's turns ask for by default. It used to be
 * a pill on every message in the Agent view's composer.
 */
export function OctyPayerSection(props: { client: AgentHqApiClient; workspaceId: string }) {
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId)
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  const models = createMemo(() => projectSelectableModels(settledData(inventory)))
  const current = () => octyDefaultPayer(props.workspaceId)
  const options = createMemo<PayerChoice[]>(() => {
    const offered = payerOptions(models())
    const picked = current()
    return [
      { value: ANY, label: payerLabel(undefined), detail: 'Whoever pays for the lead model' },
      ...offered.map((option) => ({
        value: option.fundingSource,
        label: option.label,
        detail: option.detail,
      })),
      // A saved payer this machine no longer offers stays shown, so the pick is never hidden.
      ...(picked && !offered.some((option) => option.fundingSource === picked)
        ? [{ value: picked, label: payerLabel(picked), detail: 'Not ready on this computer' }]
        : []),
    ]
  })
  const selected = () => options().find((option) => option.value === (current() ?? ANY))
  const conflict = () => {
    const page = settledData(defaults)
    const lead = projectRoleModel(
      settledData(inventory),
      page?.availability === 'available' ? page.defaults : undefined,
      'lead'
    )
    return payerConflict(current(), lead)
  }
  return (
    <SettingsSection title="Who pays" help={PAYER_HELP}>
      <SettingsRow
        label="Default payer"
        help="Used for every Octy turn in this workspace."
        description={conflict() ?? undefined}
        data-payer-conflict={conflict() ? '' : undefined}
      >
        <div class="flex w-58 max-w-full">
          <Select<PayerChoice>
            options={options()}
            value={selected()}
            onChange={(option) => {
              if (!option) return
              setOctyDefaultPayer(
                props.workspaceId,
                option.value === ANY ? undefined : (option.value as ApiModelFundingSource)
              )
            }}
            optionValue="value"
            optionTextValue="label"
            itemComponent={(item) => (
              <SelectItem item={item.item} class="[&>div]:min-w-0">
                <span class="flex min-w-0 flex-col">
                  <span class="truncate" title={item.item.rawValue.label}>
                    {item.item.rawValue.label}
                  </span>
                  <span
                    class="truncate text-xs text-muted-foreground"
                    title={item.item.rawValue.detail}
                  >
                    {item.item.rawValue.detail}
                  </span>
                </span>
              </SelectItem>
            )}
          >
            <SelectTrigger class="w-58 max-w-full" aria-label="Default payer">
              <SelectValue>
                {(state) => (
                  <span class="truncate font-medium">
                    {(state.selectedOption() as PayerChoice | undefined)?.label}
                  </span>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent class="w-80" />
          </Select>
        </div>
      </SettingsRow>
      <OctySpendCapRow client={props.client} workspaceId={props.workspaceId} />
    </SettingsSection>
  )
}

/**
 * Settings › Machines › Octy: the machine that runs Octy (account workspaces), Octy's access on
 * each machine (`machines`, drawn by the host that has a runtime), the Pi host, the agent models
 * and who pays.
 */
export function OctySettings(props: {
  client: AgentHqApiClient
  workspaceId: string
  machines?: () => JSX.Element
  thisDevice?: RelayApprovalService['thisDevice']
  onAddMachine?: () => void
}) {
  return (
    <>
      <Show when={!props.client.hasLocalAgent(props.workspaceId)}>
        <OctyRunsOnSection
          client={props.client}
          workspaceId={props.workspaceId}
          {...(props.thisDevice ? { thisDevice: props.thisDevice } : {})}
          {...(props.onAddMachine ? { onAddMachine: props.onAddMachine } : {})}
        />
      </Show>
      {props.machines?.()}
      <OctyHostSection client={props.client} workspaceId={props.workspaceId} />
      <LeadModelPane client={props.client} workspaceId={props.workspaceId} />
      <OctyPayerSection client={props.client} workspaceId={props.workspaceId} />
    </>
  )
}
