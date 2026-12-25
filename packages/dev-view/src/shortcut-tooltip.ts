/*
 * The keys a button's tooltip draws for the action it shares with a shortcut, the way the pane
 * action buttons do: `tooltipShortcut={shortcutTooltip('dev.new-session')}`. The keys follow the
 * person's own choice in Settings › Keyboard shortcuts and disappear when the shortcut is off.
 */
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { createSignal } from 'solid-js'

import { ariaKeyshortcuts, chordCaps, subscribeShortcuts } from './shortcuts'

// One revision for every tooltip, bumped when any chord moves.
const [revision, setRevision] = createSignal(0)
let subscribed = false

/** Makes the reader follow every change to the shortcuts, for keys drawn from the registry itself. */
export function followShortcuts(): void {
  if (!subscribed) {
    subscribed = true
    subscribeShortcuts(() => setRevision((count) => count + 1))
  }
  revision()
}

/** The chord as tooltip keys, or undefined while the shortcut is off. Reactive. */
export function shortcutTooltip(id: string): string[] | undefined {
  followShortcuts()
  const caps = chordCaps(id, platformModifierKey())
  return caps.length > 0 ? caps : undefined
}

/** The chord for `aria-keyshortcuts`, or undefined while the shortcut is off. Reactive. */
export function shortcutAria(id: string): string | undefined {
  followShortcuts()
  return ariaKeyshortcuts(id)
}
