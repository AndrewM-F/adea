import '../../src/start/globals.css'
import { render } from 'solid-js/web'

import { DesktopStartSurface } from '../../src/components/desktop-workspace-entry'

// The desktop entry's offline start surface: retry recovery without a login CTA.
render(
  () => (
    <DesktopStartSurface
      busy={false}
      message="Adea could not reach the workspace service. Your local credentials are safe."
      onRetry={() => undefined}
      status="offline"
    />
  ),
  document.querySelector('#harness-root')!
)
