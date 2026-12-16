import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { createSignal, onSettled, Show } from 'solid-js'

/**
 * The toast region for a page that stands alone (sign-in, password reset, account deletion):
 * the workspace shell mounts its own, and these pages show their feedback as toasts too. It
 * mounts after hydration, since the server renders no toasts.
 */
export function PageToaster() {
  const [mounted, setMounted] = createSignal(false)
  onSettled(() => {
    setMounted(true)
  })
  return (
    <Show when={mounted()}>
      <Toaster position="bottom-right" />
    </Show>
  )
}
