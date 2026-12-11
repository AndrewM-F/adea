import { useAppHost } from '@adea-ai/app-sdk/host'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'
import { SourceControlApp } from '@adea-ai/dev-view/source-control-app'

import '../services'

export function SourceControlView() {
  const host = useAppHost()
  return (
    <SourceControlApp
      runtime={
        host.services.devRuntime ??
        createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
      }
      toolbarMount={host.toolbarMount()}
      onOpenDev={() => host.openApp('dev')}
      onOpenGitHosting={() => host.openSettings('workspace-overrides')}
      hostToaster
    />
  )
}
