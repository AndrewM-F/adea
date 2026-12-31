// Settings › Machines (adea#337): Your machines, Execution, Harnesses, Providers, Connections and
// Permissions & capabilities, each about one machine. Machines is where things are set up; a
// workspace only overrides (Settings › Workspaces › Overrides). The sticky machine target names that machine on every page,
// starts on This computer, and keeps its choice while the person moves between the pages; it never
// switches the active workspace, project or controlling client. Reads and writes are keyed by the
// machine's stable id (its folder host id), an answer for a machine that is no longer selected is
// dropped, and a machine that cannot be reached is shown read-only with the reason instead of
// accepting a write that would not land.
import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { projectQueryOptions, useQueries } from '@adea-ai/data'
import { ExecutionModeIcon } from '@adea-ai/dev-view/execution-mode'
import {
  createMachineFence,
  executionAccess,
  findMachineTarget,
  hasPrerequisites,
  listMachineHarnesses,
  listMachineRoots,
  listMachines,
  listProjectOverrides,
  machineAccess,
  machineTargets,
  readMachineExecution,
  setProjectOverride,
  withPrerequisites,
  writeMachineDefault,
  type LocalExecutionPreferences,
  type MachineExecutionSnapshot,
  type MachineTarget,
} from '@adea-ai/dev-view/machine-execution'
import {
  machineSettingsTarget,
  machineSetupMode,
  selectMachineSettingsTarget,
} from '@adea-ai/dev-view/machine-settings-target'
import { createGitButlerClient } from '@adea-ai/dev-view/gitbutler'
import type { MachinesSettingsParts } from '@adea-ai/dev-view/machines'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  createPrerequisiteFleet,
  fleetMachinePrerequisites,
  machinePrerequisitePort,
  machinePrerequisiteSnapshot,
  MachinePrerequisiteList,
  type PrerequisiteFleet,
} from '@adea-ai/dev-view/prerequisites'
import type { MachineHarness, MachineRoot, Project } from '@adea-ai/types/dev-runtime'
import type { ProjectSummary } from '@adea-ai/types'
import {
  executionCapabilities,
  EXECUTION_MODE_DESCRIPTIONS,
  EXECUTION_MODE_LABELS,
  EXECUTION_MODES,
  type ExecutionMode,
  type ExecutionModeCapability,
} from '@adea-ai/types/execution-mode'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMachineOps } from '@adea-ai/types/roam/machines'
import { harnessInstallCommand } from '@adea-ai/types/harness-catalog'
import { LOCAL_FOLDER_HOST_ID, sshFolderHostId } from '@adea-ai/types/machine-host'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import { Check, ChevronDown } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'

import type { MachineScopedSettingsSection, SettingsSection as Section } from './settings-section'
import { createStandingToast } from './standing-toast'

// Your machines (#331) and the per-machine harness inventory (#332) are Dev view's; each loads
// with its page only.
const MachinesSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.MachinesSettings }))
)
const MachineHarnessesPanel = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.MachineHarnessesPanel }))
)
// Adea on an SSH machine, set up and managed over that SSH connection, on its Permissions page.
const SshMachineAdeaSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({
    default: module.SshMachineAdeaSettings,
  }))
)
// Who can use an SSH machine through this computer (adea#313), on its Permissions page.
const SshMachineGrantsSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({
    default: module.SshMachineGrantsSettings,
  }))
)

// The machines Pi Roam works on, loaded only where Roam is on.
const RoamMachinesSettings = lazy(() =>
  import('./roam/machines-settings').then((module) => ({ default: module.RoamMachinesSettings }))
)

export type MachineSettingsProps = {
  section: MachineScopedSettingsSection
  runtime?: DevRuntimeService
  /** This computer's execution preferences (the device's settings provider). */
  local: LocalExecutionPreferences
  /** This computer's stored default, so a save elsewhere refreshes the page. */
  localExecutionMode: ExecutionMode | null
  /** Project names by id, for the project overrides. */
  projectNames?: ReadonlyMap<string, string>
  /** Lists each workspace's projects: the project overrides show only projects one of them has. */
  client?: AgentHqApiClient
  /** The workspaces the member belongs to, whose projects the overrides may list. */
  workspaceIds?: readonly string[]
  /** The prerequisite fleet (#330); by default one over the runtime, each machine in its scope. */
  prerequisites?: PrerequisiteFleet
  /** This computer's rows on the Execution page: default shell and worktree folder. */
  localExecutionRows?: () => JSX.Element
  /** This computer's OS grants and capabilities (the Permissions pane). */
  localPermissions?: () => JSX.Element
  /** This computer's harnesses, in the person's order (the device's connections service). */
  localHarnesses?: () => JSX.Element
  /** This computer's sign-ins and API keys. */
  localProviders?: () => JSX.Element
  /** Octy on this computer: its Pi host, agent models and who pays. */
  localOcty?: () => JSX.Element
  /** The install of Adea this computer runs (this app and its version), for its row's chip. */
  thisInstall?: Readonly<{ kind: 'desktop' | 'server'; version: string }> | undefined
  /** This computer's command-line tools. */
  localConnections?: () => JSX.Element
  /**
   * The machines on the person's account, drawn in the same Your machines table as SSH and direct
   * (`parts`), This computer first.
   */
  pairedMachines?: (parts: YourMachinesParts) => JSX.Element
  onSelectSection: (section: Section) => void
  /** Pi Roam's machines, below Your machines. Left out while Roam is off. */
  roam?: RoamConnection<RoamMachineOps>
}

/**
 * What Your machines hands the account machines: the table's parts (dev-view's), This computer's
 * runtime node, and the Execution and Agents links for a machine's row.
 */
export type YourMachinesParts = MachinesSettingsParts &
  Readonly<{
    thisNodeId: string | undefined
    onSelfNode: (nodeId: string | undefined) => void
    pageLinks: (machineId: string, title: string) => JSX.Element
    /** SSH and direct rows the account's machines draw as their own paths, left out here. */
    onLinkedEntries: (entryIds: ReadonlySet<string>) => void
  }>

/** The readiness list's mode switcher: every mode, ready or not, so its needs can be read. */
const readinessOptions = () =>
  EXECUTION_MODES.map((mode) => ({
    value: mode,
    label: EXECUTION_MODE_LABELS[mode],
    icon: <ExecutionModeIcon mode={mode} class="size-3.5" />,
  }))

/** A mode's capability in words: ready, or why not. */
const capabilityText = (capability: ExecutionModeCapability) =>
  capability.state === 'ready' ? 'Available.' : capability.hint

const runtimeReady = (runtime: DevRuntimeService | undefined) =>
  runtime?.state().status === 'ready' && runtime.preferenceScope?.() !== undefined

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

/** The Machines pages over the selected machine. */
/** A rows body still reading: skeleton rows padded like its rows, announced while it reads. */
function SectionLoading(props: { label: string }) {
  return (
    <div class="p-4">
      <LoadingSkeleton label={props.label} count={2} />
    </div>
  )
}

export function MachineSettings(props: MachineSettingsProps) {
  const [listed, setListed] = createSignal<readonly MachineTarget[]>()
  const [incomplete, setIncomplete] = createSignal(false)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const [ready, setReady] = createSignal(untrack(() => runtimeReady(props.runtime)))
  const reload = async () => {
    const isReady = runtimeReady(props.runtime)
    setReady(isReady)
    const found = isReady
      ? await listMachines(props.runtime)
      : { ssh: [], direct: [], peers: [], incomplete: false }
    if (disposed) return
    const now = machineTargets({
      ...found,
      ...(typeof navigator !== 'undefined' ? { localPlatform: navigator.platform } : {}),
    })
    // A list that fails when it is read again (after a save) does not take its machines away.
    const kept = found.incomplete
      ? (listed() ?? []).filter((target) => !findMachineTarget(now, target.id))
      : []
    setIncomplete(found.incomplete)
    setListed([...now, ...kept])
  }
  onSettled(() => {
    // Opened while the runtime still connects: the machines are read once it has.
    const connecting = runtimeReady(props.runtime) ? undefined : props.runtime?.ready
    if (!connecting) void reload()
    else
      void connecting.then(
        () => reload(),
        () => reload()
      )
  })
  const targets = () => listed() ?? machineTargets({})
  const selected = createMemo(() => findMachineTarget(targets(), machineSettingsTarget()))
  /**
   * The pages below are keyed on the machine's id, not its object: every reload (a saved default
   * reloads the list) builds new target objects, and keying on those remounted the whole page.
   */
  const selectedId = createMemo(() => selected()?.id)
  const fleet = createMemo(
    () =>
      props.prerequisites ??
      createPrerequisiteFleet({
        port: (machineId) =>
          runtimeReady(props.runtime) && props.runtime
            ? machinePrerequisitePort(props.runtime, machineId)
            : undefined,
      })
  )
  /** Your machines' Execution and Agents links: switch the shared target, then the page. */
  const openMachinePage = (machineId: string, page: 'execution' | 'agents') => {
    const target = findMachineTarget(targets(), machineId)
    selectMachineSettingsTarget(target?.id ?? (machineId as MachineTarget['id']))
    props.onSelectSection(page === 'execution' ? 'machine-execution' : 'machine-agents')
  }
  // This computer's row comes from the account inventory once it lists this machine's node.
  const [selfNodeId, setSelfNodeId] = createSignal<string>()
  // SSH and direct rows that reach an account machine are drawn under that machine, as its paths.
  const [linkedEntries, setLinkedEntries] = createSignal<ReadonlySet<string>>(new Set())
  /** A machine row's Execution and Agents links, when Settings has pages for that machine. */
  const pageLinks = (machineId: string, title: string) => (
    <Show when={findMachineTarget(targets(), machineId)}>
      <For each={['execution', 'agents'] as const}>
        {(page) => (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`${page === 'execution' ? 'Execution' : 'Agents'} on ${title}`}
            onClick={() => openMachinePage(machineId, page)}
          >
            {page === 'execution' ? 'Execution' : 'Agents'}
          </Button>
        )}
      </For>
    </Show>
  )
  const access = () => machineAccess(selected(), ready())
  /** Why no machine is selected: undefined while the list is still being read. */
  const missing = () =>
    listed() === undefined || selected()
      ? undefined
      : incomplete()
        ? "Couldn't read your machines"
        : 'That machine is no longer listed'
  const readOnlyReason = () => {
    if (!selected()) return missing() && `${missing()}.`
    const current = access()
    return current.writable ? undefined : current.why
  }
  // Why the selected machine's pages are read-only, for as long as it is selected; a toast, so the
  // pages keep their place.
  createStandingToast(() => {
    const why = props.section !== 'machines' && readOnlyReason()
    return why ? { tone: 'info', title: why } : undefined
  })
  return (
    <>
      {/* Your machines lists every machine; the pages after it are about the selected one. */}
      <Show when={props.section !== 'machines'}>
        <MachineTarget
          targets={targets()}
          selected={selected()}
          missing={missing()}
          onSelect={(target) => selectMachineSettingsTarget(target.id)}
        />
      </Show>
      <Show when={props.section === 'machines'}>
        <Loading fallback={<LoadingBar label="Loading machines" />}>
          <Show
            when={props.pairedMachines}
            fallback={
              <MachinesSettings
                runtime={props.runtime}
                onOpenMachinePage={openMachinePage}
                thisInstall={props.thisInstall}
              />
            }
          >
            {(paired) => (
              <MachinesSettings
                runtime={props.runtime}
                onOpenMachinePage={openMachinePage}
                thisInstall={props.thisInstall}
                // The account's machines are listed from its inventory, This computer first, so the
                // directory leaves out the rows that inventory draws.
                hideEntry={(entry) =>
                  (entry.id === 'local' && selfNodeId() !== undefined) ||
                  // Another row for this computer (its account route, merged with a nearby advert).
                  (selfNodeId() !== undefined &&
                    entry.aliases.includes(`device:${selfNodeId()}`)) ||
                  linkedEntries().has(entry.id) ||
                  entry.routes.every((route) => route.via === 'account')
                }
                frame={(parts) =>
                  paired()({
                    ...parts,
                    thisNodeId: props.runtime?.preferenceScope?.()?.runtimeNodeId,
                    onSelfNode: (nodeId) => {
                      setSelfNodeId(nodeId)
                    },
                    onLinkedEntries: (entryIds) => {
                      setLinkedEntries(entryIds)
                    },
                    pageLinks,
                  })
                }
              />
            )}
          </Show>
        </Loading>
        <Show when={props.roam}>
          {(roam) => (
            <Loading fallback={<LoadingSkeleton label="Reading machines" count={2} />}>
              <RoamMachinesSettings roam={roam()} />
            </Loading>
          )}
        </Show>
      </Show>
      <Show when={props.section === 'machine-execution' && selectedId()} keyed>
        {(_id) => (
          <MachineExecution
            target={selected()!}
            access={access()}
            runtime={props.runtime}
            local={props.local}
            localExecutionMode={props.localExecutionMode}
            projectNames={props.projectNames}
            client={props.client}
            workspaceIds={props.workspaceIds}
            fleet={fleet()}
            localRows={props.localExecutionRows}
            onSaved={() => void reload()}
            onOpenSourceControl={() => props.onSelectSection('source-control')}
          />
        )}
      </Show>
      <Show when={props.section === 'machine-agents' && selectedId()} keyed>
        {(id) => (
          <Show
            when={id === LOCAL_FOLDER_HOST_ID && props.localHarnesses}
            fallback={<MachineHarnesses target={selected()!} runtime={props.runtime} />}
          >
            {(render) => render()()}
          </Show>
        )}
      </Show>
      <Show when={props.section === 'machine-providers' && selectedId()} keyed>
        {(_id) => (
          <OnThisComputer
            target={selected()!}
            render={props.localProviders}
            elsewhere={`Provider keys never leave the machine that holds them. Add them in ADEA on ${selected()!.title}.`}
          />
        )}
      </Show>
      <Show when={props.section === 'machine-octy' && selectedId()} keyed>
        {(_id) => (
          <OnThisComputer
            target={selected()!}
            render={props.localOcty}
            elsewhere={`Octy on ${selected()!.title} is set up in ADEA there: its Pi host, models and who pays.`}
          />
        )}
      </Show>
      <Show when={props.section === 'machine-connections' && selectedId()} keyed>
        {(_id) => (
          <OnThisComputer
            target={selected()!}
            render={props.localConnections}
            elsewhere={`Command-line tools on ${selected()!.title} are listed in ADEA there.`}
          />
        )}
      </Show>
      <Show when={props.section === 'machine-permissions' && selectedId()} keyed>
        {(_id) => (
          <MachinePermissions
            target={selected()!}
            runtime={props.runtime}
            fleet={fleet()}
            local={props.localPermissions}
            onMachinesChanged={() => void reload()}
          />
        )}
      </Show>
    </>
  )
}

/**
 * A page only This computer can show (its own vault, its own tools): drawn for This computer, and
 * for any other machine a line saying where to find it.
 */
function OnThisComputer(props: {
  target: MachineTarget
  render?: () => JSX.Element
  elsewhere: string
}) {
  return (
    <Show
      when={props.target.id === LOCAL_FOLDER_HOST_ID}
      fallback={
        <EmptyDescription role="status" data-slot="machine-page-elsewhere">
          {props.elsewhere}
        </EmptyDescription>
      }
    >
      <Show
        when={props.render}
        fallback={
          <EmptyDescription role="status">
            This page needs ADEA Desktop on this computer.
          </EmptyDescription>
        }
      >
        {(render) => render()()}
      </Show>
    </Show>
  )
}

/**
 * The sticky machine identity on every machine page, patterned on the workspace target: the
 * selected machine, its state, and Change machine.
 */
function MachineTarget(props: {
  targets: readonly MachineTarget[]
  selected: MachineTarget | undefined
  /** Why no machine is selected, once the machines were read. */
  missing: string | undefined
  onSelect: (target: MachineTarget) => void
}) {
  return (
    <div
      class="sticky -top-4 z-10 -mt-4 bg-background pb-3 pt-4"
      data-slot="settings-machine-target-band"
    >
      <div
        class="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted px-3 py-2"
        data-slot="settings-machine-target"
        data-machine-id={props.selected?.id}
      >
        {/* The name keeps its width: the button moves under it before the name truncates. */}
        <span class="flex min-w-0 flex-auto items-center gap-3">
          <span class="flex shrink-0 items-center text-muted-foreground">
            <HostKindIcon kind={props.selected?.kind} off={props.selected?.off} class="size-4" />
          </span>
          <span class="flex min-w-0 flex-auto flex-col">
            <span class="truncate" title={props.selected?.title}>
              <Text as="span" variant="label">
                {props.selected
                  ? `Settings for ${props.selected.title}`
                  : (props.missing ?? 'Settings')}
              </Text>
            </span>
            <Show when={props.selected?.descriptor}>
              {(descriptor) => (
                <span class="truncate text-xs text-muted-foreground contain-inline-size">
                  {descriptor()}
                </span>
              )}
            </Show>
          </span>
        </span>
        <DropdownMenu placement="bottom-end" gutter={4}>
          <DropdownMenuTrigger
            as={Button}
            type="button"
            variant="outline"
            size="sm"
            class="ms-auto"
          >
            Change machine
            <ChevronDown aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent hideArrow>
            <MenuSearch items={props.targets} text={(target) => target.title}>
              {(shown) => (
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Machines</DropdownMenuLabel>
                  <For each={shown()} keyed={(target) => target.id}>
                    {(target) => (
                      <DropdownMenuItem
                        data-machine-target={target().id}
                        onSelect={() => props.onSelect(target())}
                      >
                        <span
                          class={
                            target().off ? 'flex text-destructive' : 'flex text-muted-foreground'
                          }
                        >
                          <HostKindIcon kind={target().kind} off={target().off} />
                        </span>
                        <span class="min-w-0 truncate" title={target().title}>
                          {target().title}
                        </span>
                        <Show when={target().id === props.selected?.id}>
                          <Check class="ms-auto size-4" aria-hidden="true" />
                          <span class="sr-only">(selected)</span>
                        </Show>
                      </DropdownMenuItem>
                    )}
                  </For>
                </DropdownMenuGroup>
              )}
            </MenuSearch>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

type ProjectOverrideChoice = ExecutionMode | 'default'

/** Execution: the machine's default mode, its readiness, project overrides and host options. */
function MachineExecution(props: {
  target: MachineTarget
  access: ReturnType<typeof machineAccess>
  runtime?: DevRuntimeService
  local: LocalExecutionPreferences
  localExecutionMode: ExecutionMode | null
  projectNames?: ReadonlyMap<string, string>
  client?: AgentHqApiClient
  workspaceIds?: readonly string[]
  fleet: PrerequisiteFleet
  localRows?: () => JSX.Element
  onSaved: () => void
  onOpenSourceControl: () => void
}) {
  const local = () => props.target.id === LOCAL_FOLDER_HOST_ID
  /** Whether this computer stores the target's default (an account machine keeps its own). */
  const access = () => executionAccess(props.target, props.access)
  const prerequisites = fleetMachinePrerequisites(props.fleet)
  const fence = createMachineFence()
  const [snapshot, setSnapshot] = createSignal<MachineExecutionSnapshot>()
  const [readFailed, setReadFailed] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'machine-execution-default-error' })
  /** What each mode can do there, with what the machine still lacks (#330). */
  const withReport = (base: MachineExecutionSnapshot['capabilities']) => {
    const report = props.fleet.state(props.target.id).report
    return withPrerequisites(
      base,
      report ? machinePrerequisiteSnapshot(props.target.id, report) : undefined
    )
  }
  const capabilities = () => {
    const current = snapshot()
    return current ? withReport(current.capabilities) : undefined
  }
  /** What a project override can choose: Worktree stays off while GitButler manages the checkout. */
  const projectCapabilities = () => {
    const current = snapshot()
    return current ? withReport(current.projectCapabilities) : undefined
  }
  const [readinessMode, setReadinessMode] = createSignal<ExecutionMode>()
  /** The mode whose readiness shows: the one picked here, a shortcut's, else the default. */
  const shownMode = (): ExecutionMode =>
    readinessMode() ?? machineSetupMode() ?? snapshot()?.defaultMode ?? 'local'
  const gitbutler = createMemo(() =>
    runtimeReady(props.runtime) && props.runtime ? createGitButlerClient(props.runtime) : undefined
  )
  const read = async () => {
    const request = fence.begin(props.target.id)
    try {
      const client = gitbutler()
      const next = await readMachineExecution(props.target, {
        local: props.local,
        ...(client ? { gitbutlerStatus: () => client.status() } : {}),
        ...(typeof navigator !== 'undefined' ? { browserPlatform: navigator.platform } : {}),
      })
      if (request.current()) {
        setSnapshot(next)
        setReadFailed(false)
      }
    } catch {
      if (request.current()) setReadFailed(true)
    }
  }
  onSettled(() => {
    void read()
    // A read only: installs are the person's click in the readiness list. A machine reached only
    // over SSH has nothing that could answer, so it is never asked.
    if (hasPrerequisites(props.target))
      void prerequisites.read(props.target.id).catch(() => undefined)
  })
  // Saved elsewhere, or read again after a save here: another machine's default comes with its target.
  createEffect(
    () => `${props.localExecutionMode} ${props.target.storedMode}`,
    () => void read(),
    { defer: true }
  )
  const choose = async (mode: ExecutionMode) => {
    const current = snapshot()
    if (!current || saving()) return
    const restoreFocus = keepFocus()
    setSaving(true)
    setError(undefined)
    try {
      // What the person sees decides: Sandbox reads its Docker Sandboxes check (adea#336).
      await writeMachineDefault(
        props.target,
        mode,
        { ...current, capabilities: capabilities() ?? current.capabilities },
        {
          local: props.local,
          ...(props.runtime ? { runtime: props.runtime } : {}),
        },
        access()
      )
      props.onSaved()
      await read()
    } catch (failure) {
      setError(errorText(failure, 'The default could not be saved.'))
    } finally {
      setSaving(false)
      restoreFocus()
    }
  }
  /** GitButler runs on this computer: never on Windows, and it does nothing for another machine. */
  const gitButlerRuns = () => local() && snapshot()?.gitbutler?.gitbutler.state !== 'unavailable'
  // The row's subtitle: what the chosen mode does, or why there is no choice to show.
  const defaultModeText = () => {
    const current = snapshot()
    if (!current)
      return readFailed()
        ? local()
          ? "This computer's execution settings aren't available right now."
          : "This machine's execution settings aren't available right now."
        : undefined
    const text = `${EXECUTION_MODE_DESCRIPTIONS[current.defaultMode]}${
      current.defaultMode === 'local' && gitButlerRuns() ? ' Best with GitButler.' : ''
    }`
    return current.origin === 'legacy' && local()
      ? `${text} From your earlier Worktrees setting.`
      : text
  }
  const options = () =>
    EXECUTION_MODES.map((mode) => ({
      value: mode,
      label: EXECUTION_MODE_LABELS[mode],
      icon: <ExecutionModeIcon mode={mode} class="size-3.5" />,
      disabled: capabilities()?.[mode].state === 'unsupported',
    }))
  return (
    <>
      <SettingsSection title="Execution mode">
        <SettingsRow
          label="Default"
          {...(defaultModeText() ? { description: defaultModeText() } : {})}
        >
          <Show
            when={snapshot()}
            fallback={
              <Show when={!readFailed()}>
                <Spinner size="inline" label="Reading execution settings" />
              </Show>
            }
          >
            {(current) => (
              <ChoiceGroup
                aria-label="Default execution mode"
                value={current().defaultMode}
                options={options()}
                disabled={!access().writable || saving()}
                onChange={(mode) => void choose(mode)}
              />
            )}
          </Show>
        </SettingsRow>
      </SettingsSection>
      <Show
        when={hasPrerequisites(props.target)}
        fallback={
          <SettingsSection title="Readiness" bodyLayout="content">
            <EmptyDescription role="status">
              Set up ADEA on this machine to check what it needs.
            </EmptyDescription>
          </SettingsSection>
        }
      >
        <SettingsSection title="Readiness" bodyLayout="content">
          <div class="flex flex-col gap-3" data-slot="machine-readiness">
            <ChoiceGroup
              aria-label="Readiness for"
              size="xs"
              value={shownMode()}
              options={readinessOptions()}
              onChange={(mode) => setReadinessMode(mode)}
            />
            <MachinePrerequisiteList
              fleet={props.fleet}
              machineId={props.target.id}
              mode={shownMode()}
              {...(props.access.writable ? {} : { readOnlyReason: props.access.why })}
            />
          </div>
        </SettingsSection>
      </Show>
      <Show when={local()}>
        <ProjectOverrides
          runtime={props.runtime}
          projectNames={props.projectNames}
          client={props.client}
          workspaceIds={props.workspaceIds}
          machineDefault={snapshot()?.defaultMode}
          capabilities={projectCapabilities()}
        />
        <SettingsSection title="This computer">
          {props.localRows?.()}
          <Show when={gitButlerRuns()}>
            <SettingsRow label="GitButler" description="Branch manager for Local sessions.">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => props.onOpenSourceControl()}
              >
                Open Source control
              </Button>
            </SettingsRow>
          </Show>
        </SettingsSection>
      </Show>
    </>
  )
}

/** A project override row: the binding and the name its workspace gives the project. */
export type ProjectOverrideRow = Readonly<{ project: Project; name: string }>

/**
 * The Projects rows. This computer's runtime keeps a binding for every project ever opened here,
 * in any workspace, including projects deleted since (a delete leaves the binding while a session
 * is live) and throwaway ones; the sidebar shows only the bindings a workspace lists. So does
 * this: a binding no workspace names is not a row, and a row is labelled with its name, never
 * its id.
 */
export function projectOverrideRows(
  projects: readonly Project[],
  names: ReadonlyMap<string, string>
): readonly ProjectOverrideRow[] {
  const rows: ProjectOverrideRow[] = []
  for (const project of projects) {
    const name = names.get(project.id)?.trim()
    if (name) rows.push({ project, name })
  }
  return rows.toSorted((left, right) => left.name.localeCompare(right.name))
}

/**
 * The names of the active projects in the member's workspaces, undefined while a list is still
 * loading. A list that fails adds nothing: its projects stay hidden rather than shown by id.
 */
export function workspaceProjectNames(
  lists: readonly Readonly<{
    isLoading: boolean
    isSuccess: boolean
    data: readonly ProjectSummary[] | undefined
  }>[],
  extra?: ReadonlyMap<string, string>
): ReadonlyMap<string, string> | undefined {
  if (lists.some((list) => list.isLoading)) return undefined
  const names = new Map<string, string>()
  for (const list of lists) {
    if (!list.isSuccess) continue
    for (const project of list.data ?? [])
      if (project.lifecycleState === 'active' && project.name.trim())
        names.set(project.id, project.name)
  }
  for (const [id, name] of extra ?? []) if (!names.has(id) && name.trim()) names.set(id, name)
  return names
}

/** One project's override row; its choices only rebuild when what the machine allows changes. */
function ProjectOverrideRowView(props: {
  row: () => ProjectOverrideRow
  machineDefault?: ExecutionMode
  capabilities?: MachineExecutionSnapshot['capabilities']
  saving: string | undefined
  onChoose: (project: Project, choice: ProjectOverrideChoice) => void
}) {
  // Only what the buttons show: a poll that changes a mode's reason, not whether it is pickable,
  // leaves every row's choices in place instead of building new option nodes.
  const optionKey = createMemo(() => {
    const defaultMode = props.machineDefault ?? ''
    const unsupported = EXECUTION_MODES.map((mode) =>
      props.capabilities?.[mode].state === 'unsupported' ? '1' : '0'
    ).join('')
    return `${defaultMode}\n${unsupported}`
  })
  // Keep each item reactive to saving too: the group's disabled state alone does not refresh
  // unchanged toggle items when the save finishes. This keeps option identity and focus intact.
  const options = createMemo(() => {
    const [machineDefault = '', unsupported = ''] = optionKey().split('\n')
    return [
      {
        value: 'default' as const,
        label: machineDefault
          ? `Default (${EXECUTION_MODE_LABELS[machineDefault as ExecutionMode]})`
          : 'Default',
        get disabled() {
          return props.saving !== undefined
        },
      },
      ...EXECUTION_MODES.map((mode, index) => ({
        value: mode,
        label: EXECUTION_MODE_LABELS[mode],
        get disabled() {
          return props.saving !== undefined || unsupported[index] === '1'
        },
      })),
    ]
  })
  return (
    <SettingsRow
      label={props.row().name}
      data-project-override={props.row().project.id}
      description={props.row().project.executionMode ? 'Own mode' : 'Uses the machine default'}
    >
      <ChoiceGroup
        aria-label={`Execution mode for ${props.row().name}`}
        size="xs"
        value={props.row().project.executionMode ?? 'default'}
        options={options()}
        disabled={props.saving !== undefined}
        onChange={(choice) => props.onChoose(props.row().project, choice)}
      />
    </SettingsRow>
  )
}

/** Each project on this computer: Use machine default, or its own mode. */
function ProjectOverrides(props: {
  runtime?: DevRuntimeService
  projectNames?: ReadonlyMap<string, string>
  client?: AgentHqApiClient
  workspaceIds?: readonly string[]
  machineDefault?: ExecutionMode
  capabilities?: MachineExecutionSnapshot['capabilities']
}) {
  const client = props.client
  const lists = client
    ? useQueries<readonly ProjectSummary[]>(() => ({
        queries: (props.workspaceIds ?? []).map((id) => projectQueryOptions.list(client, id)),
      }))
    : []
  const names = createMemo(() => workspaceProjectNames(lists, props.projectNames))
  const [projects, setProjects] = createSignal<readonly Project[]>()
  let previousRows: readonly ProjectOverrideRow[] | undefined
  // Rows whose project and name did not change keep their object, so one project's save does not
  // touch every other row in the table.
  const rows = createMemo(() => {
    const listed = projects()
    const known = names()
    if (!listed || !known) {
      previousRows = undefined
      return undefined
    }
    const next = projectOverrideRows(listed, known) as ProjectOverrideRow[]
    const previous = previousRows
    if (!previous) return (previousRows = next)
    if (previous.length !== next.length) return (previousRows = next)
    let inOrder = true
    for (let index = 0; index < next.length; index += 1)
      if (previous[index]!.project.id !== next[index]!.project.id) {
        inOrder = false
        break
      }
    if (inOrder) {
      let same = true
      for (let index = 0; index < next.length; index += 1) {
        const row = next[index]!
        const old = previous[index]!
        if (old.project === row.project && old.name === row.name) next[index] = old
        else same = false
      }
      if (same) return previous
      previousRows = next
      return next
    }
    const byId = new Map<string, ProjectOverrideRow>()
    for (const row of previous) byId.set(row.project.id, row)
    let same = true
    const reconciled = next.map((row, index) => {
      const old = byId.get(row.project.id)
      const stable = old && old.project === row.project && old.name === row.name ? old : row
      if (stable !== row || previous[index] !== stable) same = false
      return stable
    })
    if (same) return previous
    previousRows = reconciled
    return reconciled
  })
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'machine-project-override-error' })
  const [saving, setSaving] = createSignal<string>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const [failed, setFailed] = createSignal<string>()
  const read = async () => {
    try {
      const listed = await listProjectOverrides(props.runtime)
      if (!disposed) setProjects(listed)
    } catch (failure) {
      if (!disposed) setFailed(errorText(failure, "Couldn't read the projects."))
    }
  }
  onSettled(() => void read())
  const choose = async (project: Project, choice: ProjectOverrideChoice) => {
    if (saving()) return
    const restoreFocus = keepFocus()
    setSaving(project.id)
    setError(undefined)
    try {
      const updated = await setProjectOverride(
        props.runtime,
        project,
        choice === 'default' ? null : choice
      )
      if (!disposed)
        setProjects((current) =>
          (current ?? []).map((entry) => (entry.id === updated.id ? updated : entry))
        )
    } catch (failure) {
      if (!disposed) setError(errorText(failure, 'The project could not be changed.'))
      await read()
    } finally {
      if (!disposed) setSaving(undefined)
      restoreFocus()
    }
  }
  /** Why a mode the projects cannot pick is off, when the machine's default is the reason. */
  const heldBack = createMemo(
    () =>
      EXECUTION_MODES.flatMap((mode) => {
        const capability = props.capabilities?.[mode]
        return capability?.state === 'unsupported' && capability.reason === 'machine_mode'
          ? [{ mode, hint: capability.hint }]
          : []
      }),
    {
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          (entry, index) => entry.mode === next[index]?.mode && entry.hint === next[index]?.hint
        ),
    }
  )
  return (
    <SettingsSection title="Projects" help="A project can use its own mode on this computer.">
      <Show
        when={(rows()?.length ?? 0) > 0}
        fallback={
          <Show
            when={rows()}
            fallback={
              <Show when={failed()} fallback={<SectionLoading label="Reading projects" />}>
                {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
              </Show>
            }
          >
            <EmptyDescription>No projects on this computer yet.</EmptyDescription>
          </Show>
        }
      >
        <For each={rows() ?? []} keyed={(row) => row.project.id}>
          {(row) => (
            <ProjectOverrideRowView
              row={row}
              machineDefault={props.machineDefault}
              capabilities={props.capabilities}
              saving={saving()}
              onChoose={choose}
            />
          )}
        </For>
        <For each={heldBack()}>
          {(entry) => (
            <p
              class="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground"
              data-project-override-hint={entry.mode}
            >
              <ExecutionModeIcon mode={entry.mode} class="size-3.5" />
              <span>
                {EXECUTION_MODE_LABELS[entry.mode]}: {entry.hint}
              </span>
            </p>
          )}
        </For>
      </Show>
    </SettingsSection>
  )
}

/**
 * Harnesses on the selected machine (#332): the per-machine inventory for this computer and every
 * paired or account machine. An SSH-only machine has no ADEA of its own to ask, so it lists what
 * `dev.machine.harnesses` finds there instead.
 */
function MachineHarnesses(props: { target: MachineTarget; runtime?: DevRuntimeService }) {
  const sshOnly = () => (props.target.id.startsWith('ssh:') ? props.target.ssh : undefined)
  return (
    <Show
      when={sshOnly()}
      fallback={
        <Loading fallback={<SectionLoading label="Reading harnesses" />}>
          <MachineHarnessesPanel machineId={props.target.id} runtime={props.runtime} />
        </Loading>
      }
    >
      {(machine) => (
        <RemoteHarnesses machine={machine()} target={props.target} runtime={props.runtime} />
      )}
    </Show>
  )
}

function RemoteHarnesses(props: {
  machine: string
  target: MachineTarget
  runtime?: DevRuntimeService
}) {
  const [harnesses, setHarnesses] = createSignal<readonly MachineHarness[]>()
  const [failed, setFailed] = createSignal<string>()
  /** The family whose install command was just copied. */
  const [copied, setCopied] = createSignal<string>()
  const fence = createMachineFence()
  onSettled(() => {
    const request = fence.begin(props.target.id)
    void listMachineHarnesses(props.runtime, props.machine).then(
      (found) => {
        if (request.current()) setHarnesses(found)
      },
      (error: unknown) => {
        if (request.current()) setFailed(errorText(error, "Couldn't read the harnesses."))
      }
    )
  })
  return (
    <SettingsSection title="Harnesses">
      {/* The pressed button's new words are only seen; this says them. */}
      <span role="status" class="sr-only">
        {copied() ? `Command copied for ${copied()}` : ''}
      </span>
      <Show
        when={harnesses()}
        fallback={
          <Show when={failed()} fallback={<SectionLoading label="Reading harnesses" />}>
            {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
          </Show>
        }
      >
        {(found) => (
          <For each={found()} keyed={(harness) => harness.family}>
            {(harness) => (
              <SettingsRow
                // The least width the path under the name needs: any narrower, the button wraps.
                class="[&_[data-slot=settings-row-content]]:min-w-48"
                label={harness().family}
                description={remoteHarnessDescription(harness())}
                data-machine-harness={harness().family}
              >
                <Show when={remoteHarnessFix(harness())}>
                  {(fix) => (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      title={fix().command}
                      aria-label={`${
                        copied() === harness().family ? 'Copied' : fix().label
                      }: ${harness().family}`}
                      data-machine-harness-fix={harness().family}
                      onClick={() =>
                        void navigator.clipboard.writeText(fix().command).then(
                          () => setCopied(harness().family),
                          () => setCopied(undefined)
                        )
                      }
                    >
                      {copied() === harness().family ? 'Copied' : fix().label}
                    </Button>
                  )}
                </Show>
                <Badge variant={remoteHarnessBadge(harness()).variant} size="sm">
                  {remoteHarnessBadge(harness()).label}
                </Badge>
              </SettingsRow>
            )}
          </For>
        )}
      </Show>
    </SettingsSection>
  )
}

/**
 * An SSH machine's harness row (adea#349): found and starting, found but broken (its own version
 * check failed there, so it would exit at once), or not installed.
 */
export function remoteHarnessBadge(harness: MachineHarness): Readonly<{
  label: string
  variant: 'success' | 'warning' | 'secondary'
}> {
  if (!harness.path) return { label: 'Not installed', variant: 'secondary' }
  if (harness.problem) return { label: 'Needs repair', variant: 'warning' }
  return { label: 'Installed', variant: 'success' }
}

export function remoteHarnessDescription(harness: MachineHarness): string {
  if (!harness.path) return 'Not installed'
  return harness.problem ? `${harness.path}: ${harness.problem}` : harness.path
}

/**
 * What repairs or installs it there: ADEA does not install on an SSH machine, so the row copies
 * the harness's own installer command for the person to run on it.
 */
export function remoteHarnessFix(
  harness: MachineHarness
): Readonly<{ label: string; command: string }> | undefined {
  if (harness.path && !harness.problem) return undefined
  const command = harnessInstallCommand(harness.family)
  if (!command) return undefined
  return { label: harness.path ? 'Copy repair command' : 'Copy install command', command }
}

/** Adea runs on the machine and is connected: it is paired directly or on the account too. */
export function hasAdeaRoute(target: MachineTarget): boolean {
  return (
    target.directId !== undefined ||
    target.aliases.some((alias) => alias.startsWith('direct:') || alias.startsWith('device:'))
  )
}

/** Permissions & capabilities on the selected machine. */
function MachinePermissions(props: {
  target: MachineTarget
  runtime?: DevRuntimeService
  fleet: PrerequisiteFleet
  local?: () => JSX.Element
  /** After Adea is set up on an SSH machine: it now has another route. */
  onMachinesChanged?: () => void
}) {
  // Sandbox reads the machine's Docker Sandboxes check, as Execution and New session do (adea#336).
  onSettled(() => {
    void fleetMachinePrerequisites(props.fleet)
      .read(props.target.id)
      .catch(() => undefined)
  })
  const sandbox = () => {
    const report = props.fleet.state(props.target.id).report
    return withPrerequisites(
      executionCapabilities({ hostId: props.target.id, reachable: !props.target.off }),
      report ? machinePrerequisiteSnapshot(props.target.id, report) : undefined
    ).sandbox
  }
  return (
    <>
      <SettingsSection title="Isolation">
        <SettingsRow label="Sandboxes" description={capabilityText(sandbox())}>
          <ExecutionModeIcon mode="sandbox" class="size-4 text-muted-foreground" />
        </SettingsRow>
      </SettingsSection>
      <Show
        when={props.target.id !== LOCAL_FOLDER_HOST_ID}
        fallback={
          <Show
            when={props.local}
            fallback={
              <EmptyDescription role="status">
                Permissions need ADEA Desktop on this computer.
              </EmptyDescription>
            }
          >
            {(render) => render()()}
          </Show>
        }
      >
        <SettingsSection title="System access">
          <SettingsRow
            label="OS permissions"
            description={`Granted on ${props.target.title} itself, not from here.`}
          />
        </SettingsSection>
        <Show when={props.target.ssh}>
          {(machine) => (
            <>
              <Loading fallback={<SectionLoading label="Reading ADEA" />}>
                <SshMachineAdeaSettings
                  runtime={props.runtime}
                  machine={machine()}
                  title={props.target.title}
                  connected={hasAdeaRoute(props.target)}
                  {...(props.onMachinesChanged ? { onSetUp: props.onMachinesChanged } : {})}
                />
              </Loading>
              <ApprovedFolders machine={machine()} target={props.target} runtime={props.runtime} />
              <Loading fallback={<SectionLoading label="Reading who can use it" />}>
                <SshMachineGrantsSettings
                  runtime={props.runtime}
                  target={sshFolderHostId(machine())}
                  machine={props.target.title}
                />
              </Loading>
            </>
          )}
        </Show>
      </Show>
    </>
  )
}

function ApprovedFolders(props: {
  machine: string
  target: MachineTarget
  runtime?: DevRuntimeService
}) {
  const [roots, setRoots] = createSignal<readonly MachineRoot[]>()
  const [failed, setFailed] = createSignal<string>()
  const fence = createMachineFence()
  onSettled(() => {
    const request = fence.begin(props.target.id)
    void listMachineRoots(props.runtime, props.machine).then(
      (found) => {
        if (request.current()) setRoots(found)
      },
      (error: unknown) => {
        if (request.current()) setFailed(errorText(error, "Couldn't read the folders."))
      }
    )
  })
  return (
    <SettingsSection title="Approved folders" help="ADEA works only inside folders you approve.">
      <Show
        when={roots()}
        fallback={
          <Show when={failed()} fallback={<SectionLoading label="Reading folders" />}>
            {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
          </Show>
        }
      >
        {(found) => (
          <Show
            when={found().length > 0}
            fallback={<EmptyDescription>No approved folders yet.</EmptyDescription>}
          >
            <For each={found()} keyed={(root) => root.id}>
              {(root) => (
                <SettingsRow
                  label={root().label}
                  description={
                    root().needsApproval ? 'Allow it again in Your machines' : root().path
                  }
                />
              )}
            </For>
          </Show>
        )}
      </Show>
    </SettingsSection>
  )
}
