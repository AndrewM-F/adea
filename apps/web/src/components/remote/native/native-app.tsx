import type { JSX } from '@solidjs/web'
import { useRouter } from '@tanstack/solid-router'
import { onSettled, Show } from 'solid-js'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'

import { watchInstallPrompt } from '../../../lib/install'
import { watchNativeApp } from '../../../lib/native/bridge'
import { nativeShell } from '../../../lib/native/shell'

/**
 * Joins Octy to what holds it: the installed app's links and back button, or a browser's install
 * offer. An app too old for this web client asks for an update instead of showing controls that
 * would fail.
 */
export function NativeApp(props: { children: JSX.Element }) {
  const router = useRouter()
  onSettled(watchInstallPrompt)
  onSettled(() =>
    watchNativeApp({
      open: (path) => void router.navigate({ href: path }),
      back: () => router.history.back(),
      pathname: () => router.state.location.pathname,
    })
  )
  return (
    <Show when={nativeShell()?.supported !== false} fallback={<UpdateApp />}>
      {props.children}
    </Show>
  )
}

function UpdateApp() {
  return (
    <main class="bg-background flex min-h-dvh flex-col items-center justify-center pt-safe pb-safe">
      <EmptyState
        title="Update Octy"
        detail="This version of the app no longer works. Install the latest one to continue."
      />
    </main>
  )
}
