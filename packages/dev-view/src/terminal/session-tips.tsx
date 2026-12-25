/*
 * "New terminal session": a small card above a new terminal's command input, as Warp shows one,
 * with the agents the terminal can start and the shortcuts worth knowing. It shows until the
 * first command runs; "Don't show again" turns it off on this device.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Kbd, KbdGroup } from '@adea-ai/ui/components/ui/kbd'
import { For, Show, createSignal, onSettled } from 'solid-js'

import { HarnessMark } from '../harness-mark'
import { followShortcuts } from '../shortcut-tooltip'
import { effectiveShortcuts, shortcutRows } from '../shortcuts'
import type { LaunchableHarness } from './harness-launch'

const HIDDEN_KEY = 'adea:terminal-session-tips:v1'

/** The shortcuts a new terminal session lists, in this order. */
const TIP_SHORTCUTS = [
  'dev.split-right',
  'dev.split-down',
  'dev.float-pane',
  'dev.zoom-pane',
  'dev.close-pane',
  'dev.new-terminal',
  'dev.terminal-search',
  'dev.terminal-leave',
  'app.search',
]

/** The agents offered at most: the first four the machine can launch. */
const MAX_AGENTS = 4

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage)

/** Whether the person turned the card off on this device. */
export function sessionTipsHidden(): boolean {
  try {
    return storage()?.getItem(HIDDEN_KEY) === 'hidden'
  } catch {
    return false
  }
}

function hideSessionTips(): void {
  try {
    storage()?.setItem(HIDDEN_KEY, 'hidden')
  } catch {
    // Storage can be blocked; the card still closes for this terminal.
  }
}

const modLabel = () =>
  typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform) ? '⌘' : 'Ctrl'

const tipRows = () => {
  followShortcuts()
  return shortcutRows(effectiveShortcuts(), modLabel())
    .filter((row) => TIP_SHORTCUTS.includes(row.id) && row.keys.length > 0)
    .toSorted((a, b) => TIP_SHORTCUTS.indexOf(a.id) - TIP_SHORTCUTS.indexOf(b.id))
}

export function TerminalSessionTips(props: {
  listHarnesses?: () => Promise<readonly LaunchableHarness[]>
  onLaunchHarness?: (harness: LaunchableHarness) => void
  /** The card was dismissed (for this terminal, or for good). */
  onDismiss: () => void
}) {
  const [harnesses, setHarnesses] = createSignal<readonly LaunchableHarness[]>([])
  onSettled(() => {
    let cancelled = false
    void props
      .listHarnesses?.()
      .then((found) => !cancelled && setHarnesses(found.slice(0, MAX_AGENTS)))
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  })

  return (
    <section class="dev-terminal-session-tips" aria-label="New terminal session">
      <header class="dev-terminal-session-tips__header">
        <h2 class="dev-terminal-session-tips__title">New terminal session</h2>
      </header>
      <Show when={props.onLaunchHarness && harnesses().length > 0}>
        <div class="dev-terminal-session-tips__agents" role="group" aria-label="Start an agent">
          <For each={harnesses()}>
            {(harness) => (
              <Button
                type="button"
                variant="outline"
                size="xs"
                class="max-w-full"
                onClick={() => props.onLaunchHarness?.(harness)}
              >
                <HarnessMark harnessId={harness.id} name={harness.name} />
                <span class="min-w-0 truncate">{harness.name}</span>
              </Button>
            )}
          </For>
        </div>
      </Show>
      <dl class="dev-terminal-session-tips__keys">
        <For each={tipRows()}>
          {(row) => (
            // One row per shortcut, so its keys always sit right after its name.
            <div class="dev-terminal-session-tips__key">
              <dt>{row.label}</dt>
              <dd>
                <KbdGroup>
                  <For each={row.keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                </KbdGroup>
              </dd>
            </div>
          )}
        </For>
      </dl>
      <footer class="dev-terminal-session-tips__footer">
        <ActionButton
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => {
            hideSessionTips()
            props.onDismiss()
          }}
        >
          Don’t show again
        </ActionButton>
      </footer>
    </section>
  )
}
