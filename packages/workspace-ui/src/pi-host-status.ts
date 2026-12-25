// Why this machine's Pi host is not serving, read from the desktop's refusal. Kept apart from the
// Providers settings model so the Lead chat's model menu can say it without pulling that pane in.

type ErrorLike = Readonly<{ code?: unknown; status?: unknown; reason?: unknown }>

export function errorFields(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error as ErrorLike) : {}
}

/**
 * Why this machine's Pi host is not serving, by the status the desktop names (`PiDeviceStatus`).
 * The keys live in its vault, so they cannot be listed or changed until it serves. `start` is
 * whether the Start button can help; the reasons without it need the person or a new build.
 */
const PI_HOST_REASONS: Readonly<Record<string, Readonly<{ text: string; start: boolean }>>> = {
  host_starting: { text: 'Pi host is starting.', start: false },
  disabled: {
    text: 'Octy is off on this computer. Turn it on in Settings › Machines › Octy.',
    start: false,
  },
  no_bundle: { text: 'This build has no Pi host, so keys cannot be stored here.', start: false },
  host_owner_record_malformed: {
    text: "Pi host's data is damaged and needs repair before it can start.",
    start: false,
  },
  insecure_cloud: { text: 'Pi host will not connect to an insecure server.', start: false },
  credential_store_unavailable: {
    text: "Pi host can't open the Keychain. Unlock it, then start the host.",
    start: true,
  },
  pairing_update_required: { text: 'Update ADEA to start the Pi host.', start: false },
  host_other_workspace: { text: 'Pi host is serving another workspace.', start: true },
}

/**
 * Linux and Windows have no Keychain, and ADEA reads their keyring only as it starts: unlocking it
 * helps the next launch, and Start here cannot.
 */
const SYSTEM_KEYRING_UNAVAILABLE = Object.freeze({
  text: "ADEA can't open your system keyring. Unlock it, then restart ADEA.",
  start: false,
})

function namedReason(reason: string): Readonly<{ text: string; start: boolean }> | undefined {
  if (
    reason === 'credential_store_unavailable' &&
    typeof navigator !== 'undefined' &&
    /linux|win/i.test(navigator.platform)
  )
    return SYSTEM_KEYRING_UNAVAILABLE
  return PI_HOST_REASONS[reason]
}

const PI_HOST_STOPPED = Object.freeze({ text: "Pi host isn't running.", start: true })

/** The host's refusal, or undefined when the error is not one. */
export function piHostReason(
  error: unknown
): Readonly<{ text: string; start: boolean }> | undefined {
  const { code, reason } = errorFields(error)
  if (code !== 'pi_device_unavailable') return undefined
  return (typeof reason === 'string' ? namedReason(reason) : undefined) ?? PI_HOST_STOPPED
}

/**
 * Why this computer's Pi host did not answer a call, in words, or undefined when the error is not
 * that. The keys read names the host's status; a model call through the desktop only learns that
 * nothing served it (`local_agent_unavailable`, as the error's code or, from the bridge, its
 * message).
 */
export function piHostUnansweredText(error: unknown): string | undefined {
  const host = piHostReason(error)
  if (host) return host.text
  const { code } = errorFields(error)
  const named = typeof code === 'string' ? code : error instanceof Error ? error.message : undefined
  return named === 'local_agent_unavailable' ? PI_HOST_STOPPED.text : undefined
}

/** True when the Pi host is not serving and Start can help. */
export function piHostStartable(error: unknown): boolean {
  return piHostReason(error)?.start === true
}

/** Why the Pi host is not serving, in words, or undefined when the error is not the host's. */
export function piHostDownText(error: unknown): string | undefined {
  return piHostReason(error)?.text
}

/** True while the host is on its way up: worth asking again shortly rather than offering Start. */
export function piHostStarting(error: unknown): boolean {
  const { code, reason } = errorFields(error)
  return code === 'pi_device_unavailable' && reason === 'host_starting'
}

/** The title of the toast a refused Start shows; its description says why. */
export const PI_HOST_START_FAILED = "Couldn't start Pi host"

/**
 * Why Start did not bring the host up, in words, for the toast it shows. The refusal names the
 * host's status when the desktop knows it; anything else still says what to try next.
 */
export function piHostStartFailureText(error: unknown): string {
  const { code, reason, status } = errorFields(error)
  if (code === 'pi_device_unavailable') {
    if (reason === 'host_not_ready') return "It started but didn't become ready. Try again."
    const named = typeof reason === 'string' ? namedReason(reason) : undefined
    return named?.text ?? 'It stopped before it was ready. Try again.'
  }
  if (status === 403) return 'Only a workspace manager can start it.'
  return "ADEA couldn't reach it on this computer. Try again."
}
