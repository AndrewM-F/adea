// M10 #30: the built-in local executable discovery source.
//
// One observation pass over the supported family registry: resolve each
// family's executable (filesystem probe, never a spawn), run the bounded
// version probe, classify native auth from existence-only markers, and emit
// candidates plus classified diagnostics. Every family gets an outcome —
// missing installs become `not_installed` diagnostics instead of silence, so
// partial and empty devices are reported truthfully.
//
// Observing never mutates: this source reads nothing inside auth markers and
// writes nothing outside the caller's own stores.
import { hostFile } from '../../flatpak-host'
import { readdirSync, realpathSync, statSync } from 'node:fs'

import { resolveAcpAdapter } from './acp-adapter'
import { declaredCapabilities, type HarnessFamilySpec } from './families'
import { readHarnessModels, type AcpModelProbe, type ModelListingRunner } from './models'
import {
  compareVersions,
  resolveExecutable,
  spawnVersionProbe,
  type DiscoveryEnv,
  type PathProbe,
  type ResolvedExecutable,
  type VersionProbe,
} from './probe'
import type {
  DiscoveryDiagnostic,
  HarnessCandidate,
  HarnessDiscoverySource,
  HarnessProbeSelection,
  HarnessSourceReport,
} from './types'

export type LocalDiscoverySourceOptions = {
  specs?: readonly HarnessFamilySpec[]
  env?: DiscoveryEnv
  probe?: PathProbe
  versionProbe?: VersionProbe
  driverVersion?: string
  /** Runs a harness's model listing; tests inject a stub, the default spawns the CLI. */
  modelListing?: ModelListingRunner
  /** Opens the ACP session an ACP harness's models are read from; tests inject a stub. */
  acpModelProbe?: AcpModelProbe
  /**
   * Settles once `env` is complete; every scan waits for it. The desktop boot passes its login
   * shell PATH import, so a scan started by a GUI launch sees the PATH a terminal would.
   */
  ready?: () => Promise<unknown>
  /** Whether a macOS Keychain item exists, without reading its secret; tests inject a stub. */
  keychainHas?: (service: string) => Promise<boolean>
  /** Defaults to this process's platform; the Keychain is consulted only on `darwin`. */
  platform?: NodeJS.Platform
}

const LOCAL_EXECUTABLE_DRIVER_ID = 'local-executable'
const LOCAL_EXECUTABLE_DRIVER_VERSION = '1'

type AuthClassification =
  | { state: 'ready' | 'required' | 'unknown'; permissionDenied?: false }
  | { state: 'unknown'; permissionDenied: true }

export function defaultPathProbe(): PathProbe {
  return {
    isRegularFile: (path) => {
      try {
        return statSync(hostFile(path)).isFile()
      } catch (error) {
        // Permission loss is truthfully classified by callers; everything
        // else (missing, not-a-directory) simply reads as absent.
        if ((error as NodeJS.ErrnoException).code === 'EACCES') throw error
        return false
      }
    },
    realPath: (path) => {
      try {
        return realpathSync(hostFile(path))
      } catch {
        return null
      }
    },
    listDirectory: (path) => {
      try {
        return readdirSync(hostFile(path))
      } catch {
        return []
      }
    },
  }
}

/** Asks `security` whether an item exists; without `-w` it prints attributes only, no secret. */
async function defaultKeychainHas(service: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(['/usr/bin/security', 'find-generic-password', '-s', service], {
      stdout: 'ignore',
      stderr: 'ignore',
      stdin: 'ignore',
      timeout: 10_000,
    })
    return (await proc.exited) === 0
  } catch {
    return false
  }
}

export function createLocalExecutableDiscoverySource(
  options: LocalDiscoverySourceOptions = {}
): HarnessDiscoverySource {
  const specs = options.specs ?? []
  const env = options.env ?? {}
  const probe = options.probe ?? defaultPathProbe()
  const versionProbe = options.versionProbe ?? spawnVersionProbe
  const driverVersion = options.driverVersion ?? LOCAL_EXECUTABLE_DRIVER_VERSION

  /**
   * The install as found on disk, without executing it. Authentication and ACP availability are
   * filesystem and Keychain reads, so they are observed; the version and models are not, and the
   * inventory carries the last observation forward for the same executable.
   */
  async function unprobedCandidate(
    spec: HarnessFamilySpec,
    resolved: Extract<ResolvedExecutable, { found: true }>
  ): Promise<HarnessCandidate> {
    const auth = await authStateOf(spec)
    const acpAvailability = acpAvailabilityOf(spec, env, probe)
    return {
      family: spec.family,
      displayName: spec.displayName,
      provenance: 'user_managed',
      executableIdentity: resolved.identity,
      executableLabel: resolved.label,
      protocol: spec.protocol,
      acpAvailability,
      auth,
      health: 'degraded',
      capabilities: declaredCapabilities(spec, acpAvailability),
      sessionOperations: spec.sessionOperations,
      entitlementHints: spec.entitlementHints,
      limitations: spec.limitations,
      models: [],
      unprobed: true,
    }
  }

  /** The auth state a filesystem and Keychain read can show, without running the harness. */
  async function authStateOf(spec: HarnessFamilySpec): Promise<HarnessCandidate['auth']> {
    const auth = classifyAuth(spec, env, probe)
    if (
      auth.state !== 'ready' &&
      !auth.permissionDenied &&
      (options.platform ?? process.platform) === 'darwin' &&
      spec.authKeychainServices?.length
    ) {
      const has = options.keychainHas ?? defaultKeychainHas
      for (const service of spec.authKeychainServices)
        if (await has(service).catch(() => false)) return 'ready'
    }
    return auth.state
  }

  async function discover(request: {
    now: string
    probe?: HarnessProbeSelection
  }): Promise<HarnessSourceReport> {
    // Healthy installs read their models alongside one another, so one slow listing never stacks.
    const candidates: Array<HarnessCandidate | Promise<HarnessCandidate>> = []
    const diagnostics: DiscoveryDiagnostic[] = []
    const selected = request.probe ?? (() => true)
    await options.ready?.().catch(() => undefined)

    for (const spec of specs) {
      const resolved = resolveExecutable({ spec, env, probe })
      if (!resolved.found) {
        diagnostics.push({
          family: spec.family,
          code: 'not_installed',
          message: `no ${spec.displayName} executable found in PATH or known locations`,
          observedAt: request.now,
        })
        continue
      }

      // Executing a CLI is what triggers the OS approval prompt for an install nobody asked about.
      if (!selected(spec.family)) {
        candidates.push(await unprobedCandidate(spec, resolved))
        continue
      }

      const probeResult = await versionProbe(resolved.identity, spec.versionArgv)
      if (!probeResult.ok) {
        diagnostics.push({
          family: spec.family,
          code: probeResult.code,
          message: `${spec.displayName} version probe did not complete (${probeResult.code})`,
          observedAt: request.now,
        })
        // An unprobed install is still reported, never silently dropped:
        // truthfully degraded when the probe failed mechanically, unhealthy
        // when the probe was refused outright.
        candidates.push({
          family: spec.family,
          displayName: spec.displayName,
          provenance: 'user_managed',
          executableIdentity: resolved.identity,
          executableLabel: resolved.label,
          protocol: spec.protocol,
          acpAvailability: 'unavailable',
          auth: 'unknown',
          health: probeResult.code === 'permission_denied' ? 'unhealthy' : 'degraded',
          capabilities: spec.capabilities,
          sessionOperations: spec.sessionOperations,
          entitlementHints: spec.entitlementHints,
          limitations: spec.limitations,
          models: [],
        })
        continue
      }

      const belowMinimum =
        spec.minimumVersion !== undefined &&
        compareVersions(probeResult.version, spec.minimumVersion) < 0
      if (belowMinimum) {
        diagnostics.push({
          family: spec.family,
          code: 'incompatible_version',
          message: `${spec.displayName} ${probeResult.version} is older than the supported minimum`,
          observedAt: request.now,
        })
      }

      let auth = classifyAuth(spec, env, probe)
      if (
        auth.state !== 'ready' &&
        !auth.permissionDenied &&
        (options.platform ?? process.platform) === 'darwin' &&
        spec.authKeychainServices?.length
      ) {
        const has = options.keychainHas ?? defaultKeychainHas
        for (const service of spec.authKeychainServices)
          if (await has(service).catch(() => false)) {
            auth = { state: 'ready' }
            break
          }
      }
      if (auth.permissionDenied) {
        diagnostics.push({
          family: spec.family,
          code: 'permission_denied',
          message: `${spec.displayName} auth markers are not readable by this process`,
          observedAt: request.now,
        })
      }
      const acpAvailability = acpAvailabilityOf(spec, env, probe)
      const candidate: HarnessCandidate = {
        family: spec.family,
        displayName: spec.displayName,
        provenance: 'user_managed',
        executableIdentity: resolved.identity,
        executableLabel: resolved.label,
        protocol: spec.protocol,
        acpAvailability,
        version: probeResult.version,
        auth: auth.state,
        health: 'healthy',
        compatibility: belowMinimum ? 'incompatible' : 'compatible',
        capabilities: declaredCapabilities(spec, acpAvailability),
        sessionOperations: spec.sessionOperations,
        entitlementHints: spec.entitlementHints,
        limitations: spec.limitations,
        models: [],
      }
      // A harness this build cannot drive reports no models: nothing could launch one.
      candidates.push(
        belowMinimum
          ? candidate
          : readHarnessModels({
              source: spec.modelSource,
              executable: resolved.identity,
              version: probeResult.version,
              env,
              run: options.modelListing,
              ...(options.acpModelProbe ? { acpProbe: options.acpModelProbe } : {}),
            }).then((models) => ({ ...candidate, models }))
      )
    }

    return { connections: await Promise.all(candidates), diagnostics }
  }

  return {
    driverId: LOCAL_EXECUTABLE_DRIVER_ID,
    driverVersion,
    transport: 'direct_local',
    discover: ({ now, probe: selection }) =>
      discover({ now, ...(selection ? { probe: selection } : {}) }),
  }
}

/**
 * A harness with its own ACP server is available; one served by a separate adapter is available
 * only while that adapter is installed, and otherwise reads as needing it.
 */
function acpAvailabilityOf(
  spec: HarnessFamilySpec,
  env: DiscoveryEnv,
  probe: PathProbe
): HarnessCandidate['acpAvailability'] {
  if (spec.acpServer === true) return 'available'
  if (!spec.acpAdapter) return 'unavailable'
  const adapter = resolveAcpAdapter({
    adapter: spec.acpAdapter,
    env,
    probe,
    runtime: process.execPath,
  })
  return adapter.found ? 'available' : 'adapter_required'
}

/**
 * Existence-only auth classification; marker contents are never read. Every
 * marker present classifies `ready`, none present `required`, a mixed or
 * unreadable state `unknown`.
 */
function classifyAuth(
  spec: HarnessFamilySpec,
  env: DiscoveryEnv,
  probe: PathProbe
): AuthClassification {
  if (spec.selfManagedAuth === true) return { state: 'ready' }
  if (spec.authAnyOf) return classifyAnyOf(spec.authAnyOf, env, probe)
  if (spec.authMarkers.length === 0) return { state: 'unknown' }
  const home = env.HOME
  if (!home) return { state: 'unknown' }
  let sawAny = false
  let sawMissing = false
  for (const marker of spec.authMarkers) {
    let present: boolean
    try {
      present = probe.isRegularFile(`${home}/${marker}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES')
        return { state: 'unknown', permissionDenied: true }
      present = false
    }
    if (present) sawAny = true
    else sawMissing = true
  }
  if (sawAny && !sawMissing) return { state: 'ready' }
  if (!sawAny) return { state: 'required' }
  return { state: 'unknown' }
}

/** Any one sign-in present classifies `ready`; none `required`. Existence only, as above. */
function classifyAnyOf(
  signals: NonNullable<HarnessFamilySpec['authAnyOf']>,
  env: DiscoveryEnv,
  probe: PathProbe
): AuthClassification {
  if (signals.env.some((name) => (env[name] ?? '').trim() !== '')) return { state: 'ready' }
  const configured = signals.homeEnv ? env[signals.homeEnv]?.trim() : undefined
  const root = configured || env.HOME
  if (!root) return { state: 'unknown' }
  const data = env.XDG_DATA_HOME?.trim() || `${env.HOME ?? root}/.local/share`
  const files = [
    ...signals.files.map((file) => `${root}/${file}`),
    ...(signals.dataFiles ?? []).map((file) => `${data}/${file}`),
  ]
  for (const file of files) {
    try {
      if (probe.isRegularFile(file)) return { state: 'ready' }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES')
        return { state: 'unknown', permissionDenied: true }
    }
  }
  return { state: 'required' }
}
