/**
 * The services built-in apps read from their host. Declared here, once, by augmenting the SDK's
 * `AppServices`; the shell fills them (apps/web workspace-navigation.tsx `appHostFor`).
 */
import type { DevWorkspaceEntryProps } from '@adea-ai/dev-view'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { SharedDevUtilityHost } from '@adea-ai/dev-view/utility-host'
import type { ComponentProps } from '@solidjs/web'

/**
 * What the shell gives the Dev app besides the runtime: the shell-owned pieces the Dev workspace
 * shares with the rest of the frame (the utility owner, the URL's deep link, the cloud sidebar,
 * the desktop's pickers and openers, the chat slots). Fields the shell changes are getters, so the
 * view tracks them.
 */
export type DevWorkspaceService = Readonly<{
  /** The DEV-only fixture workspace (`devE2e=preserved`); always false in production. */
  fixture: boolean
  /** The Dev workspace's props that come from the shell. */
  entry: Pick<
    DevWorkspaceEntryProps,
    | 'sidebarActionMount'
    | 'sidebarOpener'
    | 'utilityOwner'
    | 'utilityHostOwnedByShell'
    | 'deepLinkSelection'
    | 'onSelectionChange'
    | 'workspaceNav'
    | 'pickFolder'
    | 'terminalAgentTools'
    | 'openInEditor'
    | 'openInTerminal'
    | 'externalOpen'
    | 'openExternalUrl'
    | 'renderSessionChat'
    | 'launchHarnessTerminal'
    | 'prepareHarnessTerminal'
    | 'renderFirstRun'
    | 'renderOnboarding'
    | 'onProjectsListed'
  >
  /** Dev's right utilities: the shell's shared utility host, which Dev's sidebar toggle opens. */
  utilities: ComponentProps<typeof SharedDevUtilityHost>
}>

declare module '@adea-ai/app-sdk/host' {
  interface AppServices {
    /** Projects, terminals, files and harnesses on this machine (desktop only). */
    devRuntime: DevRuntimeService
    /** The Dev app's shell wiring (built-in Dev only). */
    devWorkspace: DevWorkspaceService
  }
}

export type { DevRuntimeService }
