// The Cortana add-on's App Library lifecycle through the desktop shell
// (apps/desktop/shell/src/cortana-add-on/commands.ts). The shell downloads the release from the
// Cortana feed, holds it to the feed's sizes and digests and the signed manifest, and installs
// it; this window only shows the owner what the release asks for and passes on their answer.
// Only the desktop app has the add-on.
import type {
  CortanaAddOnLibraryService,
  CortanaAddOnLibraryState,
  CortanaAddOnMapping,
  CortanaAddOnRelease,
} from '@adea-ai/workspace-ui/cortana-add-on'
import { invoke, pickDesktopFolder } from './desktop-bridge'

type ShellState = Readonly<{
  availability: CortanaAddOnLibraryState['availability'] | 'unavailable'
  releaseKeyPublished: boolean
  version?: string | null
}>

export const desktopCortanaAddOn: CortanaAddOnLibraryService = Object.freeze({
  async state() {
    const state = await invoke<ShellState>('cortana_add_on_state')
    if (state.availability === 'unavailable') throw new Error('cortana_add_on_unavailable')
    return {
      availability: state.availability,
      releaseKeyPublished: state.releaseKeyPublished,
      version: state.version ?? null,
    }
  },
  // The newest release on the channel this app updates on.
  review: () => invoke<CortanaAddOnRelease>('cortana_add_on_review'),
  install: async (release: CortanaAddOnRelease, approvedPermissions: readonly string[]) => {
    await invoke('cortana_add_on_install', { tag: release.tag, approvedPermissions })
  },
  // In place: the shell keeps Cortana's memory and mappings and rolls back a release that fails.
  update: async (release: CortanaAddOnRelease, approvedPermissions: readonly string[]) => {
    await invoke('cortana_add_on_update', { tag: release.tag, approvedPermissions })
  },
  // Only for a damaged add-on: the shell moves its old files, memory included, to `keptAt`.
  reinstall: (release: CortanaAddOnRelease, approvedPermissions: readonly string[]) =>
    invoke<{ keptAt: string }>('cortana_add_on_reinstall', {
      tag: release.tag,
      approvedPermissions,
    }),
  mapping: () => invoke<CortanaAddOnMapping>('cortana_add_on_mapping'),
  // Only the project crosses the bridge: the shell binds it to this window's workspace.
  activate: async (projectId: string) => {
    await invoke('cortana_add_on_activate', { projectId })
  },
  deactivate: async () => {
    await invoke('cortana_add_on_deactivate')
  },
  pickExportFolder: () => pickDesktopFolder(),
  uninstall: (exportFolder: string | null) =>
    invoke<{ exportedTo: string | null }>(
      'cortana_add_on_uninstall',
      exportFolder === null
        ? { offerMemoryExport: false }
        : { offerMemoryExport: true, exportDestination: exportFolder }
    ),
})
