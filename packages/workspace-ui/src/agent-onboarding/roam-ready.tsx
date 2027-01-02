import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { LoadingBar, Progress } from '@adea-ai/ui/components/ui/progress'
import { createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { roamHostText } from '../roam/host-status'

/** How much is downloaded or unpacked, out of 100. */
const share = (now: RoamHostStatus) =>
  now.state === 'installing' && now.totalBytes
    ? (100 * (now.receivedBytes ?? 0)) / now.totalBytes
    : undefined

/** Shows its children once this computer's Pi Roam runs, and until then how far it is. */
export function RoamReady(props: {
  /** Undefined where this window does not run it: there is nothing to wait for. */
  status: RoamHostStatus | undefined
  host: ((action: RoamHostAction) => Promise<RoamHostStatus>) | undefined
  children: JSX.Element
}): JSX.Element {
  const [retrying, setRetrying] = createSignal(false)
  const retry = async () => {
    setRetrying(true)
    await props.host?.('retry').catch(() => undefined)
    setRetrying(false)
  }
  const waiting = () => {
    const now = props.status
    return now && now.state !== 'ready' ? now : undefined
  }
  return (
    <Show when={waiting()} fallback={props.children}>
      {(now) => (
        <Show
          when={now().state !== 'failed'}
          fallback={
            <Item
              role="status"
              variant="outline"
              stackTrailing
              data-onboarding-roam="failed"
              trailing={
                // Trying again brings back neither an archived place nor another computer.
                <Show when={!['unsupported', 'place_gone'].includes(now().code ?? '')}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={retrying()}
                    onClick={() => void retry()}
                  >
                    Try again
                  </Button>
                </Show>
              }
            >
              <ItemTitle>Pi Roam isn’t running</ItemTitle>
              <ItemDescription clamp={false}>{roamHostText(now())}</ItemDescription>
            </Item>
          }
        >
          <Item variant="outline" data-onboarding-roam={now().state}>
            <ItemTitle>Getting your agents ready</ItemTitle>
            <ItemDescription role="status" clamp={false}>
              {now().waiting ? 'Starting the download.' : (roamHostText(now()) ?? 'Almost there.')}
            </ItemDescription>
            <Show
              when={share(now()) !== undefined}
              fallback={<LoadingBar label="Getting your agents ready" />}
            >
              <Progress aria-label="Getting your agents ready" value={share(now())!} />
            </Show>
          </Item>
        </Show>
      )}
    </Show>
  )
}
