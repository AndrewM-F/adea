import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { createSignal, onSettled, Show } from 'solid-js'

/** How long an app may load behind the bar alone before the view says which app it waits for. */
const SAY_SO_AFTER_MS = 3_000

/**
 * The view of an installed app the window opened on, until the app registers: the loading bar, then
 * the app's name when it takes long. The rail works meanwhile, so nobody has to wait for it.
 */
export function StartingAppView(props: { name?: string; saySoAfterMs?: number }) {
  const [slow, setSlow] = createSignal(false)
  onSettled(() => {
    const timer = setTimeout(() => setSlow(true), props.saySoAfterMs ?? SAY_SO_AFTER_MS)
    return () => clearTimeout(timer)
  })
  return (
    <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
      <LoadingBar label={props.name ? `Loading ${props.name}` : 'Loading app'} />
      <Show when={slow()}>
        <EmptyState
          title={props.name ? `${props.name} is still loading` : 'Still loading'}
          detail="You can use another app meanwhile."
        />
      </Show>
    </main>
  )
}
