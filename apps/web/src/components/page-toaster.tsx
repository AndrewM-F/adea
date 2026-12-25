import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { createSignal, onSettled, Show } from 'solid-js'

/**
 * The toast region for a page that stands alone (sign-in, password reset, account deletion):
 * the workspace shell mounts its own, and these pages show their feedback as toasts too. It
 * mounts after hydration, since the server renders no toasts. On a phone the stack sits at the
 * top: at the bottom it covers the form's submit button, and the on-screen keyboard covers it.
 */
export function PageToaster() {
  const [mounted, setMounted] = createSignal(false)
  onSettled(() => {
    setMounted(true)
  })
  return (
    <Show when={mounted()}>
      <Toaster position="bottom-right" class="max-sm:top-0 max-sm:bottom-auto" />
    </Show>
  )
}
