import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import { MusicToggle } from '@adea-ai/audio'
import { DefaultEditorSetting } from './default-editor-setting'
import { DefaultTerminalSetting } from './default-terminal-setting'
import { FileOpenersSetting } from './file-openers-setting'
import { ComposerSendKeySetting } from './composer-send-key-setting'
import { LoginItemSetting } from './login-item-setting'
import { AppIconSetting } from './app-icon-picker'
import { createPreferenceSaver } from './preference-saver'
import { PreferenceSaveOutcomeUnknown } from './preferences'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { SettingsRow, SettingsSection as Section } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import { Bell } from 'lucide-solid'
import { createSignal, For, lazy, onCleanup, onMount, Show } from 'solid-js'

import { CapabilityList } from './capability-card'
import { DeviceSyncSettings } from './device-sync-settings'
import { KeyboardShortcutsSettings } from './keyboard-shortcuts-settings'
import { keyedRows } from './keyed-rows'
import type { AppIconVariant } from '@adea-ai/app-ui/lib/app-icon'
import {
  defaultWorkspacePreferences,
  type CapabilitySnapshot,
  type WorkspacePlatformServices,
  type WorkspacePreferences,
} from './platform'
import type { MacPermissionsPageService } from '@adea-ai/dev-view/permissions'
import {
  isWorkspaceScopedSection,
  workspaceScopedSettingsSections,
  type SettingsSection,
} from './settings-section'
import { DictationAutoSendSetting } from './dictation-auto-send-setting'
import { ChatTimesSetting } from './chat-times-setting'
import { FilesEditorSettings } from './files-editor-settings'
import { LaunchSelectionSetting } from './launch-selection-setting'
import { ThreadNamingSetting } from './thread-naming-setting'
import { WorkspaceSettingsSectionBody } from './workspace-settings-panels'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import {
  sessionSurfacePreferences,
  setDefaultSessionSurface,
} from '@adea-ai/dev-view/session-surface'

// Lazy: Source control (and the dev-view GitButler client) loads only when its section opens.
const SourceControlPanel = lazy(() =>
  import('./source-control-settings').then((module) => ({ default: module.SourceControlPanel }))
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
        class="flex items-center gap-3 rounded-lg border border-border bg-muted px-3 py-2"
        data-slot="settings-workspace-target"
      >
        <WorkspaceIdentityMark
          accent={props.workspace.accent}
          logo={props.workspace.logo}
          name={props.workspace.name}
          size="sm"
        />
        <span class="min-w-0 flex-1 truncate">
          <Text as="span" variant="label">
            Settings for {props.workspace.name}
          </Text>
        </span>
        <Button type="button" variant="outline" size="sm" onClick={() => props.onChange()}>
          Change workspace
        </Button>
      </div>
    </div>
  )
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
        <For each={props.workspaces}>
          {(workspace) => (
            <li data-workspace-id={workspace.id}>
              <SettingsRow
                label={workspace.name}
                description={[
                  workspace.id === props.current.id ? 'Current workspace' : undefined,
                  workspace.isPersonal ? 'Home' : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <div class="flex items-center gap-2">
                  <WorkspaceIdentityMark
                    accent={workspace.accent}
                    logo={workspace.logo}
                    name={workspace.name}
                    size="sm"
                  />
                  <Show when={workspace.id !== props.current.id && props.onSwitch}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Open ${workspace.name}`}
                      onClick={() => void props.onSwitch?.(workspace)}
                    >
                      Open
                    </Button>
                  </Show>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Customize ${workspace.name}`}
                    onClick={() => props.onCustomize(workspace)}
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
    update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>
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
  const [preferences, setPreferences] = createSignal<WorkspacePreferences>(
    defaultWorkspacePreferences
  )
  const [dictationLocaleDraft, setDictationLocaleDraft] = createSignal<string>()
  const [saveState, setSaveState] = createSignal<'idle' | 'saving' | 'saved' | 'error' | 'unknown'>(
    'idle'
  )
  const [checkingSavedSettings, setCheckingSavedSettings] = createSignal(false)
  const [savedSettingsCheckFailed, setSavedSettingsCheckFailed] = createSignal(false)
  const [permissionState, setPermissionState] = createSignal<
    'denied' | 'granted' | 'idle' | 'prompt' | 'unavailable'
  >('idle')
  const [permissionBusy, setPermissionBusy] = createSignal(false)
  const [permissionError, setPermissionError] = createSignal<string | null>(null)
  const [privateHealth, setPrivateHealth] = createSignal<'available' | 'checking' | 'unavailable'>(
    props.services?.privateContent ? 'checking' : 'unavailable'
  )
  const [capabilities, setCapabilities] = createSignal<CapabilitySnapshot | undefined>()
  const [capabilitiesBusy, setCapabilitiesBusy] = createSignal(false)
  let disposed = false
  let permissionRequest = 0
  onCleanup(() => {
    disposed = true
  })

  const checkMicrophone = async () => {
    const transcription = props.services?.transcription
    if (!transcription || permissionBusy()) return
    const request = ++permissionRequest
    setPermissionBusy(true)
    setPermissionError(null)
    const current = () =>
      !disposed && permissionRequest === request && props.services?.transcription === transcription
    try {
      const state = await transcription.requestPermission()
      if (current()) setPermissionState(state)
    } catch {
      if (current()) setPermissionError('Microphone access could not be checked. Try again.')
    } finally {
      if (!disposed && permissionRequest === request) setPermissionBusy(false)
    }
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
      setCapabilities(undefined)
    } finally {
      setCapabilitiesBusy(false)
    }
  }

  onMount(() => {
    void props.services?.settings
      ?.load()
      .then((loaded) => {
        if (!disposed) setPreferences(loaded)
      })
      .catch(() => {
        if (!disposed) setSaveState('error')
      })
    if (props.section === 'integrations') void refreshCapabilities(false)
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
    state: setSaveState,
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
  const save = preferenceSaver.save
  // A pick that did not persist is not kept on screen.
  const saveAppIcon = (variant: AppIconVariant) =>
    preferenceSaver.saveOrRevert((current) => ({ ...current, appIcon: variant }))
  const toggle = (
    key:
      | 'notifyFinished'
      | 'notifyApprovals'
      | 'notifyInput'
      | 'notifyErrors'
      | 'notificationSound'
      | 'privateNotificationPreviews'
  ) => void save({ ...preferences(), [key]: !preferences()[key] })

  return (
    <>
      <Show when={props.section === 'account'}>
        <Section title="Account">
          <SettingsRow
            label={props.accountAuthenticated ? props.accountLabel : 'Guest workspace'}
            description={
              props.accountAuthenticated
                ? 'Saved to your account.'
                : 'Sign in to keep this workspace across devices.'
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
        </Section>
        <Section title="App">
          <SettingsRow
            label={props.services?.app?.name ?? 'Adea'}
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
          <Show when={props.services?.settings && props.services.appIcon}>
            {(appIcon) => (
              <AppIconSetting
                value={preferences().appIcon}
                save={saveAppIcon}
                apply={appIcon().apply}
              />
            )}
          </Show>
          <SettingsRow
            label="Virtual preview"
            help="A display-only 3D preview. It does not change workspace state."
          >
            <a href="/?view=virtual">Open preview</a>
          </SettingsRow>
        </Section>
        <Show when={props.services?.defaultEditor}>
          {(defaultEditor) => <FileOpenersSetting service={defaultEditor()} />}
        </Show>
      </Show>
      <Show when={props.section === 'agents'}>
        <Section title="Sessions">
          <SettingsRow
            label="Open sessions as"
            help="How Dev view opens an agent session on this device: the harness in its terminal, or the same session as a chat. Any session can flip from its pane."
          >
            <ToggleGroup
              aria-label="Session UI"
              value={sessionSurfacePreferences().defaultSurface}
              onChange={(value: string | null) => {
                if (value === 'terminal' || value === 'chat') setDefaultSessionSurface(value)
              }}
            >
              <ToggleGroupItem value="terminal">Terminal</ToggleGroupItem>
              <ToggleGroupItem value="chat">Chat</ToggleGroupItem>
            </ToggleGroup>
          </SettingsRow>
          <ThreadNamingSetting />
          <LaunchSelectionSetting />
          <ChatTimesSetting />
          <SettingsRow
            label="Harnesses and accounts"
            help="The harnesses installed on this machine, their order and the account each one uses."
          >
            <Button
              type="button"
              variant="outline"
              onClick={() => props.onSelectSection('workspace-connections')}
            >
              Open Connections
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
                  description={entry.item().lifecycleState.replace('_', ' ')}
                  help={`${entry.item().profile.id} · v${entry.item().profile.version}`}
                />
              )}
            </For>
          </Show>
        </Section>
      </Show>
      <Show when={props.section === 'source-control'}>
        <SourceControlPanel
          runtime={props.services?.devRuntime}
          worktrees={preferences().worktrees}
          worktreeCopyEnv={preferences().worktreeCopyEnv}
          onWorktreesChange={(worktrees) => save({ ...preferences(), worktrees })}
          onWorktreeCopyEnvChange={(worktreeCopyEnv) => save({ ...preferences(), worktreeCopyEnv })}
          worktreeFolder={preferences().worktreeFolder}
          onWorktreeFolderChange={(worktreeFolder) => save({ ...preferences(), worktreeFolder })}
          {...(props.services?.pickFolder ? { pickFolder: props.services.pickFolder } : {})}
        />
      </Show>
      <Show when={props.section === 'input-notifications'}>
        <Section title="Composer">
          <ComposerSendKeySetting />
        </Section>
        <FilesEditorSettings />
        <Section title="Dictation">
          <SettingsRow
            label="Composer dictation"
            description={
              props.services?.transcription
                ? props.services.transcription.label
                : props.services?.app?.platform === 'desktop'
                  ? 'Dictation is not available in this version of Adea.'
                  : 'Install Adea Desktop to use system dictation.'
            }
            help="Dictated text stays editable and is never sent automatically."
          >
            <Button
              type="button"
              disabled={!props.services?.transcription || permissionBusy()}
              aria-busy={permissionBusy()}
              onClick={() => void checkMicrophone()}
            >
              {permissionState() === 'idle' ? 'Check microphone' : permissionState()}
            </Button>
          </SettingsRow>
          <Show when={permissionError()}>
            <Alert variant="destructive" class="m-4">
              <AlertDescription>{permissionError()}</AlertDescription>
            </Alert>
          </Show>
          <DictationAutoSendSetting />
          <SettingsRow
            label="Dictation language"
            help="Leave blank to follow the operating-system language."
          >
            <Input
              aria-label="Dictation language"
              value={dictationLocaleDraft() ?? preferences().dictationLocale}
              placeholder="System default"
              maxLength={35}
              onInput={(event) => setDictationLocaleDraft(event.currentTarget.value)}
              onBlur={(event) => {
                const dictationLocale = event.currentTarget.value
                setDictationLocaleDraft(undefined)
                void save({ ...preferences(), dictationLocale })
              }}
            />
          </SettingsRow>
        </Section>
        <Section
          title="Notifications"
          help="The desktop app sends these when Adea is in the background or the session isn't the one you're looking at. They carry no message text. Saved on this device."
        >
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
                <Switch
                  checked={preferences()[notification.key]}
                  onChange={() => toggle(notification.key)}
                  aria-label={notification.label}
                  children={false}
                />
              </SettingsRow>
            )}
          </For>
        </Section>
        <Show when={props.services?.app?.platform !== 'desktop'}>
          <Alert role="note" icon={<Bell aria-hidden="true" />}>
            <AlertDescription>
              Notifications come from the desktop app. Your choices are saved here and apply there.
            </AlertDescription>
          </Alert>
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
      <Show when={props.section === 'keyboard'}>
        <KeyboardShortcutsSettings />
      </Show>
      <Show when={props.section === 'privacy-data'}>
        <Section
          title="On this device"
          help="Private message bodies are never sent to cloud search, logs, telemetry or workspace events."
        >
          <SettingsRow
            label="Local/private content"
            description={
              privateHealth() === 'checking'
                ? 'Checking this device…'
                : privateHealth() === 'available'
                  ? 'Available on this authorized desktop device.'
                  : 'Unavailable in this app or on this device.'
            }
          />
          <SettingsRow
            label="Private notification previews"
            help="Off by default. Turning this on is reserved for desktop previews that show the text of private messages; today notifications carry no message text."
          >
            <Switch
              checked={preferences().privateNotificationPreviews}
              onChange={() => toggle('privateNotificationPreviews')}
              aria-label="Private notification previews"
              children={false}
            />
          </SettingsRow>
        </Section>
      </Show>
      <Show when={props.section === 'device-sync'}>
        <DeviceSyncSettings service={props.services?.deviceSync} />
      </Show>
      <Show when={props.section === 'integrations'}>
        <Section
          title="Agent profiles"
          help="Listing a profile here does not mean it can run on this device."
        >
          <Show
            when={props.agents.length}
            fallback={<EmptyDescription>No agents yet.</EmptyDescription>}
          >
            <For each={topAgentRows()}>
              {(entry) => (
                <SettingsRow
                  label={entry.item().name}
                  description={entry.item().lifecycleState.replace('_', ' ')}
                />
              )}
            </For>
          </Show>
        </Section>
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
        <Section title="Plugins">
          <SettingsRow
            label="Plugin runtime connections"
            help="Turn plugins on or off from the Plugins menu. Their credentials and runs are not available here yet."
          >
            <span class="text-sm text-muted-foreground">Managed in the Plugins menu</span>
          </SettingsRow>
        </Section>
      </Show>
      <Show when={props.section === 'permissions'}>
        <PermissionsPane service={props.permissionsService} />
      </Show>
      <Show when={props.section === 'workspaces'}>
        <WorkspaceDirectory
          current={props.workspace}
          workspaces={props.workspaces ?? [props.workspace]}
          onCreate={props.onCreateWorkspace}
          onCustomize={(workspace) => {
            void Promise.resolve(
              workspace.id === props.workspace.id ? undefined : props.onSwitchWorkspace?.(workspace)
            ).then(() => props.onSelectSection('workspace-general'))
          }}
          onSwitch={props.onSwitchWorkspace}
        />
      </Show>
      <Show when={isWorkspaceScopedSection(props.section) && props.section}>
        {(scoped) => (
          <>
            <WorkspaceTarget
              workspace={props.workspace}
              onChange={() => props.onSelectSection('workspaces')}
            />
            <WorkspaceSettingsSectionBody
              client={props.client}
              open
              section={workspaceScopedSettingsSections[scoped()]}
              hosted={props.hosted !== false}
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
              ? 'Saved settings could not be checked. Reload the app before retrying.'
              : 'The save may or may not have reached this device.'}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checkingSavedSettings()}
            onClick={() => void checkSavedSettings()}
          >
            {checkingSavedSettings() ? 'Checking saved settings…' : 'Check saved settings'}
          </Button>
        </div>
      </Show>
      <div class="visually-hidden" aria-live="polite">
        {saveState() === 'saving'
          ? 'Saving settings'
          : saveState() === 'saved'
            ? 'Settings saved'
            : saveState() === 'error'
              ? 'Settings could not be saved'
              : saveState() === 'unknown'
                ? savedSettingsCheckFailed()
                  ? 'The settings save outcome is unknown. Saved settings could not be checked. Reload the app before retrying.'
                  : 'The settings save outcome is unknown. Check saved settings before retrying.'
                : ''}
      </div>
    </>
  )
}
