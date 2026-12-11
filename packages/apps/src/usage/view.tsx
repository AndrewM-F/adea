import { useAppHost } from '@adea-ai/app-sdk/host'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'
import { UsageApp } from '@adea-ai/dev-view/usage-app'

import '../services'

export function UsageView() {
  const host = useAppHost()
  return (
    <UsageApp
      runtime={
        host.services.devRuntime ??
        createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
      }
      openExternal={host.openExternal}
      onTurnedOff={host.turnOff}
    />
  )
}
