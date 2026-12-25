import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'

/**
 * Runs an action whose button is disabled until it ends, such as New terminal over a pane. The
 * button gets the keyboard back (`fallback` when it stays disabled), unless the terminal took it.
 */
export async function keepingFocus(
  action: () => Promise<unknown>,
  fallback?: () => HTMLElement | undefined
): Promise<void> {
  const restoreFocus = keepFocus(fallback)
  await action()
  restoreFocus()
}
