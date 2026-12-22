// The Pi host (Octy) side of a developer-app pull.
//
// The shell runs only the Pi host its checkout pins (pi-device/pi-host-pin.json), so a pull that
// moves the pin needs the new bundle too. It is fetched and verified before the checkout moves: a
// download that fails stops the pull, and the running app keeps the host it was built with. The
// live runner stages the fetched bundle when it next starts the shell (scripts/desktop/live.ts).
import type { DevPullEnv, DevPullResult, DevPullRun } from './dev-pull'

const PIN_FILE = 'apps/desktop/shell/src/pi-device/pi-host-pin.json'
const PREFETCH_SCRIPT = 'apps/desktop/scripts/prefetch-pi-host.ts'

/** What a pull did about the Pi host: nothing to do, or a verified bundle waiting for a restart. */
export type DevPullPiHost = Readonly<{ release: string; state: 'staged' | 'ready' | 'fetched' }>

function readPin(output: string): { release: string; sha256: string } | undefined {
  try {
    const pin = JSON.parse(output) as { release?: unknown; sha256?: unknown } | null
    return typeof pin?.release === 'string' && typeof pin.sha256 === 'string'
      ? { release: pin.release, sha256: pin.sha256 }
      : undefined
  } catch {
    return undefined
  }
}

/** The script's JSON line; `run` appends stderr, so it need not be the last one. */
function readState(output: string): DevPullPiHost['state'] | undefined {
  return /^\{.*"state":"(staged|ready|fetched)".*\}$/m.exec(output)?.[1] as
    | DevPullPiHost['state']
    | undefined
}

/**
 * `pullLatestMain`'s `beforeMove` step: fetches the Pi host the fetched `origin/main` pins. The
 * result is read back through `piHost` once the pull is over. A build whose developer named a host
 * of their own (ADEA_PI_HOST_BUNDLE) runs that one, and an unpinned main has none to fetch.
 */
export function createPiHostPrefetch(input: {
  run: DevPullRun
  checkout: string
  env: DevPullEnv
}): { beforeMove: () => string | undefined; piHost: () => DevPullPiHost | undefined } {
  const { run, checkout, env } = input
  let piHost: DevPullPiHost | undefined
  return {
    piHost: () => piHost,
    beforeMove: () => {
      if (env.ADEA_PI_HOST_BUNDLE && env.ADEA_PI_HOST_BUNDLE_SHA256) return undefined
      const shown = run('git', ['show', `origin/main:${PIN_FILE}`], checkout)
      const pin = shown.status === 0 ? readPin(shown.output) : undefined
      if (!pin) return undefined
      const fetched = run('bun', [PREFETCH_SCRIPT, JSON.stringify(pin)], checkout)
      const state = fetched.status === 0 ? readState(fetched.output) : undefined
      if (!state) {
        const reason = fetched.output.trim().split('\n').at(-1) || 'no answer'
        return `Could not fetch the Octy host ${pin.release} that origin/main needs, so nothing was updated; this app keeps running with the host it has. ${reason}`
      }
      piHost = { release: pin.release, state }
      return undefined
    },
  }
}

/** The pull's answer, saying so when a new host waits for a restart that nothing else schedules. */
export function withPiHostNote<T extends DevPullResult>(
  result: T,
  piHost: DevPullPiHost | undefined,
  restarts: boolean
): T {
  if (!result.ok || !piHost || piHost.state === 'staged' || restarts) return result
  return {
    ...result,
    message:
      `${result.message ?? ''} The Octy host ${piHost.release} is ready; it starts with the next shell restart (adea-dev restart --shell).`.trim(),
  }
}
