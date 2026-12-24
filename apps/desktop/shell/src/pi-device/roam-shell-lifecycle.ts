// The package owner supplies a verified release and the shell composes its
// selected desktop host. The product attaches the drain to its one exit owner.
import { installShellExit, stopDesktopOwnedProcesses, type ShellExitOptions } from '../shell-exit'
import type { createDesktopRoamHost } from './roam-desktop-host'

type Owner = Pick<
  NonNullable<ReturnType<typeof createDesktopRoamHost>>,
  'start' | 'quit' | 'dispose'
>

/** @public The selected owner, never a second supervisor or a runtime resolver.
 * Startup is a one-shot result, not a live host binding. The existing owner
 * remains responsible for every selection and generation observation. */
export function createRoamShellLifecycle(owner?: Owner) {
  let startup: Promise<boolean> | undefined
  let attempted = false
  let stopping = false
  let shutdown: Promise<boolean> | undefined

  const start = (): Promise<boolean> => {
    if (!owner || stopping) return Promise.resolve(false)
    startup ??= Promise.resolve()
      .then(async () => {
        if (stopping) return false
        attempted = true
        return (await owner.start()) !== undefined
      })
      .catch(() => false)
    return startup.then((started) => started && !stopping)
  }

  const drain = (): Promise<boolean> => {
    stopping = true
    shutdown ??= (async () => {
      if (!owner) return true
      try {
        // The selected owner rejects overlapping lifecycle calls. Wait for
        // the in-flight startup, even a failed one, before asking it to quit.
        await startup
        return !attempted || (await owner.quit())
      } finally {
        // No implicit restart or stop retry even on an unconfirmed quit.
        owner.dispose()
      }
    })().catch(() => false)
    return shutdown
  }

  return { start, drain }
}

/** @public Isolated qualification fixture using the product's existing exit handler. */
export function installRoamShellLifecycle(options: {
  owner?: Owner
  shellExit: Omit<ShellExitOptions, 'stopOwned'>
  stopCortana: () => void
  stopVoice?: () => Promise<unknown>
  onDrain: (confirmed: boolean) => void
}) {
  const lifecycle = createRoamShellLifecycle(options.owner)
  installShellExit({
    ...options.shellExit,
    stopOwned: () =>
      stopDesktopOwnedProcesses(
        options.stopCortana,
        async () => options.onDrain(await lifecycle.drain()),
        async () => options.stopVoice?.()
      ),
  })

  // The canonical exit handler retains its bounded drain. No onDrain result
  // before that handler's timeout means shutdown was not confirmed.
  return lifecycle
}
