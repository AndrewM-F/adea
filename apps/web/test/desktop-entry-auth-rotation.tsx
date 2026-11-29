import '../src/start/globals.css'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { render } from '@solidjs/web'
import type { WorkspaceShellProps } from '../src/components/workspace-shell'
import {
  recordEntryMount,
  rotationBridge,
  rotationControls,
} from './desktop-entry-auth-rotation-state'

window.__adeaDesktop = rotationBridge
window.desktopEntryAuthRotation = rotationControls

// Import only after installing the shell double, so production module setup
// observes the same bridge used by its scope selector and runtime adapter.
const { DesktopWorkspaceEntry } = await import('../src/components/desktop-workspace-entry')
render(() => {
  recordEntryMount()
  // Match the appearance boundary installed by the production workspace mount.
  return (
    <ThemeProvider>
      <DesktopWorkspaceEntry virtual={false} virtualProps={{} as WorkspaceShellProps} />
    </ThemeProvider>
  )
}, document.getElementById('root')!)
