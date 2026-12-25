// The Pi durable runtime a pi-host bundle embeds, and the newest one that has opened this machine's
// Pi stores. A Pi store records the runtime that last opened each conversation, and a host refuses a
// conversation recorded by a runtime it does not know (`PI_STORED_RUNTIME_IDENTITY_MISMATCH`): Pi
// 1.6 reopens a 1.5.2 store and records 1.6.0, after which a 1.5.2 host cannot reopen it. So an
// update whose pinned host embeds an older runtime than the stores recorded must not be installed
// (update-pi-runtime-guard.ts). No imports: scripts/update-pin.ts runs it under Node.
const RUNTIME = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/

/** A Pi runtime version (`1.6.0`), or undefined for anything else. */
export function parsePiRuntime(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME.test(value) ? value : undefined
}

/** Negative, zero or positive as runtime `a` is older than, equal to or newer than `b`. */
export function comparePiRuntime(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < 3; index += 1)
    if (left[index] !== right[index]) return left[index]! - right[index]!
  return 0
}

/** The runtime a pi-host bundle's source declares (`PI_DURABLE_RUNTIME_VERSION`), if exactly one. */
export function piHostBundleRuntime(source: string): string | undefined {
  const found = new Set(
    [...source.matchAll(/\bPI_DURABLE_RUNTIME_VERSION = "([^"]{1,16})"/g)].map((match) => match[1])
  )
  return found.size === 1 ? parsePiRuntime([...found][0]) : undefined
}

/** Octy's lead profile version a pi-host bundle's source publishes and serves, if exactly one. */
export function piHostBundleLeadProfile(source: string): string | undefined {
  // Read beside Octy's own profile id (`DEVICE_LEAD_PROFILE_PIN`): a bundle holds examples of others.
  const found = new Set(
    [
      ...source.matchAll(
        /\bprofileId: "prf_01K8Z0CTYEAD0000000000000A",\s*profileVersionId: "(pfv_[0-9A-Z]{26})"/g
      ),
    ].map((match) => match[1])
  )
  return found.size === 1 ? [...found][0] : undefined
}
