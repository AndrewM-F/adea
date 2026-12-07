import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { lazy, Loading, Show } from 'solid-js'

import type { WorkspacePlatformServices } from './platform'
import type { WorkspaceSettingsSection } from './workspace-settings-section'
import { HomeBackupSettings } from './home-backup-settings'
import { WorkspaceIdentitySettings } from './workspace-identity-settings'
import { WorkspaceArchiveSettings } from './workspace-archive-settings'
import { WorkspaceArchivedProjectsSettings } from './workspace-archived-projects-settings'
import { WorkspaceArchivedSettings } from './workspace-archived-settings'
import { WorkspaceExportSettings, WorkspaceRestoreSettings } from './workspace-portable-settings'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

// The panes load when their section opens, never with the dialog chrome — the
// same lazy boundaries the app Settings dialog used for them.
const MemoryPane = lazy(() => import('./memory-pane'))
const ServiceClisSection = lazy(() =>
  import('./service-clis-section').then((module) => ({ default: module.ServiceClisSection }))
)
const ConnectionsPane = lazy(() =>
  import('./connections-pane').then((module) => ({ default: module.ConnectionsPane }))
)
// The Providers and Machines panes load from two entries: the catalog entry (Provider keys) and
// the host and model panes (Runtime nodes, Lead model). Neither reaches Lead chat's code, which
// has its own entry in `lead-chat.ts`.
const ProvidersPane = lazy(() =>
  import('./control-plane-catalog').then((module) => ({ default: module.ProvidersPane }))
)
const RuntimeNodesPane = lazy(() =>
  import('./control-plane-hosts').then((module) => ({ default: module.RuntimeNodesPane }))
)
const LeadModelPane = lazy(() =>
  import('./control-plane-hosts').then((module) => ({ default: module.LeadModelPane }))
)

/**
 * The body of one workspace-scoped settings section (identity, Providers, Machines, Connections
 * or Memory) for one workspace. The app Settings dialog mounts it under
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
  onOpenWorkspace?: (workspaceId: string) => Promise<boolean>
  onUpdateWorkspace?: (
    update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>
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
  const hosted = () => props.hosted !== false
  const deviceClient = () => props.client ?? props.services?.client
  const apiClient = () => (hosted() ? deviceClient() : undefined)
  // Archive needs a client and an owner's non-Home workspace; the server repeats both checks.
  const archiveClient = () =>
    !props.workspace.isPersonal && props.workspace.canArchive ? apiClient() : undefined
  return (
    <>
      <Show when={props.section === 'general'}>
        <WorkspaceIdentitySettings
          workspace={props.workspace}
          {...(props.onUpdateWorkspace ? { onUpdate: props.onUpdateWorkspace } : {})}
        />
        <Show when={apiClient()}>
          {(client) => (
            <SettingsSection title="Backup">
              <WorkspaceExportSettings client={client()} workspace={props.workspace} />
              <WorkspaceRestoreSettings
                client={client()}
                {...(props.onOpenWorkspace ? { onOpenWorkspace: props.onOpenWorkspace } : {})}
              />
            </SettingsSection>
          )}
        </Show>
        <Show when={!hosted() && props.services?.homeBackup}>
          {(service) => <HomeBackupSettings service={service()} workspaceId={props.workspace.id} />}
        </Show>
        <SettingsSection
          title="Archive"
          {...(props.workspace.isPersonal
            ? {
                description: hosted()
                  ? 'Home can’t be archived or deleted.'
                  : 'Home can’t be archived or deleted. It lives on this device.',
              }
            : {})}
        >
          <Show when={!hosted()}>
            <SettingsRow label="Archived workspaces" help="Workspaces you archive show up here.">
              <span class="text-sm text-muted-foreground">None</span>
            </SettingsRow>
          </Show>
          <Show when={!props.workspace.isPersonal && props.workspace.canDelete}>
            <SettingsRow
              label="Delete workspace"
              description={`${props.workspace.deletionPending ? 'Deletion is pending. ' : ''}Permanent delete isn't available yet.`}
            >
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
          <Show when={apiClient()}>
            {(client) => (
              <WorkspaceArchivedProjectsSettings client={client()} workspace={props.workspace} />
            )}
          </Show>
        </SettingsSection>
      </Show>
      <Show when={props.section === 'memory'}>
        <Loading fallback={null}>
          <MemoryPane service={props.services?.memory} workspaceId={props.workspace.id} />
        </Loading>
      </Show>
      <Show when={props.open && props.section === 'providers'}>
        <Loading fallback={<LoadingIndicator label="Loading harnesses" />}>
          <ConnectionsPane part="harnesses" service={props.services?.connections} />
        </Loading>
        <Loading fallback={<LoadingIndicator label="Loading providers" />}>
          <ProvidersPane
            client={deviceClient()}
            workspaceId={props.workspace.id}
            {...(props.services?.connections ? { connections: props.services.connections } : {})}
            {...(props.services?.usageLimits ? { usageLimits: props.services.usageLimits } : {})}
          />
        </Loading>
        <Loading fallback={<LoadingIndicator label="Loading agent models" />}>
          <LeadModelPane client={deviceClient()} workspaceId={props.workspace.id} />
        </Loading>
      </Show>
      <Show when={props.open && props.section === 'machines'}>
        <Loading fallback={<LoadingIndicator label="Loading machines" />}>
          {/* SSH and direct machines belong to this computer, not the workspace: their canonical
              page is Settings › Machines › Your machines (adea#337). */}
          <SettingsSection title="SSH and direct">
            <SettingsRow
              label="Your machines"
              description="Add and manage machines this computer reaches."
            >
              <Show when={props.onOpenMachines}>
                {(open) => (
                  <Button type="button" variant="outline" size="sm" onClick={() => open()()}>
                    Open Your machines
                  </Button>
                )}
              </Show>
            </SettingsRow>
          </SettingsSection>
          <RuntimeNodesPane
            client={deviceClient()}
            nativeSessionInventoryDiagnostics={props.services?.nativeSessionInventoryDiagnostics}
            pendingEnrollment={props.services?.relayApprovals?.pendingEnrollment}
            retryEnrollment={props.services?.relayApprovals?.retryEnrollment}
            setDeviceManager={props.services?.relayApprovals?.setDeviceManager}
            revokeDevice={props.services?.relayApprovals?.revokeDevice}
            managerChoice={props.services?.relayApprovals?.managerChoice}
            chooseManagers={props.services?.relayApprovals?.chooseManagers}
            recoveryKeyStatus={props.services?.relayApprovals?.recoveryKeyStatus}
            createRecoveryKey={props.services?.relayApprovals?.createRecoveryKey}
            useRecoveryKey={props.services?.relayApprovals?.useRecoveryKey}
            selfApprovesRelaySession={props.services?.selfRelaySession !== undefined}
            workspaceId={props.workspace.id}
          />
        </Loading>
      </Show>
      <Show when={props.open && props.section === 'connections'}>
        <Loading fallback={<LoadingIndicator label="Loading connections" />}>
          <ConnectionsPane part="git" service={props.services?.connections} />
          <Show when={props.services?.serviceClis}>
            {(serviceClis) => <ServiceClisSection service={serviceClis()} />}
          </Show>
        </Loading>
      </Show>
    </>
  )
}
