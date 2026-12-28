// Why this computer's Pi host is not serving, in words.

type ErrorLike = Readonly<{ code?: unknown; status?: unknown }>

export function errorFields(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error as ErrorLike) : {}
}

/** By the status the desktop names (`PiDeviceStatus`): what the person can do something about. */
const PROBLEMS: Readonly<Record<string, string>> = {
  no_bundle: 'This build has no Pi host.',
  host_owner_record_malformed: 'Its data is damaged and needs repair before it can start.',
  insecure_cloud: 'It will not connect to an insecure server.',
  credential_store_unavailable:
    'It can’t open the Keychain. Unlock it, then turn this off and on again.',
  pairing_update_required: 'Update ADEA to start it.',
}

/**
 * Linux and Windows have no Keychain, and ADEA reads their keyring only as it starts: unlocking it
 * helps the next launch only.
 */
const KEYRING = 'ADEA can’t open your system keyring. Unlock it, then restart ADEA.'

export function piHostProblem(status: string | undefined): string | undefined {
  if (
    status === 'credential_store_unavailable' &&
    typeof navigator !== 'undefined' &&
    /linux|win/i.test(navigator.platform)
  )
    return KEYRING
  return status === undefined ? undefined : PROBLEMS[status]
}
