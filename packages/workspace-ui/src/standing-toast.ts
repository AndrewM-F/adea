// A toast for a state that stays true until it changes: a pending approval, a spend alert, a
// dropped connection. It stays up while the state lasts, is replaced when the state's words
// change, and goes when the state clears or the component that shows it goes. The view under
// it keeps its layout, which a bar above the content would not.
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, onCleanup } from 'solid-js'

export type StandingToast = Readonly<{
  tone: 'info' | 'warning' | 'error'
  title: string
  /** A convenience inside the toast; the same step must also be reachable elsewhere. */
  action?: () => JSX.Element
}>

export function createStandingToast(content: () => StandingToast | false | null | undefined): void {
  // Equal words keep the toast that is up instead of showing it again.
  const current = createMemo<StandingToast | undefined>(() => content() || undefined, {
    equals: (previous, next) => previous?.tone === next?.tone && previous?.title === next?.title,
  })
  let shown: number | undefined
  const takeDown = () => {
    if (shown !== undefined) toast.dismiss(shown)
    shown = undefined
  }
  createEffect(current, (next) => {
    takeDown()
    if (!next) return
    shown = toast[next.tone](next.title, {
      persistent: true,
      ...(next.action ? { action: next.action } : {}),
    })
  })
  onCleanup(takeDown)
}
