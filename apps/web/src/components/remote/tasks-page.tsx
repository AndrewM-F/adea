import { SquareCheck } from '@lucide/solid'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'

import { RemotePage } from './shell/remote-page'

/** Tasks across every conversation. The list lands with adea#426; until then it says where they are. */
export function TasksPage() {
  return (
    <RemotePage title="Tasks">
      <EmptyState
        icon={<SquareCheck aria-hidden="true" />}
        title="Tasks are in ADEA"
        detail="Open ADEA on your computer to see and manage them."
      />
    </RemotePage>
  )
}
