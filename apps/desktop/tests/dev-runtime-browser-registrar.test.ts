// Production registrar composition: the shell can instantiate the browser/
// device runtime on a real channel authority with NO test-only dependencies
// — the host device engine (real simctl/adb/emulator tooling), the real
// bounded screenshot store, and stream grants minted by the authority
// against the caller's authenticated channel identity. The attach path is
// exercised end-to-end through a real handshake and a proven command frame.
import { createCipheriv, createHash, createHmac } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
} from '../../../packages/types/src/dev-runtime'

import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { browserLaneProfileDirectory } from '../shell/src/dev-runtime/browser/engine'
import {
  createChromiumLaneCookieStore,
  encryptChromiumValue,
} from '../shell/src/dev-runtime/browser/lane-cookie-store'
import {
  deriveChromiumKey,
  deriveLinuxChromiumKey,
} from '../shell/src/dev-runtime/browser/cookie-sources'
import {
  basicLaneCipher,
  windowsLaneCipher,
} from '../shell/src/dev-runtime/browser/lane-cookie-cipher'
import { RESPONSIVE_DEVICE_INVENTORY_ID } from '../shell/src/dev-runtime/devices/device-sessions'
import { registerBrowserDeviceRuntime } from '../shell/src/dev-runtime/browser/register'
import { removeScratch } from './support/remove-scratch'

const SECRET = 'registrar-profile-secret'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

const BROWSER_DEVICE_OPERATIONS = Object.keys(devOperationDefinitions).filter(
  (operation) => operation.startsWith('dev.browser.') || operation.startsWith('dev.device.')
).length

function productionRuntime() {
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const runtime = registerBrowserDeviceRuntime({ authority })
  return { authority, runtime }
}

function handshakeChannel(authority: ReturnType<typeof createChannelAuthority>) {
  const bootstrap = authority.issueLaunchBootstrap()
  const at = Date.now()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: '00000000-0000-4000-8000-000000000004',
      bootstrap,
      supportedProtocolVersions: ['1'],
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date(at - 1000).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake refused')
  const secret = Buffer.from(handshake.clientSecret, 'base64url')
  return {
    identity: {
      channelId: handshake.channelId,
      clientCredentialId: handshake.clientCredentialId,
    },
    secret,
  }
}

async function executeCommand(
  authority: ReturnType<typeof createChannelAuthority>,
  channel: ReturnType<typeof handshakeChannel>,
  command: DevCommand
) {
  const proof = createHmac('sha256', channel.secret)
    .update(
      devCommandProofMessage({
        channelId: channel.identity.channelId,
        clientCredentialId: channel.identity.clientCredentialId,
        command,
      }),
      'utf8'
    )
    .digest('base64url')
  return authority.execute(
    {
      channelId: channel.identity.channelId,
      clientCredentialId: channel.identity.clientCredentialId,
      command,
      proof,
    },
    { trusted: true }
  )
}

function browserCommand(
  operation: Extract<DevOperation, `dev.browser.${string}`>,
  body: Record<string, unknown>,
  laneId: string,
  generation: number,
  requestId = '00000000-0000-4000-8000-000000000005',
  nonce = 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM'
): DevCommand {
  const definition = devOperationDefinitions[operation]
  return {
    schemaVersion: 1,
    operation,
    requestId,
    nonce,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities: definition.capabilities,
    resource: { kind: 'browser_lane', id: laneId, generation },
    body,
  }
}

describe('production registrar composition', () => {
  test('responsive list, start, scoped sessions and stop pass through the signed channel', async () => {
    const { authority, runtime } = productionRuntime()
    const channel = handshakeChannel(authority)
    const issue = (
      operation: Extract<DevOperation, `dev.device.${string}`>,
      body: Record<string, unknown>,
      resource?: DevCommand['resource']
    ): DevCommand => ({
      schemaVersion: 1,
      operation,
      requestId: crypto.randomUUID(),
      nonce: Buffer.from(crypto.randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: devOperationDefinitions[operation].capabilities,
      ...(resource ? { resource } : {}),
      body,
    })
    const listed = await executeCommand(authority, channel, issue('dev.device.list', {}))
    expect(listed.ok).toBe(true)
    const inventory = (
      listed.value as {
        items: { id: string; kind: string; generation: number }[]
      }
    ).items
    const responsive = inventory.find((item) => item.kind === 'responsive')!
    expect(responsive).toMatchObject({
      id: RESPONSIVE_DEVICE_INVENTORY_ID,
      generation: 1,
    })
    const runtimeSessionId = '00000000-0000-4000-8000-000000000020'
    const started = await executeCommand(
      authority,
      channel,
      issue(
        'dev.device.start',
        {
          inventoryId: responsive.id,
          expectedGeneration: responsive.generation,
          runtimeSessionId,
        },
        {
          kind: 'device_inventory',
          id: responsive.id,
          generation: responsive.generation,
        }
      )
    )
    expect(started.ok).toBe(true)
    const session = started.value as {
      id: string
      inventoryId: string
      generation: number
      state: string
    }
    expect(session).toMatchObject({
      inventoryId: RESPONSIVE_DEVICE_INVENTORY_ID,
      state: 'attached',
    })
    runtime.deviceSessions.startResponsive(
      { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' },
      runtimeSessionId
    )
    const sessions = await executeCommand(
      authority,
      channel,
      issue('dev.device.sessions', { runtimeSessionId })
    )
    expect(sessions.ok).toBe(true)
    expect((sessions.value as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      session.id,
    ])
    const stopped = await executeCommand(
      authority,
      channel,
      issue(
        'dev.device.stop',
        { deviceSessionId: session.id, expectedGeneration: session.generation },
        {
          kind: 'device_session',
          id: session.id,
          generation: session.generation,
        }
      )
    )
    expect(stopped.ok).toBe(true)
    expect(stopped.value).toMatchObject({ state: 'stopped' })
  })

  test('the shell instantiates the runtime with no test-only dependencies', async () => {
    const { runtime } = productionRuntime()
    // Every contract operation for browser/device dispatches through the M10
    // gate; none is missing and none was double-registered.
    expect(runtime.registeredCommandCount).toBe(BROWSER_DEVICE_OPERATIONS)
    // The full lane registry flows work on the production composition.
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    expect(lane.profileId).toMatch(/^adea-browser-profile-v1-[0-9a-f]{64}$/)
    runtime.lanes.navigate(lane.id)
    expect(runtime.lanes.markReady(lane.id).state).toBe('ready')
    // The real bounded screenshot store retains retrievable bytes.
    const ref = runtime.screenshots.record({
      bytes: new Uint8Array([137, 80, 78, 71]),
      format: 'png',
      width: 2,
      height: 2,
      provenance: {
        ownerId: lane.id,
        laneKind: 'task_owned',
        origin: 'http://127.0.0.1:5173/',
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        redacted: false,
      },
    })
    expect(runtime.screenshots.getBytes(ref.id)).toEqual(new Uint8Array([137, 80, 78, 71]))
    // The host device engine is real host tooling; inventory probing runs
    // against installed tools and never throws when they are absent.
    await runtime.refreshDevices()
    expect(typeof runtime.deviceEngine.probe).toBe('function')
    runtime.lanes.close(lane.id, runtime.lanes.get(lane.id).generation)
    // The probe spawns `xcrun simctl` / `adb` for real: on a machine whose
    // CoreSimulator is cold, a single `simctl list` runs past ten seconds, so
    // the default budget measures the host's tooling rather than this contract.
    // CI hosts have no simctl and fail the probe immediately.
  }, 60_000)

  test.skipIf(process.platform === 'win32')(
    'devices are read again when asked for, not only once at start',
    async () => {
      const bin = mkdtempSync(join(tmpdir(), 'adea-device-tools-'))
      const tool = (name: string, output: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\ncat <<'END'\n${output}\nEND\n`)
        chmodSync(join(bin, name), 0o755)
      }
      const path = process.env.PATH
      const providers = new Map<string, (command: unknown) => Promise<unknown>>()
      try {
        tool('xcrun', '{"devices":{}}')
        process.env.PATH = `${bin}:/usr/bin:/bin`
        const runtime = registerBrowserDeviceRuntime({
          authority: {
            registerCommandProvider: (operation: string, handler: never) =>
              providers.set(operation, handler),
            registerStreamProvider: () => undefined,
          } as never,
        })
        const ask = async () => {
          const [list, report] = (await Promise.all([
            providers.get('dev.device.list')!({ body: {} }),
            providers.get('dev.device.capabilities')!({ body: {} }),
          ])) as [{ items: { name: string }[] }, { items: { platform: string; state: string }[] }]
          return {
            names: list.items.map((item) => item.name),
            android: report.items.find((item) => item.platform === 'android')?.state,
          }
        }
        expect(await ask()).toEqual({ names: ['Responsive viewport'], android: 'unavailable' })
        // The console names the running emulator's AVD: one row stands for both.
        writeFileSync(
          join(bin, 'adb'),
          "#!/bin/sh\nif [ \"$1\" = devices ]; then printf 'List of devices attached\\nemulator-5554 device model:sdk\\n'; else printf 'Pixel_8\\r\\nOK\\r\\n'; fi\n"
        )
        chmodSync(join(bin, 'adb'), 0o755)
        tool('emulator', 'Pixel_8')
        setSystemTime(Date.now() + 10_000)
        expect(await ask()).toEqual({
          names: ['Responsive viewport', 'Pixel_8'],
          android: 'available',
        })
        runtime.dispose()
      } finally {
        setSystemTime()
        process.env.PATH = path
        removeScratch(bin)
      }
    }
  )

  test('the screenshot store is swept on a minute interval until the runtime is disposed', () => {
    const intervals: { delay: number; timer: Timer; run: () => void }[] = []
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((run: () => void, delay?: number, ...rest: unknown[]) => {
      const timer = realSetInterval(run, delay, ...rest)
      intervals.push({ delay: Number(delay), timer, run })
      return timer
    }) as unknown as typeof setInterval
    const clears = spyOn(globalThis, 'clearInterval')
    try {
      const { runtime } = productionRuntime()
      const sweeper = intervals.find((entry) => entry.delay === 60_000)
      expect(sweeper).toBeDefined()
      // Unref'd: the sweep never keeps the shell alive on its own.
      expect(sweeper!.timer.hasRef()).toBe(false)
      let sweeps = 0
      const sweep = runtime.screenshots.sweep
      runtime.screenshots.sweep = () => {
        sweeps += 1
        return sweep()
      }
      sweeper!.run()
      expect(sweeps).toBe(1)
      runtime.dispose()
      runtime.dispose()
      expect(clears.mock.calls.filter(([timer]) => timer === sweeper!.timer)).toHaveLength(1)
    } finally {
      clears.mockRestore()
      for (const interval of intervals) clearInterval(interval.timer)
      globalThis.setInterval = realSetInterval
    }
  })

  test('associates owned ports with the ready task lane for the same session', async () => {
    const authority = createChannelAuthority({
      shellHost: '127.0.0.1',
      shellOrigin: 'https://127.0.0.1:4789',
    })
    const runtime = registerBrowserDeviceRuntime({
      authority,
      scope,
      runLsof: async () => 'p1234\ncvite\nn127.0.0.1:5173 (LISTEN)',
      ownedServices: () => [
        {
          host: '127.0.0.1',
          port: 5173,
          ownerId: 'process-1',
          runtimeSessionId: 'session-1',
        },
      ],
    })
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    runtime.lanes.navigate(lane.id)
    runtime.lanes.markReady(lane.id)

    const port = (await runtime.ports.snapshot()).ports.find((record) => record.port === 5173)
    expect(port?.preview).toEqual({
      browserLaneId: lane.id,
      url: 'http://127.0.0.1:5173/',
    })
  })

  test('attach grants are minted by the authority against the channel identity', async () => {
    const { authority, runtime } = productionRuntime()
    const channel = handshakeChannel(authority)
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    runtime.lanes.navigate(lane.id)
    const ready = runtime.lanes.markReady(lane.id)
    const reply = await executeCommand(
      authority,
      channel,
      browserCommand(
        'dev.browser.attach',
        {
          browserLaneId: ready.id,
          expectedGeneration: ready.generation,
          direction: 'read',
        },
        ready.id,
        ready.generation
      )
    )
    expect(reply.ok).toBe(true)
    const grant = reply.value as {
      protocol: string
      channelId: string
      direction: string
      fromSequence: string
      expiresAt: string
      maxFrameBytes: number
      resource: { kind: string; id: string; generation: number }
    }
    expect(grant.protocol).toBe('browser-frames-v1')
    expect(grant.channelId).toBe(channel.identity.channelId)
    expect(grant.direction).toBe('read')
    expect(grant.resource).toEqual({
      kind: 'browser_lane',
      id: ready.id,
      generation: ready.generation,
    })
    expect(grant.fromSequence).toBe('0')
    expect(grant.expiresAt > new Date().toISOString()).toBe(true)
    expect(grant.maxFrameBytes).toBe(8 * 1024 * 1024)
  })

  test('input grants mint write-direction grants bound to the same generation', async () => {
    const { authority, runtime } = productionRuntime()
    const channel = handshakeChannel(authority)
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    runtime.lanes.navigate(lane.id)
    const ready = runtime.lanes.markReady(lane.id)
    const reply = await executeCommand(
      authority,
      channel,
      browserCommand(
        'dev.browser.input',
        {
          browserLaneId: ready.id,
          expectedGeneration: ready.generation,
          direction: 'write',
        },
        ready.id,
        ready.generation
      )
    )
    expect(reply.ok).toBe(true)
    const grant = reply.value as { protocol: string; direction: string }
    expect(grant.protocol).toBe('browser-frames-v1')
    expect(grant.direction).toBe('write')
  })

  test('device attach grants mint device-frames grants through the same path', async () => {
    const { authority, runtime } = productionRuntime()
    const channel = handshakeChannel(authority)
    const session = runtime.deviceSessions.startResponsive(scope, 'session-1')
    const definition = devOperationDefinitions['dev.device.attach']
    const command: DevCommand = {
      schemaVersion: 1,
      operation: 'dev.device.attach',
      requestId: '00000000-0000-4000-8000-000000000007',
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: definition.capabilities,
      resource: {
        kind: 'device_session',
        id: session.id,
        generation: session.generation,
      },
      body: {
        deviceSessionId: session.id,
        expectedGeneration: session.generation,
        direction: 'read',
      },
    }
    const reply = await executeCommand(authority, channel, command)
    expect(reply.ok).toBe(true)
    const grant = reply.value as { protocol: string; channelId: string }
    expect(grant.protocol).toBe('device-frames-v1')
    expect(grant.channelId).toBe(channel.identity.channelId)
  })

  test('scope crossover and stale generations fail closed through the gate', async () => {
    const { authority, runtime } = productionRuntime()
    const channel = handshakeChannel(authority)
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    const foreignScope = {
      ...scope,
      workspaceId: '00000000-0000-4000-8000-000000000099',
    }
    const definition = devOperationDefinitions['dev.browser.attach']
    const reply = await executeCommand(authority, channel, {
      schemaVersion: 1,
      operation: 'dev.browser.attach',
      requestId: '00000000-0000-4000-8000-000000000006',
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope: foreignScope,
      capabilities: definition.capabilities,
      resource: {
        kind: 'browser_lane',
        id: lane.id,
        generation: lane.generation,
      },
      body: {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        direction: 'read',
      },
    })
    expect(reply.ok).toBe(false)
    expect(reply.error?.code).toBe('profile_scope_denied')
  })

  test('an engine-less host refuses an admitted navigation typed-unavailable and keeps the lane recoverable', async () => {
    const authority = createChannelAuthority({
      shellHost: '127.0.0.1',
      shellOrigin: 'https://127.0.0.1:4789',
    })
    // Production composition: the registrar always installs the default
    // engine; only the WebView backend is missing on this scripted host.
    const runtime = registerBrowserDeviceRuntime({
      authority,
      scope,
      webViewBackendProbe: () => false,
      resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    const channel = handshakeChannel(authority)
    const lane = runtime.lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    // Attach mints its stream grant against the channel identity even while
    // the lane is still provisioning.
    const attach = await executeCommand(
      authority,
      channel,
      browserCommand(
        'dev.browser.attach',
        {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          direction: 'read',
        },
        lane.id,
        lane.generation,
        '00000000-0000-4000-8000-0000000000a1',
        'ZW5naW5lLWxlc3MtYXR0YWNoLW5vbmNlLXdpdGgtYXQtbGVhc3QtMTI4LWJpdHMtb2YtZW50cm9weQ'
      )
    )
    expect(attach.ok).toBe(true)
    // The provider admitted the URL; the engine's missing WebView backend
    // must refuse typed-unavailable, not surface the bare factory TypeError
    // as crash_loop.
    const navigate = await executeCommand(
      authority,
      channel,
      browserCommand(
        'dev.browser.navigate',
        {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          url: 'https://example.test/',
        },
        lane.id,
        lane.generation,
        '00000000-0000-4000-8000-0000000000a2',
        'ZW5naW5lLWxlc3MtbmF2aWdhdGUtbm9uY2Utd2l0aC1hdC1sZWFzdC0xMjgtYml0cy1vZi1lbnRyb3B5'
      )
    )
    expect(navigate.ok).toBe(false)
    expect(navigate.error?.code).toBe('capability_unavailable')
    // Recoverable: the transient navigating state rolled back instead of the
    // lane being crashed by an environmental absence.
    expect(runtime.lanes.get(lane.id).state).toBe('ready')
    // And the retry stays typed-unavailable (still no backend), never
    // crash_loop, with the lane ready to recover once a backend exists.
    const attached = runtime.lanes.get(lane.id)
    const retry = await executeCommand(
      authority,
      channel,
      browserCommand(
        'dev.browser.navigate',
        {
          browserLaneId: lane.id,
          expectedGeneration: attached.generation,
          url: 'https://example.test/',
        },
        lane.id,
        attached.generation,
        '00000000-0000-4000-8000-0000000000a3',
        'ZW5naW5lLWxlc3MtcmV0cnktbm9uY2Utd2l0aC1hdC1sZWFzdC0xMjgtYml0cy1vZi1lbnRyb3B5'
      )
    )
    expect(retry.ok).toBe(false)
    expect(retry.error?.code).toBe('capability_unavailable')
    expect(runtime.lanes.get(lane.id).state).toBe('ready')
  })

  test('cookie import composes end to end through the production registrar (#610)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-cookie-registrar-'))
    const dataDir = join(root, 'data')
    const home = join(root, 'home')
    try {
      // A real source store on the machine the registrar scans: detection finds
      // the profile, the scripted Keychain decrypts it, and the import lands in
      // the profile the ENGINE derives for the lane — the path comes from one
      // shared formula, so this also guards against writing a store the browser
      // never reads.
      const sourceDir = join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default')
      mkdirSync(sourceDir, { recursive: true })
      const source = join(sourceDir, 'Cookies')
      const database = new Database(source)
      database.exec(`CREATE TABLE cookies (
        host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT,
        expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
        top_frame_site_key TEXT, has_cross_site_ancestor INTEGER
      )`)
      database
        .query(
          'INSERT INTO cookies VALUES ($host, $name, $value, $plain, $path, $expires, $secure, $httpOnly, $sameSite, $top, $flag)'
        )
        .run({
          $host: '.example.com',
          $name: 'session',
          $value: encryptChromiumValue('imported-value', deriveChromiumKey(SECRET), '.example.com'),
          $plain: '',
          $path: '/',
          $expires: 13_400_000_000_000_000,
          $secure: 1,
          $httpOnly: 0,
          $sameSite: 1,
          $top: '',
          $flag: 0,
        })
      database.close()

      const authority = createChannelAuthority({
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const runtime = registerBrowserDeviceRuntime({
        authority,
        dataDir,
        cookieSourceHomeDir: () => home,
        cookiePlatform: 'darwin',
        keychainSecret: () => SECRET,
        cookieImport: {
          keychainService: 'Test Safe Storage',
          laneKinds: ['user_context'],
        },
      })
      const channel = handshakeChannel(authority)
      const lane = runtime.lanes.create({
        scope,
        runtimeSessionId: 'session-cookie-1',
        kind: 'user_context',
      })

      // The panel lists the source's domains first: counts only, through the signed channel.
      const { resource: _resource, ...unbound } = browserCommand(
        'dev.browser.cookieSourceDomains',
        { sourceProfileId: 'chrome:Default', query: 'EXAMPLE' },
        lane.id,
        lane.generation,
        '00000000-0000-4000-8000-0000000000b0',
        'Y29va2llLWRvbWFpbnMtbm9uY2Utd2l0aC0xMjgtYml0cy1vZi1lbnRyb3B5'
      )
      const domains = await executeCommand(authority, channel, unbound as DevCommand)
      expect(domains.ok, JSON.stringify(domains.error)).toBe(true)
      expect((domains.value as { items: unknown[] }).items).toEqual([
        { domain: 'example.com', cookies: 1, importable: true },
      ])
      expect(JSON.stringify(domains.value)).not.toContain('imported-value')

      const planned = await executeCommand(
        authority,
        channel,
        browserCommand(
          'dev.browser.cookieImportPlan',
          {
            browserLaneId: lane.id,
            expectedGeneration: lane.generation,
            sourceProfileId: 'chrome:Default',
            domains: ['example.com'],
          },
          lane.id,
          lane.generation,
          '00000000-0000-4000-8000-0000000000b1',
          'Y29va2llLWltcG9ydC1ub25jZS13aXRoLTEyOC1iaXRzLW9mLWVudHJvcHk'
        )
      )
      // The authority decodes the reply with the operation's own decoder, so a
      // pass here is the wire MutationPlan itself — value-free by contract.
      expect(planned.ok).toBe(true)
      const plan = planned.value as {
        id: string
        digest: string
        factVersions: Record<string, string>
      }
      expect(plan.factVersions).toMatchObject({
        sourceProfileId: 'chrome:Default',
        domains: 'example.com',
        stagedWrites: '1',
      })

      const committed = await executeCommand(
        authority,
        channel,
        browserCommand(
          'dev.browser.cookieImportCommit',
          // The wire body is exactly the plan and its digest: the lane travels
          // in the resource binding, so the frame carries no generation.
          { planId: plan.id, planDigest: plan.digest },
          lane.id,
          lane.generation,
          '00000000-0000-4000-8000-0000000000b2',
          'Y29va2llLWNvbW1pdC1ub25jZS13aXRoLTEyOC1iaXRzLW9mLWVudHJvcHk'
        )
      )
      expect(committed.ok, JSON.stringify(committed.error)).toBe(true)
      expect(committed.value).toMatchObject({
        browserLaneId: lane.id,
        imported: 1,
        rolledBack: false,
      })

      const listed = await createChromiumLaneCookieStore({
        profileDirectory: browserLaneProfileDirectory(lane, dataDir),
        keychainService: 'Test Safe Storage',
        keychainSecret: () => SECRET,
      }).list()
      expect(listed.map((cookie) => [cookie.name, cookie.value])).toEqual([
        ['session', 'imported-value'],
      ])

      // A lane kind the host did not name has no Chromium store, so the seam
      // answers typed-unavailable instead of writing a profile nothing reads.
      const taskLane = runtime.lanes.create({
        scope,
        runtimeSessionId: 'session-cookie-2',
        kind: 'task_owned',
      })
      const refused = await executeCommand(
        authority,
        channel,
        browserCommand(
          'dev.browser.cookieImportPlan',
          {
            browserLaneId: taskLane.id,
            expectedGeneration: taskLane.generation,
            sourceProfileId: 'chrome:Default',
            domains: ['example.com'],
          },
          taskLane.id,
          taskLane.generation,
          '00000000-0000-4000-8000-0000000000b3',
          'dGFzay1sYW5lLWNvb2tpZS1ub25jZS13aXRoLTEyOC1iaXRzLW9mLWVudHJvcHk'
        )
      )
      expect(refused.ok).toBe(false)
      expect(refused.error?.code).toBe('capability_unavailable')
    } finally {
      removeScratch(root)
    }
  })

  test('the default composition enables cookie import for every lane kind (#610)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-cookie-default-'))
    const dataDir = join(root, 'data')
    const home = join(root, 'home')
    try {
      const sourceDir = join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default')
      mkdirSync(sourceDir, { recursive: true })
      const source = join(sourceDir, 'Cookies')
      const database = new Database(source)
      database.exec(`CREATE TABLE cookies (
        host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT,
        expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
        top_frame_site_key TEXT, has_cross_site_ancestor INTEGER
      )`)
      database
        .query(
          'INSERT INTO cookies VALUES ($host, $name, $value, $plain, $path, $expires, $secure, $httpOnly, $sameSite, $top, $flag)'
        )
        .run({
          $host: '.example.com',
          $name: 'session',
          $value: encryptChromiumValue('imported-value', deriveChromiumKey(SECRET), '.example.com'),
          $plain: '',
          $path: '/',
          $expires: 0,
          $secure: 1,
          $httpOnly: 0,
          $sameSite: 2,
          $top: '',
          $flag: 0,
        })
      database.close()

      const authority = createChannelAuthority({
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      // No cookieImport block at all: the lane engine is Chromium-backed, so
      // the seam composes itself and answers for a plain lane.
      const runtime = registerBrowserDeviceRuntime({
        authority,
        dataDir,
        cookieSourceHomeDir: () => home,
        cookiePlatform: 'darwin',
        keychainSecret: () => SECRET,
      })
      const channel = handshakeChannel(authority)
      const lane = runtime.lanes.create({
        scope,
        runtimeSessionId: 'session-cookie-default',
        kind: 'task_owned',
      })
      const planned = await executeCommand(
        authority,
        channel,
        browserCommand(
          'dev.browser.cookieImportPlan',
          {
            browserLaneId: lane.id,
            expectedGeneration: lane.generation,
            sourceProfileId: 'chrome:Default',
            domains: ['example.com'],
          },
          lane.id,
          lane.generation,
          '00000000-0000-4000-8000-0000000000c1',
          'ZGVmYXVsdC1jb29raWUtbm9uY2Utd2l0aC0xMjgtYml0cy1vZi1lbnRyb3B5'
        )
      )
      expect(planned.ok, JSON.stringify(planned.error)).toBe(true)
      expect(
        (planned.value as { factVersions: Record<string, string> }).factVersions
      ).toMatchObject({ stagedWrites: '1' })
    } finally {
      removeScratch(root)
    }
  })
})

/** Plans and commits one cookie import of `domains` from `sourceProfileId` into a new lane. */
async function importThroughRegistrar(
  runtime: ReturnType<typeof registerBrowserDeviceRuntime>,
  authority: ReturnType<typeof createChannelAuthority>,
  sourceProfileId: string,
  domains: string[]
) {
  const channel = handshakeChannel(authority)
  const lane = runtime.lanes.create({
    scope,
    runtimeSessionId: 'session-cookie-platform',
    kind: 'user_context',
  })
  const planned = await executeCommand(
    authority,
    channel,
    browserCommand(
      'dev.browser.cookieImportPlan',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        sourceProfileId,
        domains,
      },
      lane.id,
      lane.generation,
      '00000000-0000-4000-8000-0000000000c1',
      'cGxhdGZvcm0tcGxhbi1ub25jZS13aXRoLTEyOC1iaXRzLW9mLWVudHJvcHk'
    )
  )
  expect(planned.ok, JSON.stringify(planned.error)).toBe(true)
  const plan = planned.value as { id: string; digest: string }
  const committed = await executeCommand(
    authority,
    channel,
    browserCommand(
      'dev.browser.cookieImportCommit',
      { planId: plan.id, planDigest: plan.digest },
      lane.id,
      lane.generation,
      '00000000-0000-4000-8000-0000000000c2',
      'cGxhdGZvcm0tY29tbWl0LW5vbmNlLXdpdGgtMTI4LWJpdHMtb2YtZW50cm9weQ'
    )
  )
  expect(committed.ok, JSON.stringify(committed.error)).toBe(true)
  return lane
}

describe('cookie import on Linux and Windows hosts (#610)', () => {
  test('Linux: a keyring-sealed Chrome profile imports into a lane sealed for the basic store', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-cookie-linux-'))
    const dataDir = join(root, 'data')
    const home = join(root, 'home')
    try {
      const sourceDir = join(home, '.config', 'google-chrome', 'Profile 1')
      mkdirSync(sourceDir, { recursive: true })
      const database = new Database(join(sourceDir, 'Cookies'))
      database.exec(
        "CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24')"
      )
      database.exec(`CREATE TABLE cookies (
        host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT,
        expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
        top_frame_site_key TEXT, has_cross_site_ancestor INTEGER
      )`)
      const cipher = createCipheriv(
        'aes-128-cbc',
        deriveLinuxChromiumKey(SECRET),
        Buffer.alloc(16, ' ')
      )
      const sealed = Buffer.concat([
        Buffer.from('v11'),
        cipher.update(
          Buffer.concat([
            createHash('sha256').update('.example.com').digest(),
            Buffer.from('linux-value'),
          ])
        ),
        cipher.final(),
      ])
      database
        .query(
          "INSERT INTO cookies VALUES ('.example.com', 'session', $sealed, '', '/', 0, 1, 0, 1, '', 0)"
        )
        .run({ $sealed: sealed })
      database.close()

      const asked: string[] = []
      const authority = createChannelAuthority({
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const runtime = registerBrowserDeviceRuntime({
        authority,
        dataDir,
        cookieSourceHomeDir: () => home,
        cookiePlatform: 'linux',
        secretService: async (lookup) => {
          asked.push(lookup.service)
          return { state: 'found', secret: SECRET }
        },
        // A macOS Keychain read on a Linux host is a bug: it must never be asked.
        keychainSecret: () => {
          throw new Error('the Keychain was asked on Linux')
        },
      })
      const lane = await importThroughRegistrar(runtime, authority, 'chrome:Profile 1', [
        'example.com',
      ])
      expect(asked.length).toBeGreaterThan(0)
      expect(new Set(asked)).toEqual(new Set(['Chrome Safe Storage']))

      const listed = await createChromiumLaneCookieStore({
        profileDirectory: browserLaneProfileDirectory(lane, dataDir),
        keychainService: 'unused on Linux',
        cipher: () => basicLaneCipher(),
      }).list()
      expect(listed.map((cookie) => [cookie.domain, cookie.name, cookie.value])).toEqual([
        ['.example.com', 'session', 'linux-value'],
      ])
    } finally {
      removeScratch(root)
    }
  })

  test('Windows: a Firefox profile imports into a lane sealed with a DPAPI Local State key', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-cookie-windows-'))
    const dataDir = join(root, 'data')
    const home = join(root, 'home')
    try {
      const profile = join(
        home,
        'AppData',
        'Roaming',
        'Mozilla',
        'Firefox',
        'Profiles',
        'w.default'
      )
      mkdirSync(profile, { recursive: true })
      const database = new Database(join(profile, 'cookies.sqlite'))
      database.exec(`CREATE TABLE moz_cookies (
        host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
        isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER
      )`)
      database.exec(
        "INSERT INTO moz_cookies VALUES ('.example.com', 'sid', 'firefox-value', '/', 0, 1, 1, 1)"
      )
      database.close()

      const mask = (data: Uint8Array) => Buffer.from(data).map((byte) => byte ^ 0x33)
      const dpapi = {
        protect: async (data: Uint8Array) => mask(data),
        unprotect: async (data: Uint8Array) => mask(data),
      }
      const authority = createChannelAuthority({
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const runtime = registerBrowserDeviceRuntime({
        authority,
        dataDir,
        cookieSourceHomeDir: () => home,
        cookiePlatform: 'win32',
        dpapi,
      })
      const lane = await importThroughRegistrar(runtime, authority, 'firefox:w.default', [
        'example.com',
      ])
      const profileDirectory = browserLaneProfileDirectory(lane, dataDir)
      const listed = await createChromiumLaneCookieStore({
        profileDirectory,
        keychainService: 'unused on Windows',
        cipher: () => windowsLaneCipher(profileDirectory, dpapi),
      }).list()
      expect(listed.map((cookie) => [cookie.domain, cookie.name, cookie.value])).toEqual([
        ['.example.com', 'sid', 'firefox-value'],
      ])
    } finally {
      removeScratch(root)
    }
  })
})
