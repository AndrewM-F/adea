// Registration entry and composition root for the #422 browser/device
// runtime.
//
// `createChannelAuthority` gates every command; this module registers the
// browser and device providers onto it so `dev.browser.*` / `dev.device.*`
// operations dispatch through the M10 execute path. Stream grants for
// `browser-frames-v1` / `device-frames-v1` are minted by the channel
// authority against the CALLER'S authenticated channel identity — a grant is
// bound to its channel, scope, resource, and generation, is single-use at
// attach, and expires (never minted for a stream no handler can serve: the
// gateway closes typed-`incompatible` until a frame engine is installed via
// `attachFrameHandler`).
//
// Engine seams: browser lane engines (Bun.WebView / CDP) and the device
// engine (simctl/adb/emulator host tooling) install through
// `attachBrowserEngine` / `setDeviceEngine`; without a browser engine the
// live-target operations return typed `capability_unavailable`. The device
// engine defaults to the real host implementation — its absence is a genuine
// toolchain absence, not omitted wiring.
import type {
  DevCommand,
  DevOperation,
  DeviceCapabilityReport,
} from '../../../../../../packages/types/src/dev-runtime'
import { homedir } from 'node:os'

import { createDeviceSessionRegistry, type VerifiedInventory } from '../devices/device-sessions'
import { createBunDeviceRunner, createHostDeviceEngine, type DeviceEngine } from '../devices/engine'
import {
  ADB_DEVICES_ARGV,
  adbAvdNameArgv,
  avdNameFrom,
  buildDeviceCapabilityReport,
  parseAdbDevices,
  parseAvdList,
  parseSimctlDevicesJson,
  SIMCTL_LIST_ARGV,
  simulatorDisplayNames,
  type DeviceToolProbe,
} from '../devices/inventory'
import { createDeviceProviders, deviceProviderError } from '../devices/providers'
import type { ChannelAuthority, ChannelIdentity } from '../channel/authority'
import type { ChannelGateway, StreamProvider } from '../channel/server'
import { createCookieImportService } from './cookie-import'
import {
  countCookieDomains,
  detectCookieSources,
  readCookieSource,
  type SecretServiceReader,
  type KeychainSecretReader,
} from './cookie-sources'
import {
  CHROMIUM_LANE_KEYCHAIN_SERVICE,
  CHROMIUM_LANE_KINDS,
  createChromiumLaneCookieStore,
  createSessionCookieHold,
} from './lane-cookie-store'
import {
  basicLaneCipher,
  powershellDpapi,
  windowsLaneCipher,
  type Dpapi,
} from './lane-cookie-cipher'
import { createBrowserLaneRegistry, type LaneKind } from './lane-registry'
import { evaluateNavigation, type AdeaOwnedService } from './navigation-policy'
import { createPortInventory } from './port-inventory'
import {
  browserProviderError,
  createBrowserProviders,
  DevCommandProviderError,
  type BrowserProvidersInput,
  type LaneEngine,
} from './providers'
import { createScreenshotStore, type ScreenshotStore } from './screenshots'
import { browserLaneProfileDirectory, createBunWebViewLaneEngine } from './engine'

export type BrowserDeviceRuntimeInput = Readonly<{
  authority: ChannelAuthority
  gateway?: ChannelGateway
  /** Loopback services proven Adea-owned (launch/session metadata). */
  ownedServices?: () => readonly AdeaOwnedService[]
  /** Servers running in one session's terminals, observed now (see `createBrowserProviders`). */
  sessionServices?: BrowserProvidersInput['sessionServices']
  /** Where a Sandbox session's `localhost` address opens on this computer. */
  sessionAddress?: BrowserProvidersInput['sessionAddress']
  /** Runs the optional loopback listener scan; failures are non-fatal. */
  runLsof?: () => Promise<string>
  /** DNS resolution for the navigation policy's rebinding check. */
  resolveDns?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>
  /** Runtime-node scope projection for the local shell (single node). */
  scope?: { accountId: string; workspaceId: string; runtimeNodeId: string }
  /** Overrides the host device engine (tests inject scripted runners). */
  deviceEngine?: DeviceEngine
  /** Overrides the live browser engine (tests inject a deterministic seam). */
  browserEngine?: LaneEngine
  /**
   * Overrides the WebView backend availability probe for the default browser
   * engine (tests script the engine-less host); ignored when
   * `browserEngine` is injected.
   */
  webViewBackendProbe?: () => boolean
  /** Owner-only data root for persistent browser profiles. */
  dataDir?: string
  /** The shell's open-files dialog, for a lane page's file input (engine.ts). */
  pickFiles?: (request: Readonly<{ multiple: boolean }>) => Promise<readonly string[]>
  /**
   * Cookie import (#610) overrides. The seam is always composed — the lane
   * engine is Chromium-backed, so every lane profile is a store this can write
   * — and these only exist to point it at another browser's profile (a test's
   * scripted Keychain, a lane hosted by a vendor browser).
   */
  cookieImport?: Readonly<{
    /** Keychain item the target profile's values are encrypted with. */
    keychainService?: string
    /** Lane kinds whose profile is a Chromium cookie store. */
    laneKinds?: readonly LaneKind[]
  }>
  /** Home directory the cookie-source detection scans (#610). */
  cookieSourceHomeDir?: () => string
  /**
   * The platform whose browser layout and key stores cookie import uses: detection, the source
   * key and the lane profile's cipher. Defaults to this host's; tests pin one.
   */
  cookiePlatform?: NodeJS.Platform
  /** Keychain read for the Chromium family (tests script it). */
  keychainSecret?: KeychainSecretReader
  /** Secret Service read for a Linux Chromium source (tests script it). */
  secretService?: SecretServiceReader
  /** DPAPI for a Windows lane profile's key (tests script it). */
  dpapi?: Dpapi
}>

/** How long one read of the device tools answers for. */
const DEVICE_INVENTORY_FRESH_MS = 3_000

async function runDeviceProbe(argv: string[]): Promise<DeviceToolProbe> {
  try {
    // Without `env`, Bun looks the tool up on the PATH the app started with.
    const process = Bun.spawn(argv, { env: Bun.env, stdout: 'pipe', stderr: 'ignore' })
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const exitCodePromise = Promise.race([
        process.exited,
        new Promise<null>((resolve) => {
          timeout = setTimeout(() => {
            process.kill()
            resolve(null)
          }, 2_000)
        }),
      ])
      const [stdout, exitCode] = await Promise.all([
        new Response(process.stdout).text(),
        exitCodePromise,
      ])
      return exitCode === 0 ? { status: 'ok', stdout } : { status: 'failed', stdout }
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  } catch {
    return { status: 'missing', stdout: '' }
  }
}

const unavailableStream = (session: { close: (code: 'incompatible', reason?: string) => void }) =>
  session.close('incompatible', 'device frame engine unavailable')

const LOCAL_SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000000',
  workspaceId: '00000000-0000-4000-8000-000000000000',
  runtimeNodeId: '00000000-0000-4000-8000-000000000000',
} as const

type StreamProtocol = 'browser-frames-v1' | 'device-frames-v1'
type LiveBrowserEngine = LaneEngine & {
  attachStream?: (session: Parameters<StreamProvider>[0]) => void
}

export function registerBrowserDeviceRuntime(input: BrowserDeviceRuntimeInput) {
  const lanes = createBrowserLaneRegistry()
  const cookies = createCookieImportService()
  const sessionCookies = createSessionCookieHold()
  const screenshots: ScreenshotStore = createScreenshotStore({
    scope: input.scope ?? LOCAL_SCOPE,
  })
  const ports = createPortInventory({
    scope: input.scope ?? LOCAL_SCOPE,
    runLsof: input.runLsof ?? (() => Promise.reject(new Error('lsof unavailable'))),
    ownedServices: () =>
      (input.ownedServices?.() ?? []).map((service) => ({
        port: service.port,
        processRecordId: service.ownerId,
        ownerId: service.ownerId,
        ...(service.runtimeSessionId ? { runtimeSessionId: service.runtimeSessionId } : {}),
      })),
    previewForPort: ({ port, runtimeSessionId }) => {
      if (!runtimeSessionId) return undefined
      const lane = lanes.list({
        scope: input.scope ?? LOCAL_SCOPE,
        runtimeSessionId,
        kind: 'task_owned',
        state: 'ready',
      }).items[0]
      if (!lane) return undefined
      return {
        browserLaneId: lane.id,
        url: `http://127.0.0.1:${port}/`,
      }
    },
  })

  const deviceEngine: DeviceEngine =
    input.deviceEngine ?? createHostDeviceEngine(createBunDeviceRunner())
  const deviceSessions = createDeviceSessionRegistry({
    // The stop command asks the engine itself, right before it shuts a device down.
    probeProcess: () => true,
  })

  // Inventory probing: real host tooling where installed, parsed into
  // verified inventory items. Each refresh where the observed membership
  // changed bumps a generation so device start binds to verified facts.
  let verifiedInventory: {
    ios?: VerifiedInventory
    android?: VerifiedInventory
  } = {}
  let deviceCapabilityReport: DeviceCapabilityReport
  let inventoryGeneration = 0
  let inventorySignature = ''
  /** Running emulators of an AVD in the list: that row stands for them, running or not. */
  const listedEmulators = async (adb: string, avds: string): Promise<ReadonlySet<string>> => {
    const names = new Set(parseAvdList(avds))
    const running = parseAdbDevices(adb).filter((device) => device.isEmulator)
    const listed = await Promise.all(
      running.map(async ({ serial }) => {
        const named = await runDeviceProbe(['adb', ...adbAvdNameArgv(serial)])
        return names.has(avdNameFrom(named.stdout)) ? [serial] : []
      })
    )
    return new Set(listed.flat())
  }
  const refreshInventory = async () => {
    const observedAt = new Date().toISOString()
    const [simctl, adb, avds] = await Promise.all([
      runDeviceProbe(['xcrun', ...SIMCTL_LIST_ARGV]),
      runDeviceProbe(['adb', ...ADB_DEVICES_ARGV]),
      runDeviceProbe(['emulator', '-list-avds']),
    ])
    deviceCapabilityReport = buildDeviceCapabilityReport(
      { ios: simctl, androidAdb: adb, androidEmulator: avds },
      observedAt
    )
    const iosAvailable =
      deviceCapabilityReport.items.find((row) => row.platform === 'ios')?.state === 'available'
    const androidAvailable =
      deviceCapabilityReport.items.find((row) => row.platform === 'android')?.state === 'available'
    const listed = androidAvailable ? await listedEmulators(adb.stdout, avds.stdout) : undefined
    const simulators = iosAvailable ? parseSimctlDevicesJson(simctl.stdout) : []
    const simulatorNames = simulatorDisplayNames(simulators)
    const iosItems = simulators.map((device) => ({
      id: device.udid,
      kind: 'ios_simulator' as const,
      name: simulatorNames.get(device.udid) ?? device.name,
      platform: 'ios' as const,
      state: device.isAvailable === false ? ('offline' as const) : ('available' as const),
      generation: 0,
      observedAt,
    }))
    const androidItems = [
      ...(androidAvailable ? parseAdbDevices(adb.stdout) : [])
        .filter((device) => !listed?.has(device.serial))
        .map((device) => ({
          id: device.serial,
          kind: device.isEmulator ? ('android_emulator' as const) : ('physical' as const),
          name: device.model ?? device.serial,
          platform: 'android' as const,
          state: device.state === 'device' ? ('available' as const) : ('offline' as const),
          generation: 0,
          observedAt,
        })),
      ...(androidAvailable ? parseAvdList(avds.stdout) : []).map((name) => ({
        id: name,
        kind: 'android_emulator' as const,
        name,
        platform: 'android' as const,
        state: 'available' as const,
        generation: 0,
        observedAt,
      })),
    ]
    const items = [...iosItems, ...androidItems]
    const signature = JSON.stringify(items.map((item) => [item.id, item.state]))
    if (signature !== inventorySignature) inventoryGeneration += 1
    inventorySignature = signature
    const generated = items.map((item) => ({
      ...item,
      generation: inventoryGeneration,
    }))
    deviceSessions.setInventory(generated)
    verifiedInventory = {
      ...(iosItems.length
        ? {
            ios: {
              items: generated.filter((i) => i.platform === 'ios'),
              observedAt,
            },
          }
        : {}),
      ...(androidItems.length
        ? {
            android: {
              items: generated.filter((i) => i.platform === 'android'),
              observedAt,
            },
          }
        : {}),
    }
  }
  // Read again whenever the devices are asked for: tools, simulators and phones come and go while
  // Adea runs, and the first `simctl` or `adb` call after a boot can outlast the probe. One read
  // serves the list and the capability report, which the pane asks for together.
  let inventoryRead = refreshInventory()
  let inventoryReadAt = Date.now()
  const currentInventory = () => {
    if (Date.now() - inventoryReadAt > DEVICE_INVENTORY_FRESH_MS) {
      inventoryReadAt = Date.now()
      inventoryRead = refreshInventory()
    }
    return inventoryRead
  }

  // Attach/input mint stream grants through the channel authority against
  // the caller's authenticated identity: bound to the channel, scope,
  // resource generation, single-use at attach, and expiring.
  const mintGrant =
    (protocol: StreamProtocol) =>
    (req: {
      identity: ChannelIdentity
      scope: DevCommand['scope']
      resource: { kind: string; id: string; generation: number }
      direction: 'read' | 'write'
      fromSequence?: string
      maxFrameBytes?: number
    }) =>
      input.authority.mintStreamGrant({
        identity: req.identity,
        protocol,
        scope: req.scope,
        resource: req.resource,
        direction: req.direction,
        fromSequence: req.fromSequence,
        maxFrameBytes: req.maxFrameBytes,
      })

  const cookiePlatform = input.cookiePlatform ?? process.platform
  const sourceDeps = {
    ...(input.keychainSecret ? { keychainSecret: input.keychainSecret } : {}),
    ...(input.secretService ? { secretService: input.secretService } : {}),
  }
  /** The lane profile's cipher on this platform: Keychain, basic password store, or DPAPI. */
  const laneCipher = (profileDirectory: string) => {
    if (cookiePlatform === 'linux') return () => basicLaneCipher()
    if (cookiePlatform === 'win32')
      return () => windowsLaneCipher(profileDirectory, input.dpapi ?? powershellDpapi)
    return undefined
  }

  /** An installed source by its `<kind>:<profile>` id; a stale id is a typed refusal. */
  const installedCookieSource = (sourceProfileId: string) => {
    const home = (input.cookieSourceHomeDir ?? homedir)()
    const source = detectCookieSources(home, {
      platform: cookiePlatform,
      env: input.cookieSourceHomeDir ? {} : process.env,
    }).find((candidate) => candidate.id === sourceProfileId)
    if (!source)
      throw new DevCommandProviderError(
        'invalid_state',
        'no installed browser profile matches that cookie source'
      )
    return source
  }

  const browser = createBrowserProviders({
    lanes,
    resolveDns: input.resolveDns ?? (async () => []),
    ownedServices: input.ownedServices ?? (() => []),
    ...(input.sessionServices ? { sessionServices: input.sessionServices } : {}),
    ...(input.sessionAddress ? { sessionAddress: input.sessionAddress } : {}),
    screenshotRecorder: screenshots,
    mintStreamGrant: mintGrant('browser-frames-v1'),
    ...(input.cookieSourceHomeDir ? { cookieSourceHomeDir: input.cookieSourceHomeDir } : {}),
    cookieSourcePlatform: cookiePlatform,
    ...(input.keychainSecret ? { keychainSecret: input.keychainSecret } : {}),
    cookieImport: {
      service: cookies,
      readSource: async (sourceProfileId, domains) => {
        const source = installedCookieSource(sourceProfileId)
        const result = await readCookieSource(source, sourceDeps, domains)
        // A typed refusal is the answer, never an empty list: the plan must
        // fail as `cookie_import_failed`, not stage zero rows.
        if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
        return result.cookies
      },
      sourceDomains: (sourceProfileId) => {
        const result = countCookieDomains(installedCookieSource(sourceProfileId))
        if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
        return result.domains
      },
      targetStore: (lane) => {
        const kinds = input.cookieImport?.laneKinds ?? CHROMIUM_LANE_KINDS
        if (!kinds.includes(lane.kind))
          throw new DevCommandProviderError(
            'capability_unavailable',
            `a ${lane.kind} lane is not backed by a Chromium cookie store`,
            true
          )
        const profileDirectory = browserLaneProfileDirectory(lane, input.dataDir)
        const cipher = laneCipher(profileDirectory)
        return sessionCookies.store(
          profileDirectory,
          createChromiumLaneCookieStore({
            profileDirectory,
            keychainService: input.cookieImport?.keychainService ?? CHROMIUM_LANE_KEYCHAIN_SERVICE,
            ...(input.keychainSecret ? { keychainSecret: input.keychainSecret } : {}),
            ...(cipher ? { cipher } : {}),
          })
        )
      },
      assertTargetIdle: (lane) => {
        // Asked only when no browser of the engine's runs the lane: one that does takes the
        // cookies itself, since rows written into the file it holds open are lost.
        const state = lanes.get(lane.id).state
        if (
          state !== 'provisioning' &&
          state !== 'suspended' &&
          state !== 'closed' &&
          state !== 'crashed'
        )
          throw new DevCommandProviderError(
            'invalid_state',
            `close the browser lane before importing cookies (lane is ${state})`,
            true
          )
      },
    },
  })
  const browserEngine: LiveBrowserEngine =
    input.browserEngine ??
    createBunWebViewLaneEngine({
      ...(input.dataDir ? { dataDir: input.dataDir } : {}),
      ...(input.webViewBackendProbe ? { webViewBackendProbe: input.webViewBackendProbe } : {}),
      ...(input.pickFiles ? { pickFiles: input.pickFiles } : {}),
      startCookies: (lane) => sessionCookies.take(browserLaneProfileDirectory(lane, input.dataDir)),
      laneLookup: (laneId) => {
        try {
          return lanes.get(laneId)
        } catch {
          return undefined
        }
      },
      laneGeneration: (laneId) => {
        try {
          return lanes.get(laneId).generation
        } catch {
          return undefined
        }
      },
      onDiagnostic: (laneId, diagnostic) => {
        const report = browser.diagnosticsFor(laneId)
        if (diagnostic.category === 'console') report.console(diagnostic.level, diagnostic.message)
        else if (diagnostic.category === 'network')
          report.network(diagnostic.level, diagnostic.message)
        else if (diagnostic.category === 'policy') report.policy(diagnostic.message)
        else report.crash(diagnostic.message)
      },
      // An idle lane's Chrome is closed; the lane rests as suspended and opens its page again,
      // through the provider's navigation gate, when it is next used.
      onIdleSuspend: (laneId) => {
        try {
          lanes.markResting(laneId)
        } catch {
          // The lane closed meanwhile.
        }
      },
      onIdleResume: (laneId) => {
        try {
          lanes.markAwake(laneId)
        } catch {
          // The lane closed meanwhile.
        }
      },
      restoreNavigation: (lane, url) => browser.restoreNavigation(lane.id, url),
      onEscape: (laneId) => {
        try {
          const lane = lanes.get(laneId)
          if (lane.automationOwner === 'human_takeover') {
            const released = lanes.release(laneId, lane.generation)
            browserEngine.generationChanged?.(released.id, released.generation)
          }
        } catch {
          // Escape is a best-effort release path for a lane that may have
          // closed between the input event and the registry lookup.
        }
      },
    })
  browser.setEngine(browserEngine)
  input.authority.registerStreamProvider('browser-frames-v1')
  input.authority.registerStreamProvider('device-frames-v1')
  const devices = createDeviceProviders({
    sessions: deviceSessions,
    verifiedInventory: () => verifiedInventory,
    platformCapabilities: async () => {
      await currentInventory()
      return deviceCapabilityReport
    },
    iosInputHint: 'simctl exposes no tap; a future automation helper may add it',
    engine: deviceEngine,
    screenshotRecorder: screenshots,
    mintStreamGrant: mintGrant('device-frames-v1'),
  })
  if (input.gateway) {
    // Browser frames are published by the real WebView/CDP engine. Device
    // frames remain typed-unavailable until a host device capture engine is
    // installed; the grant authority refuses unsupported protocols.
    input.gateway.registerStreamHandler('browser-frames-v1', (session) => {
      browserEngine.attachStream?.(session)
    })
    input.gateway.registerStreamHandler('device-frames-v1', unavailableStream)
  }

  function register(
    providers: Partial<
      Record<
        string,
        (command: DevCommand, identity?: ChannelIdentity) => unknown | Promise<unknown>
      >
    >,
    mapError: (error: unknown) => Error
  ): number {
    let count = 0
    for (const [operation, handler] of Object.entries(providers)) {
      if (!handler) continue
      input.authority.registerCommandProvider(
        operation as DevOperation,
        async (command: DevCommand, identity) => {
          try {
            return await handler(command, identity)
          } catch (error) {
            throw mapError(error)
          }
        }
      )
      count += 1
    }
    return count
  }

  const browserCount = register(browser.providers, browserProviderError)
  const listDevices = devices.providers['dev.device.list']
  const deviceCount = register(
    {
      ...devices.providers,
      'dev.device.list': async (command, identity) => {
        await currentInventory()
        return listDevices?.(command, identity)
      },
    },
    deviceProviderError
  )

  // Reclaim expired captures even when the store is idle, but only for this runtime's lifetime.
  let screenshotSweep: ReturnType<typeof setInterval> | undefined = setInterval(
    () => screenshots.sweep(),
    60_000
  )
  screenshotSweep.unref?.()

  return {
    dispose() {
      if (screenshotSweep === undefined) return
      clearInterval(screenshotSweep)
      screenshotSweep = undefined
    },
    lanes,
    cookies,
    screenshots,
    ports,
    deviceSessions,
    navigation: evaluateNavigation,
    diagnosticsFor: browser.diagnosticsFor,
    closeSession: browser.closeSession,
    registeredCommandCount: browserCount + deviceCount,
    /** Composition seam: installs (or clears) the live browser lane engine. */
    attachBrowserEngine(engine: LaneEngine | undefined): void {
      browser.setEngine(engine)
      if (engine && 'attachStream' in engine) {
        input.gateway?.registerStreamHandler('browser-frames-v1', (session) => {
          ;(engine as LiveBrowserEngine).attachStream?.(session)
        })
      }
    },
    /** Composition seam: swaps the device engine (host tooling by default). */
    setDeviceEngine(engine: DeviceEngine | undefined): void {
      devices.setEngine(engine)
    },
    /**
     * Composition seam: a frame engine takes over a frames stream (bounded
     * screencast publication, gesture intake). Registering replaces the
     * typed-unavailable close for that protocol.
     */
    attachFrameHandler(
      protocol: StreamProtocol,
      handler: Parameters<ChannelGateway['registerStreamHandler']>[1]
    ): void {
      input.gateway?.registerStreamHandler(protocol, handler)
    },
    /** Re-probes host device inventory (launch metadata refresh). */
    refreshDevices: refreshInventory,
    deviceEngine,
  }
}

export type BrowserDeviceRuntime = ReturnType<typeof registerBrowserDeviceRuntime>
