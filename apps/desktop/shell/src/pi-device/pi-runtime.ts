// What a pi-host bundle's source says of itself, for its pin (scripts/update-pin.ts, under Node, so
// this imports nothing).
const RUNTIME = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/

export function parsePiRuntime(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME.test(value) ? value : undefined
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
