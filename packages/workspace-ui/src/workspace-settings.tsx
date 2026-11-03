import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import { MusicToggle } from '@adea-ai/audio'
import { AppIconSetting } from './app-icon-picker'
import { createPreferenceSaver } from './preference-saver'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import { Bell, EyeOff } from 'lucide-solid'
import { createSignal, For, lazy, onCleanup, onMount, Show, Suspense } from 'solid-js'

import { CapabilityList } from './capability-card'
import { DeviceSyncSettings } from './device-sync-settings'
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

// Lazy: the permissions pane (and its dev-view chunk) loads only when the
// section opens, never with the workspace chrome.
const PermissionsPane = lazy(() =>
  import('@adea-ai/dev-view/permissions').then((module) => ({ default: module.PermissionsPane }))
)

// The framework's appearance editor over Adea's V2 appearance document.
const AppearancePanel = lazy(() =>
  import('@adea-ai/app-framework/appearance-surface').then((module) => ({
    default: module.AppearancePanel,
  }))
)

/** Opaque 1rem on each side (the panel's padding); shadows add no scrollable overflow. */
const BAND_SIDE_BLEED = '-1rem 0 0 var(--background), 1rem 0 0 var(--background)'

/** Names the workspace a workspace-scoped section is configuring, with a way to pick another. */
function WorkspaceTarget(props: { workspace: WorkspaceSummary; onChange: () => void }) {
  return (
    // Pinned to the top of the scrolling settings panel so the workspace being
    // edited stays in view. The band is opaque and bleeds through the panel's
    // padding (1rem), so scrolled rows never show around or above the box. Upward it
    // bleeds with a negative margin; sideways it bleeds with shadows, because a
    // negative side margin pushes the band past the tab panel that holds it and makes
    // the panel overflow horizontally.
    <div
      class="sticky -top-4 z-10 -mt-4 bg-background pb-3 pt-4"
      style={{ 'box-shadow': BAND_SIDE_BLEED }}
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
    <>
      <ul class="flex flex-col gap-2" aria-label="Workspaces">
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
      <Show when={props.onCreate}>
        <Button type="button" onClick={() => props.onCreate?.()}>
          New workspace
        </Button>
      </Show>
    </>
  )
}

/** What a Settings panel needs from the host that mounts the shared settings dialog. */
export type WorkspaceSettingsPanelProps = {
  /** The app-owned section to render, or the content of the framework's Appearance section. */
  section: SettingsSection | 'appearance'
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
  const [saveState, setSaveState] = createSignal<'idle' | 'saving' | 'saved' | 'error'>('idle')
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

  const preferenceSaver = createPreferenceSaver<WorkspacePreferences>({
    read: preferences,
    write: setPreferences,
    persist: (next) => props.services?.settings?.save(next),
    state: setSaveState,
  })
  const save = preferenceSaver.save
  // A pick that did not persist is not kept on screen.
  const saveAppIcon = (variant: AppIconVariant) =>
    preferenceSaver.saveOrRevert((current) => ({ ...current, appIcon: variant }))
  const toggle = (key: 'notifyMentions' | 'notifyTasks' | 'privateNotificationPreviews') =>
    void save({ ...preferences(), [key]: !preferences()[key] })

  return (
    <>
      <Show when={props.section === 'account'}>
        <SettingsRow
          label={props.accountAuthenticated ? props.accountLabel : 'Guest workspace'}
          description={
            props.accountAuthenticated
              ? 'This workspace is saved to your account.'
              : 'Sign in when you want to keep this workspace across devices.'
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
        <SettingsRow
          label={props.services?.app?.name ?? 'Adea'}
          description={`${props.services?.app?.platform === 'desktop' ? 'Desktop application' : 'Web application'}${props.services?.app?.version ? ` · v${props.services.app.version}` : ''}`}
        />
        <SettingsRow
          label="Virtual preview"
          description="The 3D preview is display-only; it does not change workspace state."
        >
          <a href="/?view=virtual">Open preview</a>
        </SettingsRow>
      </Show>
      <Show when={props.section === 'appearance'}>
        <Suspense fallback={<p role="status">Loading appearance…</p>}>
          <AppearancePanel />
        </Suspense>
        <Show when={props.services?.settings && props.services.appIcon}>
          {(appIcon) => (
            <AppIconSetting
              value={preferences().appIcon}
              save={saveAppIcon}
              apply={appIcon().apply}
            />
          )}
        </Show>
      </Show>
      <Show when={props.section === 'agents'}>
        <SettingsRow
          label="Session UI"
          description="How Dev view opens an agent session on this device: the harness in its terminal, or the same session as a chat. Any session can flip from its pane."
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
        <For each={topAgentRows()}>
          {(entry) => (
            <SettingsRow
              label={entry.item().name}
              description={`${entry.item().profile.id} · v${entry.item().profile.version} · ${entry.item().lifecycleState.replace('_', ' ')}`}
            />
          )}
        </For>
        <Button
          type="button"
          onClick={() => {
            props.onClose()
            props.onOpenAgents()
          }}
        >
          Customize Agents
        </Button>
      </Show>
      <Show when={props.section === 'input-notifications'}>
        <SettingsRow
          label="Composer dictation"
          description={
            props.services?.transcription
              ? `Uses ${props.services.transcription.label}; text stays editable and is never auto-sent.`
              : 'Install Adea Desktop to use system dictation.'
          }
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
          <Alert variant="destructive" class="mt-4">
            <AlertDescription>{permissionError()}</AlertDescription>
          </Alert>
        </Show>
        <SettingsRow
          label="Dictation language"
          description="Leave blank to follow the operating-system language."
        >
          <Input
            aria-label="Dictation language"
            value={preferences().dictationLocale}
            placeholder="System default"
            maxLength={35}
            onInput={(event) =>
              setPreferences({
                ...preferences(),
                dictationLocale: event.currentTarget.value,
              })
            }
            onBlur={() => void save(preferences())}
          />
        </SettingsRow>
        <SettingsRow
          label="Workspace soundtrack"
          description="Optional local audio. It sits with input and notifications, not appearance."
        >
          <MusicToggle />
        </SettingsRow>
        <For
          each={
            [
              { key: 'notifyMentions', label: 'Mention notifications' },
              { key: 'notifyTasks', label: 'Task notifications' },
            ] as const
          }
        >
          {(notification) => (
            <SettingsRow
              label={notification.label}
              description="Save the preference now; live event delivery arrives with M3."
            >
              <Switch
                checked={preferences()[notification.key]}
                onChange={() => toggle(notification.key)}
                aria-label={notification.label}
                children={false}
              />
            </SettingsRow>
          )}
        </For>
        <Alert role="note" class="mt-4" icon={<Bell aria-hidden="true" />}>
          <AlertDescription>
            Notification clicks will use canonical Project, Channel, Message, and Task identities
            when live events are wired in M3.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.section === 'privacy-data'}>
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
          description="Off by default. Enabling is explicit authorization to show private plaintext in desktop notification previews once M3 delivery exists."
        >
          <Switch
            checked={preferences().privateNotificationPreviews}
            onChange={() => toggle('privateNotificationPreviews')}
            aria-label="Private notification previews"
            children={false}
          />
        </SettingsRow>
        <Alert role="note" class="mt-4" icon={<EyeOff aria-hidden="true" />}>
          <AlertDescription>
            Private bodies are never sent to cloud search, logs, telemetry, or WorkspaceEvents.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.section === 'device-sync'}>
        <DeviceSyncSettings service={props.services?.deviceSync} />
      </Show>
      <Show when={props.section === 'integrations'}>
        <Show
          when={props.agents.length}
          fallback={
            <SettingsRow
              label="No AgentProfile descriptors"
              description="Create an Agent to establish an authoritative profile reference."
            />
          }
        >
          <For each={topAgentRows()}>
            {(entry) => (
              <SettingsRow
                label={`${entry.item().profile.id} v${entry.item().profile.version}`}
                description={`AgentProfile reference for ${entry.item().name}; execution availability is not implied.`}
              />
            )}
          </For>
        </Show>
        <Show when={capabilities()}>
          {(snapshot) => (
            <CapabilityList
              busy={capabilitiesBusy()}
              onRefresh={() => void refreshCapabilities(true)}
              snapshot={snapshot()}
            />
          )}
        </Show>
        <SettingsRow
          label="Plugin runtime connections"
          description="Manage enabled plugins from the global Plugins menu. Runtime credentials and execution remain unavailable until an authoritative Control Plane provider is connected."
        />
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
      <Show
        when={
          props.section !== 'appearance' && isWorkspaceScopedSection(props.section) && props.section
        }
      >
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
              onOpenWorkspace={props.onOpenWorkspace}
              onUpdateWorkspace={props.onUpdateWorkspace}
              services={props.services}
              workspace={props.workspace}
            />
          </>
        )}
      </Show>
      <div class="visually-hidden" aria-live="polite">
        {saveState() === 'saving'
          ? 'Saving settings'
          : saveState() === 'saved'
            ? 'Settings saved'
            : saveState() === 'error'
              ? 'Settings could not be saved'
              : ''}
      </div>
    </>
  )
}
