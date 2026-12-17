/*
 * Settings › Machines › Your machines: the same machines the Agents pane lists, with Add machine as
 * the section's action, and who can control this machine after it. Settings has no Dev session, so
 * the context is the local runtime's preference scope, as Archived sessions uses. The page that
 * holds it (workspace-ui machine-settings.tsx) may draw the section itself (`frame`), to list the
 * machines its workspace knows in the same table.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Loading, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { AdeaInstall } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../platform'
import type { DevUtilityContext } from '../utility-context'
import { ControlLinksSection, SshMachineGrantsSection } from './control-links'
import { MachinesSection as MachinesSectionBody } from './machines-section'
import { SshAdeaSection } from './ssh-adea-section'
import { MachinesSection, type MachinesSectionParts } from './machines-pane'
import type { DirectoryEntry, MachinePage } from './machine-directory'

const unavailableRows = () => (
  <EmptyDescription role="status">Other machines need the local runtime.</EmptyDescription>
)

function settingsContext(runtime: DevRuntimeService): DevUtilityContext {
  const scope = runtime.preferenceScope?.()
  return { view: 'workspace', runtime, ...(scope ? { scope } : {}), revision: 0 }
}

/**
 * The Your machines section's parts, what follows it (Who can control this machine), and the
 * section itself, for a frame that adds rows of its own to the same table.
 */
export type MachinesSettingsParts = MachinesSectionParts &
  Readonly<{ after?: JSX.Element; Section: typeof MachinesSection }>

export function MachinesSettings(props: {
  runtime?: DevRuntimeService | undefined
  /**
   * Opens the selected machine's Execution or Agents page. The Machines settings group (adea#337)
   * passes it; the id is the directory's (`local`, `ssh:`, `direct:`, `device:`).
   */
  onOpenMachinePage?: ((machineId: string, page: MachinePage) => void) | undefined
  /** Draws the Your machines section around its parts; by default it is drawn with them alone. */
  frame?: ((parts: MachinesSettingsParts) => JSX.Element) | undefined
  /** Rows the frame draws itself, left out of the directory's. */
  hideEntry?: ((entry: DirectoryEntry) => boolean) | undefined
  /** The install of Adea this computer runs (this app and its version), for its row's chip. */
  thisInstall?: AdeaInstall | undefined
}) {
  const unavailable = () =>
    props.frame ? (
      props.frame({
        action: undefined,
        rows: unavailableRows(),
        Section: MachinesSection,
        clientOnly: () => false,
      })
    ) : (
      <MachinesSection>{unavailableRows()}</MachinesSection>
    )
  return (
    <Show when={props.runtime} fallback={unavailable()}>
      {(runtime) => (
        <Show when={runtime().state().status === 'ready'} fallback={unavailable()}>
          <MachinesSettingsBody
            runtime={runtime()}
            onOpenMachinePage={props.onOpenMachinePage}
            frame={props.frame}
            hideEntry={props.hideEntry}
            thisInstall={props.thisInstall}
          />
        </Show>
      )}
    </Show>
  )
}

/**
 * Settings › Machines › Permissions on an SSH machine: who can use it through this computer
 * (adea#313). Only this computer's runtime keeps those grants, so it needs it ready.
 */
export function SshMachineGrantsSettings(props: {
  runtime?: DevRuntimeService | undefined
  /** The SSH machine's host id (`ssh:<name>`). */
  target: string
  machine: string
}) {
  return (
    <Show when={props.runtime?.state().status === 'ready' && props.runtime}>
      {(runtime) => (
        <SshMachineGrantsSection
          context={() => settingsContext(runtime())}
          target={props.target}
          machine={props.machine}
        />
      )}
    </Show>
  )
}

/**
 * Settings › Machines › Permissions on an SSH machine: Adea there, set up and managed over that SSH
 * connection. Only this computer's runtime holds the connection, so it needs it ready.
 */
export function SshMachineAdeaSettings(props: {
  runtime?: DevRuntimeService | undefined
  /** The SSH machine's Core name. */
  machine: string
  /** What the person calls it. */
  title: string
  /** Whether Adea there is already connected: the same machine is paired or on the account. */
  connected: boolean
  onSetUp?: () => void
  openLink?: (url: string) => void
}) {
  return (
    <Show when={props.runtime?.state().status === 'ready' && props.runtime}>
      {(runtime) => (
        <SshAdeaSection
          context={() => settingsContext(runtime())}
          machine={props.machine}
          title={props.title}
          connected={props.connected}
          {...(props.onSetUp ? { onSetUp: props.onSetUp } : {})}
          {...(props.openLink ? { openLink: props.openLink } : {})}
        />
      )}
    </Show>
  )
}

/** The ready runtime's Your machines, then who can control this machine (unless framed). */
function MachinesSettingsBody(props: {
  runtime: DevRuntimeService
  onOpenMachinePage?: ((machineId: string, page: MachinePage) => void) | undefined
  frame?: ((parts: MachinesSettingsParts) => JSX.Element) | undefined
  hideEntry?: ((entry: DirectoryEntry) => boolean) | undefined
  thisInstall?: AdeaInstall | undefined
}) {
  const after = () => (
    <Loading fallback={<LoadingSkeleton label="Loading machine access" count={2} />}>
      <ControlLinksSection context={() => settingsContext(props.runtime)} />
    </Loading>
  )
  return (
    <>
      <MachinesSectionBody
        variant="settings"
        context={() => settingsContext(props.runtime)}
        {...(props.onOpenMachinePage ? { onOpenMachinePage: props.onOpenMachinePage } : {})}
        {...(props.frame
          ? {
              frame: (parts: MachinesSectionParts) =>
                props.frame!({ ...parts, after: after(), Section: MachinesSection }),
            }
          : {})}
        {...(props.hideEntry ? { hideEntry: props.hideEntry } : {})}
        thisInstall={props.thisInstall}
      />
      <Show when={!props.frame}>{after()}</Show>
    </>
  )
}
