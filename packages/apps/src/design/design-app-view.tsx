import { useAppHost } from '@adea-ai/app-sdk/host'
import { DesignApp } from '@adea-ai/dev-view/design-app'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'

import '../services'

export function DesignView() {
  const host = useAppHost()
  return (
    <DesignApp
      runtime={
        host.services.devRuntime ??
        createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
      }
      openExternal={host.openExternal}
    />
  )
}
