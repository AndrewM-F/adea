import { useLocation, useNavigate } from '@tanstack/solid-router'
import { onSettled } from 'solid-js'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

import { parseRemoteDevTarget, remoteDevSessionHref } from '../../lib/remote-dev-link'
import { RemotePage } from './shell/remote-page'

/**
 * Where links to Dev sessions pointed before sessions had pages of their own. A link that names a
 * session goes to it; anything else goes to Machines, which lists them all.
 */
export function DevPage() {
  const navigate = useNavigate()
  const location = useLocation()
  onSettled(() => {
    const target = parseRemoteDevTarget(location().searchStr)
    void navigate({ to: target ? remoteDevSessionHref(target) : '/machines', replace: true })
  })
  return (
    <RemotePage title="Machines">
      <LoadingIndicator label="Opening" class="flex-1" />
    </RemotePage>
  )
}
