// Keeps the developer app and its Pi host (Octy) a matching pair while the runner lives: every shell
// start stages the host the checkout pins now, not the one it pinned when the runner started.
import type { LiveRunResult } from './live-workspace.ts'

const PIN_FILE = 'apps/desktop/shell/src/pi-device/pi-host-pin.json'

/** Tells the shell where the runner staged the pinned Pi host, for a build with no bundle layout. */
export const STAGED_PI_HOST_VARIABLE = 'ADEA_LIVE_PI_HOST_BUNDLE'

const OVERRIDE_VARIABLES = [
  'ADEA_PI_HOST_BUNDLE',
  'ADEA_PI_HOST_BUNDLE_SHA256',
  'ADEA_PI_HOST_BUNDLE_OCTY_MACHINES',
  'ADEA_PI_HOST_BUNDLE_ENGINE_SWITCH',
] as const

/**
 * Whether ADEA_PI_HOST_BUNDLE names a release this repository pins or once pinned. A launcher that
 * fetches the pinned host itself sets it once, and the running app would keep that release however
 * far a pull moves the pin. A digest the pin never held is a developer's own build and is kept.
 */
export function isPinnedPiHostOverride(input: {
  environment: Readonly<Record<string, string | undefined>>
  run: (command: string, args: readonly string[], cwd: string) => LiveRunResult
  checkout: string
}): boolean {
  const sha256 = input.environment.ADEA_PI_HOST_BUNDLE_SHA256
  if (!input.environment.ADEA_PI_HOST_BUNDLE || !sha256 || !/^[0-9a-f]{64}$/.test(sha256))
    return false
  const found = input.run(
    'git',
    ['log', '-1', '--format=%H', `-S${sha256}`, '--', PIN_FILE],
    input.checkout
  )
  return found.status === 0 && /^[0-9a-f]{40,64}$/m.test(found.output)
}

/** The shell's environment without a Pi host override. */
export function withoutPiHostOverride(
  environment: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> {
  const kept = { ...environment }
  for (const name of OVERRIDE_VARIABLES) delete kept[name]
  return kept
}

type RunningShell = { exitCode: number | null; signalCode: NodeJS.Signals | null }

const running = (shell: RunningShell) => shell.exitCode === null && shell.signalCode === null
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Restarts the shell onto the Pi host the checkout pins, one restart at a time. The bundle is
 * fetched while the old shell still runs. If that fails, a running shell is left alone with the host
 * it has; one that already exited starts again without Octy, since an app never runs a host other
 * than the one it pins.
 */
export function createPiHostRestart<Shell extends RunningShell>(input: {
  prefetch: () => Promise<unknown>
  stage: () => Promise<unknown>
  restart: (shell: Shell, afterDrain: () => Promise<void>) => Promise<void>
  log: (line: string) => void
}): (shell: Shell) => Promise<void> {
  const { prefetch, stage, restart, log } = input
  let inFlight: Promise<void> | undefined
  const once = async (shell: Shell): Promise<void> => {
    if (running(shell)) {
      try {
        await prefetch()
      } catch (error) {
        if (running(shell)) {
          log(
            `desktop live: the pinned Octy host could not be fetched (${reason(error)}); the running app keeps the host it has and was not restarted`
          )
          return
        }
      }
    }
    await restart(shell, async () => {
      try {
        await stage()
      } catch (error) {
        log(
          `desktop live: the pinned Octy host could not be staged (${reason(error)}); starting without Octy until a restart can fetch it`
        )
      }
    })
  }
  return (shell) =>
    (inFlight ??= once(shell).finally(() => {
      inFlight = undefined
    }))
}
