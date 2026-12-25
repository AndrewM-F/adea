import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { createSignal, onCleanup, Show } from 'solid-js'

import { settingsSectionHash } from '../settings-section'
import { roamHostText } from './host-settings'

/** Something of Roam that is still loading. A Roam that did not start never answers and its watches
 * keep trying, so this says that it isn't running. What waits here comes back by itself. */
export function RoamLoading(props: {
  label: string
  count: number
  /** This computer's Pi Roam; without it there is only the loading state. */
  host?: (action: RoamHostAction) => Promise<RoamHostStatus>
}) {
  const [status, setStatus] = createSignal<RoamHostStatus>()
  const ask = () => void props.host?.('status').then(setStatus, () => setStatus(undefined))
  const timer = setInterval(ask, 2_000)
  onCleanup(() => clearInterval(timer))
  ask()
  const failed = () => {
    const now = status()
    return now?.state === 'failed' ? now : undefined
  }
  return (
    <Show when={failed()} fallback={<LoadingSkeleton label={props.label} count={props.count} />}>
      {(now) => (
        <Item
          size="sm"
          role="status"
          trailing={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => (globalThis.location.hash = settingsSectionHash('machines'))}
            >
              Open Machines
            </Button>
          }
        >
          <ItemTitle>Pi Roam isn’t running</ItemTitle>
          <ItemDescription clamp={false}>{roamHostText(now())}</ItemDescription>
        </Item>
      )}
    </Show>
  )
}
