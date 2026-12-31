import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import { MusicToggle } from '@adea-ai/audio'
import { agentLifecycleLabel } from './agent-status'
import { DefaultEditorSetting, DefaultTerminalSetting } from './default-app-setting'
import { FileOpenersSetting } from './file-openers-setting'
import { ComposerSendKeySetting } from './composer-send-key-setting'
import { PaneFocusSetting } from './pane-focus-setting'
import { LoginItemSetting } from './login-item-setting'
import { WindowCaptureSetting } from './window-capture-setting'
import { NotificationPermissionSetting } from './notification-permission-setting'
import { CompletionSoundSetting } from './completion-sound-setting'
import { AppIconSetting } from './app-icon-picker'
import { createPreferenceSaver, type PreferenceSaveState } from './preference-saver'
import { PreferenceSaveOutcomeUnknown } from './preferences'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { SettingsRow, SettingsSection as Section } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import { createSignal, For, Loading, onCleanup, onSettled, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { CapabilityList } from './capability-card'
import { DeviceSyncSettings } from './device-sync-settings'
import { KeyboardShortcutsSettings } from './keyboard-shortcuts-settings'
import { PromptTemplatesSettings } from './prompt-templates-ui'
import { TopBarSettings } from './top-bar-settings'
import { focusSettingsSection, keepSettingsFocus } from './settings-focus'
import { keyedRows } from './keyed-rows'
import type { AppIconVariant } from '@adea-ai/app-ui/lib/app-icon'
import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import {
  defaultWorkspacePreferences,
  type CapabilitySnapshot,
  type WorkspacePlatformServices,
  type WorkspacePreferences,
} from './platform'
import type { MacPermissionsPageService } from '@adea-ai/dev-view/permissions'
import {
  isMachineScopedSection,
  isWorkspaceScopedSection,
  workspaceScopedSettingsSections,
  type SettingsSection,
} from './settings-section'
import { LOCAL_FOLDER_HOST_ID } from '@adea-ai/types/machine-host'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMachineOps } from '@adea-ai/types/roam/machines'
import type { LocalExecutionPreferences } from '@adea-ai/dev-view/machine-execution'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ChatTimesSetting } from './chat-times-setting'
import { OutputDetailSetting } from './output-detail-setting'
import { FilesEditorSettings } from './files-editor-settings'
import { LaunchSelectionSetting } from './launch-selection-setting'
import { ThreadNamingSetting } from './thread-naming-setting'
import { SessionSleepSetting } from './session-sleep-setting'
import { accountEmail } from './account-profile'
import { ProfileSettings } from './profile-settings'
import {
  MachineConnectionsBody,
  MachineHarnessesBody,
  MachineOctyBody,
  MachineProvidersBody,
  PairedMachinesBody,
  thisInstall,
  WorkspaceSettingsSectionBody,
} from './workspace-settings-panels'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Text } from '@adea-ai/ui/components/ui/typography'

// Lazy: Source control (and the dev-view GitButler client) loads only when its section opens.
const SourceControlPanel = lazy(() =>
  import('./source-control-settings').then((module) => ({ default: module.SourceControlPanel }))
)

// Lazy: the Machines pages (and their dev-view execution model) load only when one opens.
const MachineSettings = lazy(() =>
  import('./machine-settings').then((module) => ({ default: module.MachineSettings }))
)
const RoamHostSection = lazy(() =>
  import('./roam/host-settings').then((module) => ({ default: module.RoamHostSection }))
)
const WorktreeFolderPanel = lazy(() =>
  import('./source-control-settings').then((module) => ({ default: module.WorktreeFolderPanel }))
)
// Folder pairs kept in step with directly paired machines (adea#317), under Sync.
const FolderSyncPanel = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.FolderSyncPanel }))
)
const HostShellSetting = lazy(() =>
  import('./host-shell-setting').then((module) => ({ default: module.HostShellSetting }))
)
const SandboxSettings = lazy(() =>
  import('./sandbox-settings').then((module) => ({ default: module.SandboxSettings }))
)

/** Opens Settings › Machines › Execution on This computer. */
function openLocalExecution(select: (section: SettingsSection) => void): void {
  void import('@adea-ai/dev-view/machine-settings-target').then(
    ({ selectMachineSettingsTarget }) => {
      selectMachineSettingsTarget(LOCAL_FOLDER_HOST_ID)
      select('machine-execution')
    }
  )
}

// Lazy: Archived sessions (and its dev-view archive client) loads only when its section opens.
const ArchivedSessionsSettings = lazy(() =>
  import('./archived-sessions-settings').then((module) => ({
    default: module.ArchivedSessionsSettings,
  }))
)

// Lazy: the permissions pane (and its dev-view chunk) loads only when the
// section opens, never with the workspace chrome.
const PermissionsPane = lazy(() =>
  import('@adea-ai/dev-view/permissions').then((module) => ({ default: module.PermissionsPane }))
)

/** Names the workspace a workspace-scoped section is configuring, with a way to pick another. */
function WorkspaceTarget(props: { workspace: WorkspaceSummary; onChange: () => void }) {
  return (
    // Pinned to the top of the scrolling settings panel so the workspace being
    // edited stays in view. The band is opaque and bleeds upward through the panel's
    // padding (1rem) with a negative margin, so scrolled rows never show above the box.
    // It does not bleed sideways: rows sit in the same content width as the band, and a
    // negative side margin pushes the band past the tab panel that holds it and makes
    // the panel overflow horizontally.
    <div
      class="sticky -top-4 z-10 -mt-4 bg-background pb-3 pt-4"
      data-slot="settings-workspace-target-band"
    >
      <div
        class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-muted px-3 py-2"
        data-slot="settings-workspace-target"
      >
        <WorkspaceIdentityMark
          accent={props.workspace.accent}
          logo={props.workspace.logo}
          name={props.workspace.name}
          size="sm"
        />
        <span class="min-w-0 flex-1 basis-40 truncate" title={props.workspace.name}>
          <Text as="span" variant="label">
            Settings for {props.workspace.name}
          </Text>
        </span>
        <Button
          class="ms-auto"
          type="button"
          variant="outline"
          size="sm"
          onClick={() => props.onChange()}
        >
          Change workspace
        </Button>
      </div>
    </div>
  )
}

function sameWorkspaceLogo(
  previous: WorkspaceSummary['logo'],
  next: WorkspaceSummary['logo']
): boolean {
  if (previous === next) return true
  if (previous.kind !== next.kind) return false
  const previousValue = 'value' in previous ? previous.value : undefined
  const nextValue = 'value' in next ? next.value : undefined
  return previousValue === nextValue
}

/** Whether a refreshed workspace row would show or hand on anything different. */
function sameWorkspaceSummary(previous: WorkspaceSummary, next: WorkspaceSummary): boolean {
  return (
    previous === next ||
    (previous.id === next.id &&
      previous.name === next.name &&
      previous.accent === next.accent &&
      sameWorkspaceLogo(previous.logo, next.logo) &&
      previous.scene === next.scene &&
      previous.sortOrder === next.sortOrder &&
      previous.updatedAt === next.updatedAt &&
      previous.version === next.version &&
      previous.canDelete === next.canDelete &&
      previous.canArchive === next.canArchive &&
      previous.canEdit === next.canEdit &&
      previous.isPersonal === next.isPersonal &&
      previous.deletionPending === next.deletionPending &&
      previous.tasksReadOnly === next.tasksReadOnly)
  )
}

function workspaceRowDescription(isCurrent: boolean, isPersonal: boolean | undefined): string {
  if (isCurrent) return isPersonal ? 'Current workspace · Home' : 'Current workspace'
  return isPersonal ? 'Home' : ''
}

/**
 * The directory of the member's workspaces: which one the app is showing, a
 * way to switch or add one, and a shortcut into a workspace's own settings.
 * Switching only changes what the window looks at; nothing is moved or restarted.
 */
function WorkspaceDirectory(props: {
  current: WorkspaceSummary
  workspaces: readonly WorkspaceSummary[]
  onCreate?: () => void
  onCustomize: (workspace: WorkspaceSummary) => void
  onSwitch?: (workspace: WorkspaceSummary) => void | Promise<unknown>
}) {
  // Keyed by workspace id: a workspaces refresh returns fresh objects, so <For>
  // over them would replace every row and drop focus. Rows keep their DOM and
  // only bindings of a workspace whose fields changed update.
  const workspaceRows = keyedRows(
    () => props.workspaces,
    (workspace) => workspace.id,
    sameWorkspaceSummary
  )
  return (
    <Section
      title="Workspaces"
      action={
        <Show when={props.onCreate}>
          <Button type="button" size="sm" onClick={() => props.onCreate?.()}>
            New workspace
          </Button>
        </Show>
      }
    >
      <ul class="divide-y divide-border" aria-label="Workspaces">
        <For each={workspaceRows()}>
          {(entry) => (
            <li data-workspace-id={entry.key}>
              <SettingsRow
                label={entry.item().name}
                description={workspaceRowDescription(
                  entry.key === props.current.id,
                  entry.item().isPersonal
                )}
              >
                <div class="flex items-center gap-2">
                  <WorkspaceIdentityMark
                    accent={entry.item().accent}
                    logo={entry.item().logo}
                    name={entry.item().name}
                    size="sm"
                  />
                  <Show when={entry.key !== props.current.id && props.onSwitch}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Open ${entry.item().name}`}
                      onClick={() => void props.onSwitch?.(entry.item())}
                    >
                      Open
                    </Button>
                  </Show>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Customize ${entry.item().name}`}
                    onClick={() => props.onCustomize(entry.item())}
                  >
                    Customize
                  </Button>
                </div>
              </SettingsRow>
            </li>
          )}
        </For>
      </ul>
    </Section>
  )
}

/** What a Settings panel needs from the host that mounts the shared settings dialog. */
export type WorkspaceSettingsPanelProps = {
  /** The app-owned section to render. */
  section: SettingsSection
  accountAuthenticated: boolean
  accountLabel: string
  /** Why the last sign-in did not finish, while signed out; the row says it in place of its hint. */
  accountIssue?: string
  agents: readonly AgentSummary[]
  busy: boolean
  /** Closes the Settings dialog. */
  onClose: () => void
  /** Selects another Settings section. */
  onSelectSection: (section: SettingsSection) => void
  onOpenAgents: () => void
  onSignIn: () => void
  onSignOut: () => void
  /** The desktop bridge permission service; omitted (web-only) renders the
   * pane's honest typed-unavailable states. */
  permissionsService?: MacPermissionsPageService
  services?: WorkspacePlatformServices
  /** Project names by id for Archived sessions; local projects fall back to their folder. */
  projectNames?: ReadonlyMap<string, string>
  /** The name the Dev sidebar gives a session that was never renamed. */
  sessionTitle?: (runtimeSessionId: string) => string
  /** The workspace the workspace-scoped sections configure: the one the app is showing. */
  workspace: WorkspaceSummary
  /** Every workspace the member belongs to, in their own order. */
  workspaces?: readonly WorkspaceSummary[]
  /** Make a workspace the one the app shows; settings then target it. */
  onSwitchWorkspace?: (workspace: WorkspaceSummary) => void | Promise<unknown>
  /** Open the host's create-workspace dialog. */
  onCreateWorkspace?: () => void
  /** The Adea API client for the Control Plane-backed workspace sections. */
  client?: AgentHqApiClient
  onUpdateWorkspace?: (
    update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>,
    workspaceId: string
  ) => Promise<void>
  /** Takes the user into a workspace they just restored; true once it is open. */
  onOpenWorkspace?: (workspaceId: string) => Promise<boolean>
  /** False for the workspace that lives only on this device; see `WorkspaceSettingsSectionBody`. */
  hosted?: boolean
}

function changedWorkspacePreferences(
  previous: WorkspacePreferences,
  next: WorkspacePreferences
): Partial<WorkspacePreferences> {
  const patch: Partial<WorkspacePreferences> = {}
  for (const key of Object.keys(next) as (keyof WorkspacePreferences)[]) {
    if (!Object.is(previous[key], next[key])) Object.assign(patch, { [key]: next[key] })
  }
  return patch
}

type PreferencePatchOperation = {
  id: number
  patch: Partial<WorkspacePreferences>
  state: 'active' | 'unresolved'
}

function mergePreferencePatches(
  operations: readonly PreferencePatchOperation[]
): Partial<WorkspacePreferences> {
  const merged: Partial<WorkspacePreferences> = {}
  for (const operation of operations) Object.assign(merged, operation.patch)
  return merged
}

function retainDisplayedPreferenceFields(
  patch: Partial<WorkspacePreferences>,
  current: WorkspacePreferences
): Partial<WorkspacePreferences> {
  const retained: Partial<WorkspacePreferences> = {}
  for (const key of Object.keys(patch) as (keyof WorkspacePreferences)[]) {
    if (Object.is(patch[key], current[key])) Object.assign(retained, { [key]: patch[key] })
  }
  return retained
}

/**
 * One Adea-owned Settings panel. The shared framework dialog mounts the selected
 * section only, so each panel loads the preferences and device state it shows
 * when it opens and forgets them when another section is chosen.
 */
export function WorkspaceSettingsPanel(props: WorkspaceSettingsPanelProps) {
  const [savedPreferences, setPreferences] = createSignal<WorkspacePreferences | undefined>()
  const preferences = () => savedPreferences() ?? defaultWorkspacePreferences
  // Until the saved choices are read, a control would show the default as if it were the choice,
  // and a click would save the opposite of that default.
  const settingsRead = () => savedPreferences() !== undefined || !props.services?.settings
  const [saveState, setSaveState] = createSignal<'idle' | 'saving' | 'saved' | 'error' | 'unknown'>(
    'idle'
  )
  const [checkingSavedSettings, setCheckingSavedSettings] = createSignal(false)
  const [savedSettingsCheckFailed, setSavedSettingsCheckFailed] = createSignal(false)
  const [privateHealth, setPrivateHealth] = createSignal<'available' | 'checking' | 'unavailable'>(
    props.services?.privateContent ? 'checking' : 'unavailable'
  )
  const [capabilities, setCapabilities] = createSignal<CapabilitySnapshot | undefined>()
  const [capabilitiesBusy, setCapabilitiesBusy] = createSignal(false)
  let disposed = false
  onCleanup(() => {
    disposed = true
    // Its Try again reads for this panel only.
    dismissNotice('settings-load')
  })
  let marker: HTMLDivElement | undefined
  onSettled(() => {
    const page = marker?.closest<HTMLElement>('[role="tabpanel"]')
    return page ? keepSettingsFocus(page) : undefined
  })
  /** Opens another section from this one; the pressed button goes, so focus takes the section's entry. */
  const selectSection = (section: SettingsSection) => {
    props.onSelectSection(section)
    focusSettingsSection(section)
  }

  const topAgentRows = keyedRows(
    () => props.agents.slice(0, 5),
    (agent) => agent.id
  )

  const refreshCapabilities = async (force: boolean) => {
    if (!props.services?.capabilities) return
    setCapabilitiesBusy(true)
    try {
      setCapabilities(await props.services.capabilities.snapshot({ force }))
    } catch {
      // The last report stays; it carries its age.
      if (!disposed)
        notifyError('Could not check capabilities. Try again.', { key: 'capabilities' })
    } finally {
      setCapabilitiesBusy(false)
    }
  }

  const loadSettings = () =>
    void props.services?.settings
      ?.load()
      .then((loaded) => {
        if (!disposed) setPreferences(loaded)
      })
      .catch(() => {
        if (disposed) return
        notifyError('Couldn’t load settings', {
          key: 'settings-load',
          action: () => (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                dismissNotice('settings-load')
                loadSettings()
              }}
            >
              Try again
            </Button>
          ),
        })
      })

  onSettled(() => {
    loadSettings()
    if (props.section === 'machine-permissions') void refreshCapabilities(false)
    const privateContent = props.services?.privateContent
    const health = privateContent?.health?.bind(privateContent)
    const workspaceId = props.workspace.id
    if (props.section === 'privacy-data' && health) {
      setPrivateHealth('checking')
      void Promise.resolve()
        .then(() => health(workspaceId))
        .then(({ available }) => {
          if (!disposed) setPrivateHealth(available ? 'available' : 'unavailable')
        })
        .catch(() => {
          if (!disposed) setPrivateHealth('unavailable')
        })
    }
  })

  let saveOutcome: PreferenceSaveState | undefined
  let preferencePatchSequence = 0
  let preferencePatchOperations: PreferencePatchOperation[] = []
  const preferenceSaver = createPreferenceSaver<WorkspacePreferences>({
    read: preferences,
    write: setPreferences,
    persist: (next, previous) => {
      setSavedSettingsCheckFailed(false)
      const settings = props.services?.settings
      if (!settings) return undefined
      const patch = changedWorkspacePreferences(previous, next)
      if (!settings.update) return settings.save(next)

      // A failed choice is retried while it is still shown. A revert can happen
      // only after the request settles, so discard reverted fields at the next
      // save, after the saver has updated the display.
      preferencePatchOperations = preferencePatchOperations.flatMap((entry) => {
        if (entry.state === 'active') return [entry]
        const retained = retainDisplayedPreferenceFields(entry.patch, previous)
        return Object.keys(retained).length ? [{ ...entry, patch: retained }] : []
      })
      const operation: PreferencePatchOperation = {
        id: ++preferencePatchSequence,
        patch,
        state: 'active',
      }
      preferencePatchOperations = [...preferencePatchOperations, operation]
      const includedThrough = operation.id
      const mergedPatch = mergePreferencePatches(preferencePatchOperations)
      const handleFailure = (error: unknown): never => {
        const ownOperation = preferencePatchOperations.find(({ id }) => id === operation.id)
        if (ownOperation) {
          if (error instanceof PreferenceSaveOutcomeUnknown) {
            ownOperation.state = 'unresolved'
          } else {
            ownOperation.patch = retainDisplayedPreferenceFields(ownOperation.patch, preferences())
            if (Object.keys(ownOperation.patch).length === 0) {
              preferencePatchOperations = preferencePatchOperations.filter(
                ({ id }) => id !== operation.id
              )
            } else {
              ownOperation.state = 'unresolved'
            }
          }
        }
        throw error
      }
      return Promise.resolve()
        .then(() => settings.update!(mergedPatch))
        .then((stored) => {
          preferencePatchOperations = preferencePatchOperations.filter(
            ({ id }) => id > includedThrough
          )
          return stored
        }, handleFailure)
    },
    state: (next) => {
      saveOutcome = next
      setSaveState(next)
    },
  })
  const checkSavedSettings = async () => {
    const settings = props.services?.settings
    if (!settings || checkingSavedSettings()) return
    setSavedSettingsCheckFailed(false)
    setCheckingSavedSettings(true)
    try {
      const capturedUnresolved = new Set(
        preferencePatchOperations.filter(({ state }) => state === 'unresolved').map(({ id }) => id)
      )
      const result = await preferenceSaver.reconcile(() => settings.load())
      if (result === 'applied') {
        preferencePatchOperations = preferencePatchOperations.filter(
          ({ id }) => !capturedUnresolved.has(id)
        )
      }
      if (!disposed) setSavedSettingsCheckFailed(result === 'failed')
    } finally {
      if (!disposed) setCheckingSavedSettings(false)
    }
  }
  const save = async (next: WorkspacePreferences) => {
    const saved = await preferenceSaver.save(next)
    // The choice stays on screen for the next save to retry, so the failure has to be said; also
    // once Settings is closed, where an unknown outcome has no other place to show.
    if (!saved && (saveOutcome === 'error' || (disposed && saveOutcome === 'unknown')))
      notifyError('Couldn’t save settings. Try again.', { key: 'settings-save' })
    return saved
  }
  /** True once the chosen workspace is the one the app shows; says so when it could not open. */
  const openWorkspace = async (workspace: WorkspaceSummary) => {
    if (workspace.id === props.workspace.id) return true
    const opened = await Promise.resolve(props.onSwitchWorkspace?.(workspace)).then(
      (result) => result !== false,
      () => false
    )
    if (!opened) notifyError(`${workspace.name} could not be opened.`, { key: 'workspace-open' })
    return opened
  }
  /** This computer's execution preferences, through the same saver as every other row. */
  const localExecution: LocalExecutionPreferences = {
    read: async () => {
      const settings = props.services?.settings
      const current = settings ? await settings.load() : preferences()
      return { executionMode: current.executionMode, worktrees: current.worktrees }
    },
    write: (patch) => save({ ...preferences(), ...patch }),
  }
  const capabilitiesSection = () => (
    <Show when={capabilities()}>
      {(snapshot) => (
        <Section title="Capabilities" bodyLayout="content">
          <CapabilityList
            busy={capabilitiesBusy()}
            onRefresh={() => void refreshCapabilities(true)}
            snapshot={snapshot()}
          />
        </Section>
      )}
    </Show>
  )
  // A pick that did not persist is not kept on screen.
  const saveAppIcon = (variant: AppIconVariant) =>
    preferenceSaver.saveOrRevert((current) => ({ ...current, appIcon: variant }))
  const toggle = (
    key: 'notifyFinished' | 'notifyApprovals' | 'notifyInput' | 'notifyErrors' | 'notificationSound'
  ) => void save({ ...preferences(), [key]: !preferences()[key] })

  return (
    <>
      <Show when={props.section === 'account'}>
        <Section title="Account">
          <SettingsRow
            label={
              props.accountAuthenticated ? accountEmail() || props.accountLabel : 'Guest workspace'
            }
            description={
              props.accountAuthenticated
                ? 'Saved to your account.'
                : (props.accountIssue ?? 'Sign in to keep this workspace across devices.')
            }
          >
            <Button
              type="button"
              disabled={props.busy}
              onClick={props.accountAuthenticated ? props.onSignOut : props.onSignIn}
            >
              {props.accountAuthenticated ? 'Sign out' : 'Sign in'}
            </Button>
          </SettingsRow>
          <ProfileSettings />
        </Section>
        <Section title="App">
          <SettingsRow
            label={props.services?.app?.name ?? 'ADEA'}
            description={`${props.services?.app?.platform === 'desktop' ? 'Desktop' : 'Web'}${props.services?.app?.version ? ` · v${props.services.app.version}` : ''}`}
          />
          <Show when={props.services?.defaultEditor}>
            {(defaultEditor) => <DefaultEditorSetting service={defaultEditor()} />}
          </Show>
          <Show when={props.services?.defaultTerminal}>
            {(defaultTerminal) => <DefaultTerminalSetting service={defaultTerminal()} />}
          </Show>
          <Show when={props.services?.loginItem}>
            {(loginItem) => <LoginItemSetting service={loginItem()} />}
          </Show>
          <Show when={props.services?.windowCapture}>
            {(windowCapture) => <WindowCaptureSetting service={windowCapture()} />}
          </Show>
          <Show when={settingsRead() && props.services?.settings && props.services.appIcon}>
            {(appIcon) => (
              <AppIconSetting
                value={preferences().appIcon}
                save={saveAppIcon}
                apply={appIcon().apply}
              />
            )}
          </Show>
        </Section>
        <Show when={props.services?.defaultEditor}>
          {(defaultEditor) => <FileOpenersSetting service={defaultEditor()} />}
        </Show>
      </Show>
      <Show when={props.section === 'agents'}>
        <Section title="Sessions">
          <ThreadNamingSetting />
          <LaunchSelectionSetting />
          <ChatTimesSetting />
          <OutputDetailSetting />
          <SessionSleepSetting />
          <SettingsRow
            label="Harnesses and accounts"
            help="Installed harnesses and their accounts."
          >
            <Button type="button" variant="outline" onClick={() => selectSection('machine-agents')}>
              Open Harnesses
            </Button>
          </SettingsRow>
        </Section>
        <Section
          title="Your agents"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                props.onClose()
                props.onOpenAgents()
              }}
            >
              Customize Agents
            </Button>
          }
        >
          <Show
            when={props.agents.length}
            fallback={<EmptyDescription>No agents yet.</EmptyDescription>}
          >
            <For each={topAgentRows()}>
              {(entry) => (
                <SettingsRow
                  label={entry.item().name}
                  description={agentLifecycleLabel(entry.item().lifecycleState)}
                  help={`${entry.item().profile.id} · v${entry.item().profile.version}`}
                />
              )}
            </For>
          </Show>
        </Section>
      </Show>
      <Show when={props.section === 'source-control'}>
        <Loading fallback={<LoadingBar label="Loading source control" />}>
          <SourceControlPanel
            runtime={props.services?.devRuntime}
            executionMode={preferences().executionMode}
            worktrees={preferences().worktrees}
            worktreeCopyEnv={settingsRead() ? preferences().worktreeCopyEnv : undefined}
            onWorktreeCopyEnvChange={(worktreeCopyEnv) =>
              save({ ...preferences(), worktreeCopyEnv })
            }
            onOpenExecution={() => openLocalExecution(selectSection)}
          />
        </Loading>
      </Show>
      <Show when={props.section === 'input-notifications'}>
        <Section title="Composer">
          <ComposerSendKeySetting />
        </Section>
        <Section title="Panes">
          <PaneFocusSetting />
        </Section>
        <FilesEditorSettings />
        <Section
          title="Notifications"
          help="ADEA Desktop sends these when it is in the background or the session isn't the one you're looking at. They carry no message text. Saved on this computer."
        >
          <Show when={props.services?.notifications}>
            {(notifications) => <NotificationPermissionSetting service={notifications()} />}
          </Show>
          <For
            each={
              [
                { key: 'notifyApprovals', label: 'Approval needed' },
                { key: 'notifyInput', label: 'Input needed' },
                { key: 'notifyFinished', label: 'Turn finished' },
                { key: 'notifyErrors', label: 'Errors' },
                { key: 'notificationSound', label: 'Play a sound' },
              ] as const
            }
          >
            {(notification) => (
              <SettingsRow label={notification.label}>
                <Show when={settingsRead()}>
                  <Switch
                    checked={preferences()[notification.key]}
                    onChange={() => toggle(notification.key)}
                    aria-label={notification.label}
                    children={false}
                  />
                </Show>
              </SettingsRow>
            )}
          </For>
          <Show when={settingsRead()}>
            <CompletionSoundSetting
              value={preferences().completionSound}
              onChange={(completionSound) => void save({ ...preferences(), completionSound })}
              {...(props.services?.completionSound
                ? { service: props.services.completionSound }
                : {})}
            />
          </Show>
        </Section>
        <Show when={props.services?.app?.platform !== 'desktop'}>
          <p class="text-sm text-muted-foreground">Applies to ADEA Desktop.</p>
        </Show>
        <Section title="Sound">
          <SettingsRow
            label="Workspace soundtrack"
            help="Optional local audio. It lives here, not under appearance."
          >
            <MusicToggle />
          </SettingsRow>
        </Section>
      </Show>
      <Show when={props.section === 'prompts'}>
        <PromptTemplatesSettings />
      </Show>
      <Show when={props.section === 'keyboard'}>
        <KeyboardShortcutsSettings />
      </Show>
      <Show when={props.section === 'top-bar'}>
        <TopBarSettings />
      </Show>
      <Show when={props.section === 'privacy-data'}>
        <Section title="On this computer" help="Private messages never leave your machines.">
          <SettingsRow
            label="Local/private content"
            description={
              privateHealth() === 'checking'
                ? undefined
                : privateHealth() === 'available'
                  ? 'Available on this authorized computer.'
                  : 'Unavailable in this app or on this computer.'
            }
          >
            <Show when={privateHealth() === 'checking'}>
              <Spinner size="inline" label="Checking this computer" />
            </Show>
          </SettingsRow>
        </Section>
      </Show>
      <Show when={props.section === 'device-sync'}>
        <DeviceSyncSettings
          service={props.services?.deviceSync}
          account={props.services?.account}
        />
        <Loading fallback={<LoadingSkeleton label="Loading folder sync" count={2} />}>
          <FolderSyncPanel runtime={props.services?.devRuntime} />
        </Loading>
      </Show>
      <Show when={props.section === 'archived-sessions'}>
        <Loading fallback={<LoadingBar label="Loading archived sessions" />}>
          <ArchivedSessionsSettings
            runtime={props.services?.devRuntime}
            projectNames={props.projectNames}
            sessionTitle={props.sessionTitle}
          />
        </Loading>
      </Show>
      <Show
        when={
          props.section === 'machines' &&
          props.services?.app?.platform === 'desktop' &&
          props.services.settings
        }
      >
        <Section title="This computer">
          <SettingsRow
            label="Client-only mode"
            description="After you restart ADEA, use directly paired machines with local Dev execution off. Turn this off and restart to restore local execution."
          >
            <Show when={settingsRead()}>
              <Switch
                checked={preferences().desktopClientOnly === true}
                onChange={(desktopClientOnly) => void save({ ...preferences(), desktopClientOnly })}
                aria-label="Client-only mode"
                children={false}
              />
            </Show>
          </SettingsRow>
        </Section>
        <Show when={props.services?.roamHost}>
          {(host) => (
            <Loading fallback={<LoadingBar label="Loading Pi Roam" />}>
              <RoamHostSection host={host()} />
            </Loading>
          )}
        </Show>
      </Show>
      <Show when={isMachineScopedSection(props.section) && props.section} keyed>
        {(section) => (
          <Loading fallback={<LoadingBar label="Loading machines" />}>
            <MachineSettings
              section={section}
              runtime={props.services?.devRuntime}
              thisInstall={thisInstall(props.services)}
              local={localExecution}
              localExecutionMode={preferences().executionMode}
              projectNames={props.projectNames}
              client={props.client}
              roam={props.services?.roam as unknown as RoamConnection<RoamMachineOps> | undefined}
              workspaceIds={(props.workspaces ?? [props.workspace]).map(({ id }) => id)}
              localExecutionRows={() => (
                <>
                  <HostShellSetting runtime={props.services?.devRuntime} />
                  <Show when={settingsRead()}>
                    <SandboxSettings
                      source={preferences().sandboxSource}
                      harnesses={preferences().sandboxHarnesses}
                      onSourceChange={(sandboxSource) => save({ ...preferences(), sandboxSource })}
                      onHarnessesChange={(sandboxHarnesses) =>
                        save({ ...preferences(), sandboxHarnesses })
                      }
                    />
                  </Show>
                  <Show when={settingsRead() && props.services?.devRuntime}>
                    <WorktreeFolderPanel
                      runtime={props.services?.devRuntime}
                      location={preferences().worktreeLocation}
                      worktreeFolder={preferences().worktreeFolder}
                      onWorktreeLocationChange={(worktreeLocation, worktreeFolder) =>
                        save({ ...preferences(), worktreeLocation, worktreeFolder })
                      }
                      {...(props.services?.pickFolder
                        ? { pickFolder: props.services.pickFolder }
                        : {})}
                    />
                  </Show>
                </>
              )}
              localPermissions={() => (
                <>
                  <PermissionsPane service={props.permissionsService} />
                  {capabilitiesSection()}
                </>
              )}
              {...(props.services?.connections
                ? { localHarnesses: () => <MachineHarnessesBody services={props.services} /> }
                : {})}
              localProviders={() => (
                <MachineProvidersBody
                  services={props.services}
                  workspace={props.workspace}
                  resumeAfterLimitReset={preferences().resumeAfterLimitReset}
                  onResumeAfterLimitResetChange={
                    settingsRead()
                      ? (resumeAfterLimitReset) =>
                          void save({ ...preferences(), resumeAfterLimitReset })
                      : undefined
                  }
                />
              )}
              localOcty={() => (
                <MachineOctyBody
                  client={props.client}
                  services={props.services}
                  workspace={props.workspace}
                  lead={props.agents.find((agent) => agent.isWorkspaceLead)}
                  onAddMachine={() => selectSection('machines')}
                />
              )}
              localConnections={() => (
                <MachineConnectionsBody
                  client={props.client}
                  services={props.services}
                  workspace={props.workspace}
                />
              )}
              pairedMachines={(parts) => (
                <PairedMachinesBody
                  accountInventory={
                    props.services?.app?.platform !== 'desktop' ||
                    (props.accountAuthenticated && props.hosted !== false)
                  }
                  {...(props.accountAuthenticated || parts.clientOnly()
                    ? {}
                    : { signIn: { busy: props.busy, start: () => props.onSignIn() } })}
                  client={props.client}
                  services={props.services}
                  workspace={props.workspace}
                  thisNodeId={parts.thisNodeId}
                  onSelfNode={parts.onSelfNode}
                  pageLinks={parts.pageLinks}
                  directory={
                    parts.entries
                      ? {
                          entries: parts.entries,
                          reconnect: parts.onReconnectRoute,
                          remove: parts.onRemoveRoute,
                        }
                      : undefined
                  }
                  onLinkedEntries={parts.onLinkedEntries}
                  // One Your machines table: the inventory's This computer, the directory's SSH and
                  // direct machines, then the account's other machines; Who can control after it.
                  frame={(nodes) => (
                    <>
                      <parts.Section
                        action={
                          <>
                            {nodes.action}
                            {parts.action}
                          </>
                        }
                      >
                        {nodes.self}
                        {parts.rows}
                        {nodes.others}
                      </parts.Section>
                      {parts.after}
                    </>
                  )}
                />
              )}
              onSelectSection={selectSection}
            />
          </Loading>
        )}
      </Show>
      <Show when={props.section === 'workspaces'}>
        <WorkspaceDirectory
          current={props.workspace}
          workspaces={props.workspaces ?? [props.workspace]}
          onCreate={props.onCreateWorkspace}
          onCustomize={(workspace) => {
            void openWorkspace(workspace).then((opened) => {
              if (opened) selectSection('workspace-general')
            })
          }}
          onSwitch={props.onSwitchWorkspace ? openWorkspace : undefined}
        />
      </Show>
      <Show when={isWorkspaceScopedSection(props.section) && props.section}>
        {(scoped) => (
          <>
            <WorkspaceTarget
              workspace={props.workspace}
              onChange={() => selectSection('workspaces')}
            />
            <WorkspaceSettingsSectionBody
              client={props.client}
              open
              section={workspaceScopedSettingsSections[scoped()]}
              hosted={props.hosted !== false}
              onOpenMachines={() => selectSection('machines')}
              onOpenMachineSection={(section) => {
                // Overrides send the person to the machine they are on: This computer.
                void import('@adea-ai/dev-view/machine-settings-target').then(
                  ({ selectMachineSettingsTarget }) => {
                    selectMachineSettingsTarget(LOCAL_FOLDER_HOST_ID)
                    selectSection(section)
                  }
                )
              }}
              onOpenWorkspace={props.onOpenWorkspace}
              onUpdateWorkspace={props.onUpdateWorkspace}
              services={props.services}
              workspace={props.workspace}
            />
          </>
        )}
      </Show>
      <Show when={saveState() === 'unknown' && props.services?.settings}>
        <div class="flex items-center gap-3" data-slot="settings-save-outcome-check">
          <p class="text-sm text-muted-foreground">
            {savedSettingsCheckFailed()
              ? 'Couldn’t check saved settings. Reload.'
              : 'The save may or may not have reached this computer.'}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checkingSavedSettings()}
            onClick={() => void checkSavedSettings()}
          >
            <Show when={checkingSavedSettings()}>
              <Spinner size="inline" label={false} />
            </Show>
            Check saved settings
          </Button>
        </div>
      </Show>
      <div ref={(element) => (marker = element)} class="visually-hidden" aria-live="polite">
        {saveState() === 'saving'
          ? 'Saving settings'
          : saveState() === 'saved'
            ? 'Settings saved'
            : saveState() === 'error'
              ? 'Settings could not be saved'
              : saveState() === 'unknown'
                ? savedSettingsCheckFailed()
                  ? 'The settings save outcome is unknown. Couldn’t check saved settings. Reload.'
                  : 'The settings save outcome is unknown. Check saved settings before retrying.'
                : ''}
      </div>
    </>
  )
}
