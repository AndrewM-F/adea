import type { RoamModelToolsOps } from '@adea-ai/types/roam/model-tools'
import type { RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import type { RoamAgentMessagesOps } from '@adea-ai/types/roam/agent-messages'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMcpOps } from '@adea-ai/types/roam/mcp'
import type { RoamPromptOps } from '@adea-ai/types/roam/prompts'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { modelConnectionsQueryKeys } from '@adea-ai/data/model-connections'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createMemo, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import type { WorkspacePlatformServices } from './platform'
import type { WorkspaceSettingsSection } from './workspace-settings-section'
import { HomeBackupSettings } from './home-backup-settings'
import { WorkspaceIdentitySettings } from './workspace-identity-settings'
import { WorkspaceArchiveSettings } from './workspace-archive-settings'
import { WorkspaceArchivedProjectsSettings } from './workspace-archived-projects-settings'
import { WorkspaceArchivedSettings } from './workspace-archived-settings'
import { WorkspaceExportSettings, WorkspaceRestoreSettings } from './workspace-portable-settings'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { type JSX } from '@solidjs/web'
import type { RuntimeNodeDirectory, RuntimeNodeRows } from './runtime-nodes-pane'
import { WorkspaceMachineLink } from './workspace-machine-link'
import { MessagingSettingsSection } from './messaging-settings'

// The panes load when their section opens, never with the dialog chrome — the
// same lazy boundaries the app Settings dialog used for them.
const MemoryPane = lazy(() => import('./memory-pane'))
// Guest links (adea#409 F5): drawn for the workspace's owners and admins only.
const GuestLinkSettings = lazy(() =>
  import('./guest-link-settings').then((module) => ({ default: module.GuestLinkSettings }))
)
const ServiceClisSection = lazy(() =>
  import('./service-clis-section').then((module) => ({ default: module.ServiceClisSection }))
)
// Separate provider sign-ins (adea#403): desktop only, so its code loads only where it draws.
const ProviderAccountsPane = lazy(() =>
  import('./provider-accounts-pane').then((module) => ({ default: module.ProviderAccountsPane }))
)
const LimitResumeSection = lazy(() =>
  import('./provider-accounts-pane').then((module) => ({ default: module.LimitResumeSection }))
)
// Automations (adea#400, adea#445): desktop only, and drawn only once the host serves them.
const AutomationsPane = lazy(() =>
  import('./automations-pane').then((module) => ({ default: module.AutomationsPane }))
)
const ConnectionsPane = lazy(() =>
  import('./connections-pane').then((module) => ({ default: module.ConnectionsPane }))
)
const UsageLimitsSection = lazy(() => import('./usage-limits-pane'))
const RoamAgentMessagesSetting = lazy(() =>
  import('./roam/agent-messages-setting').then((module) => ({
    default: module.RoamAgentMessagesSetting,
  }))
)
const RuntimeNodesPane = lazy(() =>
  import('./control-plane-hosts').then((module) => ({ default: module.RuntimeNodesPane }))
)
const OctySettings = lazy(() =>
  import('./control-plane-hosts').then((module) => ({ default: module.OctySettings }))
)
const RoamProviderSettings = lazy(() =>
  import('./roam/provider-settings').then((module) => ({ default: module.RoamProviderSettings }))
)
const RoamModelToolsSettings = lazy(() =>
  import('./roam/model-tools-settings').then((module) => ({
    default: module.RoamModelToolsSettings,
  }))
)
// Octy's access on each machine (adea#313), over this computer's runtime.
const OctyMachinesSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({
    default: module.OctyMachinesSettings,
  }))
)
const DesignToolsSettings = lazy(() =>
  import('@adea-ai/dev-view/design-app').then((module) => ({
    default: module.DesignToolsSettings,
  }))
)
const WorkspaceMachinesPane = lazy(() =>
  import('./workspace-machines-pane').then((module) => ({
    default: module.WorkspaceMachinesPane,
  }))
)

// People and groups of a workspace that runs on Pi Roam (adea#463).
const RoamPeopleSettings = lazy(() =>
  import('./roam/people-settings').then((module) => ({ default: module.RoamPeopleSettings }))
)
// Pi Roam's settings for a project (adea#466): drawn only where the host serves a Roam.
const RoamPlaceSettingsPanel = lazy(() =>
  import('./roam/place-settings').then((module) => ({ default: module.RoamPlaceSettingsPanel }))
)
// Pi Roam's MCP servers, instructions and skills for the workspace; only while its chats run on Roam.
const RoamWorkspaceTools = lazy(() =>
  import('./roam/workspace-tools').then((module) => ({ default: module.RoamWorkspaceTools }))
)

/** The Machines pages a workspace's Overrides send the person to. */
export type MachineSetupSection = 'machine-agents' | 'machine-providers' | 'machine-connections'

const ARCHIVE_HOME_DESCRIPTION = 'Home can’t be archived or deleted.'
const ARCHIVE_HOME_LOCAL_DESCRIPTION =
  'Home can’t be archived or deleted. It lives on this computer.'
const DELETE_DESCRIPTION = "Permanent delete isn't available yet."
const DELETE_PENDING_DESCRIPTION = "Deletion is pending. Permanent delete isn't available yet."

/**
 * The body of one workspace-scoped settings section (identity, Machines, Overrides or Memory) for
 * one workspace. The app Settings dialog mounts it under
 * its Workspaces group; each pane saves against the workspace it is given and
 * the host decides which workspace that is.
 */
export function WorkspaceSettingsSectionBody(props: {
  client?: AgentHqApiClient
  section: WorkspaceSettingsSection
  /** True while the dialog is open, so device panes mount only when visible. */
  open: boolean
  /** Opens Settings › Machines › Your machines. */
  onOpenMachines?: () => void
  /** Opens one of This computer's Machines pages (Harnesses, Providers, Connections). */
  onOpenMachineSection?: (section: MachineSetupSection) => void
  onOpenWorkspace?: (workspaceId: string) => Promise<boolean>
  onUpdateWorkspace?: (
    update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>,
    workspaceId: string
  ) => Promise<void>
  services?: WorkspacePlatformServices
  workspace: WorkspaceSummary
  /**
   * False for the workspace that lives only on this device: there is no hosted record to read,
   * so its identity is saved on the device (through `onUpdateWorkspace`). Backup uses the
   * desktop Home service. Defaults to true.
   */
  hosted?: boolean
}) {
  // A pane describes the same workspace across refreshes: derived booleans, copy, ids and
  // clients keep their identity so unchanged rows do not read or update again.
  const hosted = createMemo(() => props.hosted !== false)
  const deviceClient = createMemo(() => props.client ?? props.services?.client)
  const apiClient = createMemo(() => (hosted() ? deviceClient() : undefined))
  // Archive needs a client and an owner's non-Home workspace; the server repeats both checks.
  const archiveClient = createMemo(() =>
    !props.workspace.isPersonal && props.workspace.canArchive ? apiClient() : undefined
  )
  const workspaceId = createMemo(() => props.workspace.id)
  const homeBackupService = createMemo(() => (!hosted() ? props.services?.homeBackup : undefined))
  const canDelete = createMemo(() => !props.workspace.isPersonal && props.workspace.canDelete)
  const archiveDescription = createMemo(() =>
    props.workspace.isPersonal
      ? hosted()
        ? ARCHIVE_HOME_DESCRIPTION
        : ARCHIVE_HOME_LOCAL_DESCRIPTION
      : undefined
  )
  const deleteDescription = createMemo(() =>
    props.workspace.deletionPending ? DELETE_PENDING_DESCRIPTION : DELETE_DESCRIPTION
  )
  return (
    <>
      <Show when={props.section === 'general'}>
        {/* Each workspace gets its own rows: a draft or a save outcome never moves to the next. */}
        <Show when={workspaceId()} keyed>
          <WorkspaceIdentitySettings
            workspace={props.workspace}
            onUpdate={props.onUpdateWorkspace}
          />
        </Show>
        <Show when={apiClient()}>
          {(client) => (
            <SettingsSection title="Backup">
              <Show when={workspaceId()} keyed>
                <WorkspaceExportSettings client={client()} workspace={props.workspace} />
              </Show>
              <WorkspaceRestoreSettings client={client()} onOpenWorkspace={props.onOpenWorkspace} />
            </SettingsSection>
          )}
        </Show>
        <Show when={apiClient()}>
          {(client) => (
            <Loading>
              <GuestLinkSettings client={client()} workspaceId={workspaceId()} />
            </Loading>
          )}
        </Show>
        <Show when={props.services?.roam} keyed>
          {(roam) => (
            <Loading>
              <RoamPeopleSettings roam={roam} place="" />
            </Loading>
          )}
        </Show>
        <Show when={homeBackupService()}>
          {(service) => <HomeBackupSettings service={service()} workspaceId={workspaceId()} />}
        </Show>
        <SettingsSection title="Archive" description={archiveDescription()}>
          <Show when={!hosted()}>
            <SettingsRow label="Archived workspaces" help="Workspaces you archive show up here.">
              <span class="text-sm text-muted-foreground">None</span>
            </SettingsRow>
          </Show>
          <Show when={canDelete()}>
            <SettingsRow label="Delete workspace" description={deleteDescription()}>
              <Button variant="destructive" disabled>
                Delete workspace
              </Button>
            </SettingsRow>
          </Show>
          <Show when={archiveClient()}>
            {(client) => <WorkspaceArchiveSettings client={client()} workspace={props.workspace} />}
          </Show>
          <Show when={apiClient()}>
            {(client) => <WorkspaceArchivedSettings client={client()} />}
          </Show>
          {/* The Home kept on this computer answers for its own projects. */}
          <Show when={deviceClient()}>
            {(client) => (
              <WorkspaceArchivedProjectsSettings client={client()} workspace={props.workspace} />
            )}
          </Show>
        </SettingsSection>
      </Show>
      <Show when={props.section === 'memory'}>
        <Loading fallback={<LoadingBar label="Loading memory" />}>
          {/* Its draft and its saves belong to one workspace. */}
          <Show when={workspaceId()} keyed>
            {(currentWorkspaceId) => (
              <MemoryPane service={props.services?.memory} workspaceId={currentWorkspaceId} />
            )}
          </Show>
        </Loading>
      </Show>
      <Show when={props.open && props.section === 'machines'}>
        <Loading fallback={<LoadingBar label="Loading machines" />}>
          <WorkspaceMachinesPane
            runtime={props.services?.devRuntime}
            workspaceId={workspaceId()}
            onOpenMachines={props.onOpenMachines}
          />
        </Loading>
      </Show>
      <Show when={props.open && props.section === 'overrides'}>
        <Show when={props.services?.roam}>
          {(roam) => (
            <>
              <Loading fallback={<LoadingSkeleton label="Loading project settings" count={3} />}>
                <RoamPlaceSettingsPanel roam={roam()} />
              </Loading>
              <Loading fallback={<LoadingSkeleton label="Loading agent tools" count={3} />}>
                <RoamWorkspaceTools
                  roam={roam() as unknown as RoamConnection<RoamMcpOps & RoamPromptOps>}
                />
              </Loading>
            </>
          )}
        </Show>
        <Loading fallback={<LoadingSkeleton label="Loading connections" />}>
          {/* The service answers for the workspace that is open, so another one reads it again. */}
          <Show when={workspaceId()} keyed>
            {(_workspaceId) => <ConnectionsPane part="git" service={props.services?.connections} />}
          </Show>
        </Loading>
        <Show when={props.onOpenMachineSection}>
          {(open) => (
            <SettingsSection
              title="From your machines"
              help="Harnesses, providers and command-line tools are set up per machine."
            >
              <SettingsRow label="Harnesses" description="Installed agents and their order.">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => open()('machine-agents')}
                >
                  Open Harnesses
                </Button>
              </SettingsRow>
              <SettingsRow label="Providers" description="Sign-ins and API keys.">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => open()('machine-providers')}
                >
                  Open Providers
                </Button>
              </SettingsRow>
              <SettingsRow label="Connections" description="Command-line tools agents can use.">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => open()('machine-connections')}
                >
                  Open Connections
                </Button>
              </SettingsRow>
            </SettingsSection>
          )}
        </Show>
      </Show>
    </>
  )
}

/** Pi Roam's providers. The models to pick from are read again once they change. */
function RoamProviders(
  props: Parameters<typeof RoamProviderSettings>[0] & Readonly<{ workspaceId: string }>
) {
  const queryClient = useQueryClient()
  return (
    <RoamProviderSettings
      connection={props.connection}
      host={props.host}
      onChanged={() =>
        void queryClient.invalidateQueries({
          queryKey: modelConnectionsQueryKeys.all(props.workspaceId),
        })
      }
    />
  )
}

/**
 * Settings › Machines › Providers on This computer: the providers its agents use, in Pi Roam's own
 * store, the harness sign-ins with what is left of their plans, and separate accounts. Keys never
 * leave the computer.
 */
export function MachineProvidersBody(props: {
  services?: WorkspacePlatformServices
  workspace: WorkspaceSummary
  /** Continue a chat stopped by a usage limit once it resets (adea#403); desktop only. */
  resumeAfterLimitReset?: boolean
  onResumeAfterLimitResetChange?: (on: boolean) => void
}) {
  // A provider is connected in Pi Roam, so to look at them here is a first need of it.
  createEffect(
    () => (props.services?.roam ? undefined : props.services?.roamHost),
    (host) => void host?.('begin').catch(() => {})
  )
  const roamService = createMemo(() => props.services?.roam)
  const roamHost = createMemo(() => props.services?.roamHost)
  const connections = createMemo(() => props.services?.connections)
  const usageLimits = createMemo(() => props.services?.usageLimits)
  return (
    <>
      <Show when={roamService()}>
        {(roam) => (
          <Loading fallback={<LoadingSkeleton label="Loading providers" count={2} />}>
            <RoamProviders
              connection={roam() as unknown as RoamConnection<RoamProviderOps & RoamSpendOps>}
              host={roamHost()}
              workspaceId={props.workspace.id}
            />
          </Loading>
        )}
      </Show>
      <Loading fallback={<LoadingBar label="Loading providers" />}>
        <UsageLimitsSection connections={connections()} usageLimits={usageLimits()} />
      </Loading>
      <Show when={props.services?.providerProfiles}>
        {(service) => (
          <Loading fallback={<LoadingSkeleton label="Loading accounts" count={2} />}>
            <ProviderAccountsPane service={service()} />
            <Show when={props.onResumeAfterLimitResetChange}>
              {(onChange) => (
                <LimitResumeSection
                  on={props.resumeAfterLimitReset === true}
                  onChange={onChange()}
                />
              )}
            </Show>
          </Loading>
        )}
      </Show>
    </>
  )
}

/**
 * Settings › Machines › Octy on This computer: Octy's access on each machine, its Pi host (on or
 * off), the models each kind of chat uses, who pays by default, and the workspace's own automations
 * that host runs (once it serves them). The workspace's machine is connected here, so a signed-in
 * workspace reads its models without the Agent view open, and on the desktop this computer's own
 * models answer while no machine is connected.
 */
export function MachineOctyBody(props: {
  client?: AgentHqApiClient
  services?: WorkspacePlatformServices
  workspace: WorkspaceSummary
  /** Opens Settings › Machines › Your machines (Runs on › Add machine). */
  onAddMachine?: () => void
  /** The workspace lead, whose background work the Automations section can pause (adea#442). */
  lead?: AgentSummary
}) {
  const client = createMemo(() => props.client ?? props.services?.client)
  const workspaceId = createMemo(() => props.workspace.id)
  const selfRelaySession = createMemo(() => props.services?.selfRelaySession)
  const thisMachineModels = createMemo(() => props.services?.thisMachineModels)
  const thisDevice = createMemo(() => props.services?.relayApprovals?.thisDevice)
  const devRuntime = createMemo(() => props.services?.devRuntime)
  const roamService = createMemo(() => props.services?.roam)
  const roamHost = createMemo(() => props.services?.roamHost)
  // One stable projection per lead: the Automations pane and its background card read it often.
  const leadAgent = createMemo(
    () => {
      const lead = props.lead
      return lead ? { id: lead.id, name: lead.name, isWorkspaceLead: true } : undefined
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (previous !== undefined &&
          next !== undefined &&
          previous.id === next.id &&
          previous.name === next.name &&
          previous.isWorkspaceLead === next.isWorkspaceLead),
    }
  )
  return (
    <>
      <Show when={client()} keyed>
        {(current) => (
          <Loading fallback={<LoadingBar label="Loading Octy" />}>
            <WorkspaceMachineLink
              client={current}
              workspaceId={workspaceId()}
              selfRelaySession={selfRelaySession()}
              thisMachineModels={thisMachineModels()}
            />
            <OctySettings
              client={current}
              workspaceId={workspaceId()}
              thisDevice={thisDevice()}
              onAddMachine={props.onAddMachine}
              machines={() => (
                <Loading fallback={<LoadingSkeleton label="Loading Octy’s machines" count={2} />}>
                  <OctyMachinesSettings runtime={devRuntime()} workspaceId={workspaceId()} />
                </Loading>
              )}
            />
            <Show when={roamService()}>
              {(roam) => (
                <RoamModelToolsSettings
                  connection={roam() as unknown as RoamConnection<RoamModelToolsOps>}
                  host={roamHost()}
                />
              )}
            </Show>
          </Loading>
        )}
      </Show>
      <Show when={roamService()}>
        {(roam) => (
          <Loading fallback={<LoadingSkeleton label="Loading agent messages" />}>
            <SettingsSection title="Agent messages">
              <RoamAgentMessagesSetting
                roam={roam() as unknown as RoamConnection<RoamAgentMessagesOps>}
              />
            </SettingsSection>
          </Loading>
        )}
      </Show>
      <Show when={props.services?.automations}>
        {(service) => (
          <Loading fallback={<LoadingSkeleton label="Loading automations" />}>
            <AutomationsPane service={service()} workspaceId={workspaceId()} agent={leadAgent()} />
          </Loading>
        )}
      </Show>
    </>
  )
}

/** Settings › Machines › Harnesses on This computer: the harnesses installed here, in order. */
export function MachineHarnessesBody(props: { services?: WorkspacePlatformServices }) {
  return (
    <Loading fallback={<LoadingBar label="Loading harnesses" />}>
      <ConnectionsPane part="harnesses" service={props.services?.connections} />
    </Loading>
  )
}

/**
 * Settings › Machines › Connections on This computer: the chat apps the workspace's Agents can be
 * reached from, the command-line tools found here, and the design tools' MCP servers agents get.
 */
export function MachineConnectionsBody(props: {
  client?: AgentHqApiClient
  services?: WorkspacePlatformServices
  workspace: WorkspaceSummary
}) {
  return (
    <>
      <MessagingSettingsSection
        client={props.client ?? props.services?.client}
        workspaceId={props.workspace.id}
      />
      <Show
        when={props.services?.serviceClis}
        fallback={
          <SettingsSection title="Command-line tools">
            <EmptyDescription role="status">
              Command-line tools need ADEA Desktop on this computer.
            </EmptyDescription>
          </SettingsSection>
        }
      >
        {(serviceClis) => (
          <Loading fallback={<LoadingSkeleton label="Loading connections" />}>
            <ServiceClisSection service={serviceClis()} />
          </Loading>
        )}
      </Show>
      <Loading fallback={<LoadingSkeleton label="Loading design tools" count={2} />}>
        <DesignToolsSettings runtime={props.services?.devRuntime} />
      </Loading>
    </>
  )
}

/** The install of Adea this window runs in: Adea Desktop and its version, on the desktop only. */
const desktopInstalls = new Map<string, Readonly<{ kind: 'desktop'; version: string }>>()
const MAX_DESKTOP_INSTALLS = 8
let lastDesktopInstallVersion: string | undefined
let lastDesktopInstall: Readonly<{ kind: 'desktop'; version: string }> | undefined

export function thisInstall(
  services: WorkspacePlatformServices | undefined
): Readonly<{ kind: 'desktop'; version: string }> | undefined {
  const app = services?.app
  if (app?.platform !== 'desktop' || !app.version) return undefined
  if (lastDesktopInstallVersion === app.version && lastDesktopInstall) return lastDesktopInstall
  let install = desktopInstalls.get(app.version)
  if (!install) {
    install = { kind: 'desktop', version: app.version }
    if (desktopInstalls.size >= MAX_DESKTOP_INSTALLS) {
      const oldest = desktopInstalls.keys().next().value
      if (oldest !== undefined) desktopInstalls.delete(oldest)
    }
    desktopInstalls.set(app.version, install)
  }
  lastDesktopInstallVersion = app.version
  lastDesktopInstall = install
  return install
}

/**
 * Settings › Machines › Your machines, after SSH and direct: the machines paired through the
 * person's account (desktops and servers running `adea serve`), the devices that approve new ones,
 * and the recovery key.
 */
export function PairedMachinesBody(props: {
  client?: AgentHqApiClient
  services?: WorkspacePlatformServices
  workspace: WorkspaceSummary
  /** False on a workspace that lives on this computer: it has just its SSH and direct machines. */
  accountInventory?: boolean
  /** Signed out: offers the sign-in that phones and account machines need. */
  signIn?: Readonly<{ busy: boolean; start: () => void }>
  /** Draws these machines in the Your machines table (runtime-nodes-pane.tsx `frame`). */
  frame?: (parts: RuntimeNodeRows) => JSX.Element
  thisNodeId?: string
  onSelfNode?: (nodeId: string | undefined) => void
  pageLinks?: (machineId: string, title: string) => JSX.Element
  /** The SSH and direct machines, so one that reaches a paired machine is drawn as its path. */
  directory?: RuntimeNodeDirectory | undefined
  onLinkedEntries?: ((entryIds: ReadonlySet<string>) => void) | undefined
}) {
  const relay = createMemo(() => props.services?.relayApprovals)
  const client = createMemo(() =>
    props.accountInventory === false ? undefined : (props.client ?? props.services?.client)
  )
  const workspaceId = createMemo(() => props.workspace.id)
  const selfRelaySession = createMemo(() => props.services?.selfRelaySession)
  const selfApprovesRelaySession = createMemo(() => selfRelaySession() !== undefined)
  const phoneOrigin = createMemo(() =>
    selfRelaySession() ? props.services?.guestShares?.linkOrigin : undefined
  )
  const install = createMemo(() => thisInstall(props.services))
  const nativeSessionInventoryDiagnostics = createMemo(
    () => props.services?.nativeSessionInventoryDiagnostics
  )
  const signInOffer = createMemo(() => (client() === undefined ? props.signIn : undefined))
  return (
    <Loading fallback={<LoadingBar label="Loading machines" />}>
      {/* The account's machines reach the directory (and their pages) over the connected machine. */}
      <Show when={client()} keyed>
        {(current) => (
          <WorkspaceMachineLink
            client={current}
            workspaceId={workspaceId()}
            selfRelaySession={selfRelaySession()}
          />
        )}
      </Show>
      <RuntimeNodesPane
        client={client()}
        nativeSessionInventoryDiagnostics={nativeSessionInventoryDiagnostics()}
        pendingEnrollment={relay()?.pendingEnrollment}
        retryEnrollment={relay()?.retryEnrollment}
        setDeviceManager={relay()?.setDeviceManager}
        revokeDevice={relay()?.revokeDevice}
        managerChoice={relay()?.managerChoice}
        chooseManagers={relay()?.chooseManagers}
        recoveryKeyStatus={relay()?.recoveryKeyStatus}
        createRecoveryKey={relay()?.createRecoveryKey}
        useRecoveryKey={relay()?.useRecoveryKey}
        selfApprovesRelaySession={selfApprovesRelaySession()}
        phoneOrigin={phoneOrigin()}
        frame={props.frame}
        thisNodeId={props.thisNodeId}
        thisDevice={relay()?.thisDevice}
        thisInstall={install()}
        onSelfNode={props.onSelfNode}
        pageLinks={props.pageLinks}
        directory={props.directory}
        onLinkedEntries={props.onLinkedEntries}
        workspaceId={workspaceId()}
      />
      <Show when={signInOffer()}>
        {(signIn) => (
          // Add machine › Adea Connect scrolls to this id.
          <SettingsSection id="machines-paired" title="ADEA Connect">
            <SettingsRow
              label="Phones and other machines"
              description="Sign in to reach this computer from them."
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={signIn().busy}
                onClick={() => signIn().start()}
              >
                Sign in
              </Button>
            </SettingsRow>
          </SettingsSection>
        )}
      </Show>
    </Loading>
  )
}
