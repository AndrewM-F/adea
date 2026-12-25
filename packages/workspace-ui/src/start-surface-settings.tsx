import type { MacPermissionsPageService } from '@adea-ai/dev-view/permissions'
import { ApplicationSettings } from '@adea-ai/app-framework/app-settings'
import { Show, createSignal, Loading, type Accessor } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'

import { DeviceSyncSettings } from './device-sync-settings'
import { KeyboardShortcutsSettings } from './keyboard-shortcuts-settings'
import type { DeviceSyncService } from './platform'
import {
  startSurfaceSettings,
  startSurfaceSettingsSections,
  type StartSurfaceSettingsSection,
} from './workspace-settings-sections'

// Lazy, as in the full dialog: the permissions pane and its dev-view chunk load when it opens.
const PermissionsPane = lazy(() =>
  import('@adea-ai/dev-view/permissions').then((module) => ({ default: module.PermissionsPane }))
)

export type StartSurfaceSettingsProps = {
  open: boolean
  onClose(): void
  /** The button that opened the dialog, focused again when it closes. */
  opener?: Accessor<HTMLElement | undefined>
  /** The shell's permissions service; without it Settings leaves Permissions out. */
  permissionsService?: MacPermissionsPageService
  deviceSync?: DeviceSyncService
}

/**
 * Settings while no workspace could open: the shared settings dialog with the sections that belong
 * to this device alone (Keyboard shortcuts, Device sync and, when the host has the service,
 * Permissions). Each panel is the one the full dialog shows, so a change made here is the same.
 */
export function StartSurfaceSettings(props: StartSurfaceSettingsProps) {
  const [section, setSection] = createSignal<string>(startSurfaceSettingsSections[0])
  // Built once: the framework remounts the open panel when its section list changes.
  const sections = startSurfaceSettings({
    hasPermissions: Boolean(props.permissionsService),
    render: (id: StartSurfaceSettingsSection) => (
      <Show
        when={id === 'machine-permissions'}
        fallback={
          id === 'device-sync' ? (
            <DeviceSyncSettings service={props.deviceSync} />
          ) : (
            <KeyboardShortcutsSettings />
          )
        }
      >
        <Loading fallback={<LoadingBar label="Loading permissions" />}>
          <PermissionsPane service={props.permissionsService} />
        </Loading>
      </Show>
    ),
  })
  return (
    <ApplicationSettings
      open={props.open}
      onClose={() => props.onClose()}
      sections={sections}
      section={section()}
      onSectionChange={setSection}
      {...(props.opener ? { restoreFocusRef: props.opener } : {})}
    />
  )
}
