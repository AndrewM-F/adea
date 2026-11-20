import './harness.css'
import { createUnavailableMacPermissionsService } from '@adea-ai/dev-view/permissions'
import type { DeviceSyncService, DeviceSyncStatus } from '@adea-ai/workspace-ui/platform'
import { render } from '@solidjs/web'

import { DesktopStartSurface } from '../../src/components/desktop-workspace-entry'

// The desktop entry's offline start surface: retry recovery without a login CTA, and the Settings
// that need no workspace. `?permissions=0` stands in for a host without a permissions service.
const off: DeviceSyncStatus = { enabled: false, folder: '~/ADEA Sync', state: 'off', conflicts: 0 }
const deviceSync: DeviceSyncService = {
  status: async () => off,
  setEnabled: async (enabled) => ({ ...off, enabled }),
}
const withPermissions = new URLSearchParams(window.location.search).get('permissions') !== '0'

render(
  () => (
    <DesktopStartSurface
      busy={false}
      message="Couldn't reach ADEA. Your local data is safe."
      onRetry={() => undefined}
      status="offline"
      settings={{
        deviceSync,
        ...(withPermissions
          ? { permissionsService: createUnavailableMacPermissionsService() }
          : {}),
      }}
    />
  ),
  document.querySelector('#harness-root')!
)
