import { LayoutGrid } from '@lucide/solid'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'

import { RemotePage } from '../shell/remote-page'

/** Connections. The list lands with adea#430; until then it says where they are managed. */
export function ConnectionsPage() {
  return (
    <RemotePage title="Connections">
      <EmptyState
        icon={<LayoutGrid aria-hidden="true" />}
        title="Connections are in ADEA"
        detail="Open Settings in ADEA on your computer to add or change them."
      />
    </RemotePage>
  )
}
