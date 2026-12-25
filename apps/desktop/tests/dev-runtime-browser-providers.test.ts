// dev.browser.* provider preconditions behind the M10 gate: scope identity,
// generation binding, SSRF policy enforcement with diagnostics, and typed
// unavailability when no lane engine is attached.
import { describe, expect, test } from 'bun:test'

import type { DevCommand } from '../../../packages/types/src/dev-runtime'
import {
  devOperationDefinitions,
  devOperationDecoders,
} from '../../../packages/types/src/dev-runtime'

import { createBrowserLaneRegistry } from '../shell/src/dev-runtime/browser/lane-registry'
import { createScreenshotStore } from '../shell/src/dev-runtime/browser/screenshots'
import {
  browserProviderError,
  createBrowserProviders,
} from '../shell/src/dev-runtime/browser/providers'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const
const otherScope = {
  ...scope,
  workspaceId: '00000000-0000-4000-8000-000000000099',
} as const
const sessionId = '00000000-0000-4000-8000-0000000000b1'

function harness(
  overrides: {
    cookieSourceHomeDir?: () => string
    cookieSourcePlatform?: NodeJS.Platform
    engine?: Record<string, unknown>
  } = {}
) {
  const lanes = createBrowserLaneRegistry()
  const diagnosticsMap = new Map()
  const { providers, diagnosticsFor, setEngine, restoreNavigation, closeSession } =
    createBrowserProviders({
      lanes,
      diagnostics: diagnosticsMap,
      ...(overrides.cookieSourceHomeDir
        ? {
            cookieSourceHomeDir: overrides.cookieSourceHomeDir,
            cookieSourcePlatform: overrides.cookieSourcePlatform ?? 'darwin',
          }
        : {}),
      ...(overrides.engine ? { engine: overrides.engine } : {}),
      resolveDns: async (hostname) =>
        hostname === 'example.test'
          ? [{ address: '93.184.216.34', family: 4 }]
          : hostname === 'localhost'
            ? [{ address: '127.0.0.1', family: 4 }]
            : [],
      ownedServices: () => [{ host: '127.0.0.1', port: 5173, ownerId: 'launch-1' }],
      screenshotRecorder: {
        record: (input) => {
          const store = createScreenshotStore({ scope })
          return store.record({
            bytes: input.bytes,
            format: input.format,
            width: input.width,
            height: input.height,
            provenance: { ...input.provenance, origin: 'http://localhost:5173/' },
          })
        },
      },
    })
  return {
    lanes,
    providers,
    diagnosticsMap,
    diagnosticsFor,
    setEngine,
    restoreNavigation,
    closeSession,
  }
}

/** Minimal engine seam: `dev.browser.annotate` only reaches `screenshot`. */
const screenshotOnlyEngine = {
  screenshot: async () => ({
    bytes: new Uint8Array([1, 2, 3, 4]),
    width: 1280,
    height: 720,
  }),
}

function command(
  operation: keyof typeof devOperationDefinitions,
  body: Record<string, unknown>,
  overrides: Partial<Pick<DevCommand, 'scope' | 'resource'>> = {}
): DevCommand {
  const definition = devOperationDefinitions[operation]
  return {
    schemaVersion: 1,
    operation,
    requestId: '00000000-0000-4000-8000-000000000004',
    nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
    issuedAt: '2026-09-15T12:00:00.000Z',
    expiresAt: '2026-09-15T12:01:00.000Z',
    scope,
    capabilities: definition.capabilities,
    ...(definition.resource
      ? {
          resource: {
            kind: definition.resource.kind,
            id: String(body[definition.resource.idField]),
            generation: Number(body.expectedGeneration ?? 1),
          },
        }
      : {}),
    body,
    ...overrides,
  }
}

describe('browser providers', () => {
  test('laneCreate then lanes lists the lane inside the caller scope only', async () => {
    const { providers, lanes } = harness()
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; automationOwner: string }
    expect(lane.automationOwner).toBe('agent')
    const page = (await providers['dev.browser.lanes']!(command('dev.browser.lanes', {}))) as {
      items: { id: string }[]
    }
    expect(page.items.map((item) => item.id)).toContain(lane.id)
    // A different workspace sees none of them.
    const foreign = (await providers['dev.browser.lanes']!(
      command('dev.browser.lanes', {}, { scope: otherScope })
    )) as { items: unknown[] }
    expect(foreign.items).toEqual([])
    void lanes
  })

  test('a lane resting after idleness opens its page again only through the navigation gate', async () => {
    const navigated: string[] = []
    const { lanes, restoreNavigation } = harness({
      engine: {
        navigate: async (_lane: unknown, url: string) => {
          navigated.push(url)
          return { targetId: 'target-1', finalUrl: url }
        },
      },
    })
    const created = lanes.create({ scope, runtimeSessionId: sessionId, kind: 'task_owned' })
    lanes.navigate(created.id)
    lanes.markReady(created.id)
    expect(lanes.markResting(created.id).state).toBe('suspended')
    // The page it showed is admitted afresh: one that policy refuses now never reaches Chrome.
    await expect(restoreNavigation(created.id, 'http://127.0.0.1:9999/')).rejects.toMatchObject({
      code: 'ssrf_blocked',
    })
    expect(navigated).toEqual([])
    await restoreNavigation(created.id, 'https://example.test/docs')
    expect(navigated).toEqual(['https://example.test/docs'])
    expect(lanes.get(created.id)).toMatchObject({ state: 'ready', generation: created.generation })
  })

  test('a takeover lane stays suspended when it wakes from its idle rest', () => {
    const { lanes } = harness()
    const created = lanes.create({ scope, runtimeSessionId: sessionId, kind: 'task_owned' })
    lanes.navigate(created.id)
    lanes.markReady(created.id)
    const taken = lanes.takeover(created.id, created.generation)
    expect(lanes.markResting(created.id)).toMatchObject({ state: 'suspended' })
    expect(lanes.markAwake(created.id)).toMatchObject({
      state: 'suspended',
      automationOwner: 'human_takeover',
      generation: taken.generation,
    })
  })

  test('a session has one open lane of a kind, and ending the session closes its lanes', async () => {
    const { providers, lanes, closeSession } = harness()
    const open = async (kind: 'task_owned' | 'human_embedded', runtimeSessionId = sessionId) =>
      (
        (await providers['dev.browser.laneCreate']!(
          command('dev.browser.laneCreate', { runtimeSessionId, kind })
        )) as { id: string }
      ).id
    const first = await open('task_owned')
    // The second would share the first one's profile, which one browser at a time can hold.
    expect(await open('task_owned')).toBe(first)
    const embedded = await open('human_embedded')
    expect(embedded).not.toBe(first)
    const other = await open('task_owned', '00000000-0000-4000-8000-0000000000b2')
    closeSession(sessionId)
    const states = lanes.list({}, { limit: 100 }).items.map((lane) => [lane.id, lane.state])
    expect(states.filter(([, state]) => state !== 'closed').map(([id]) => id)).toEqual([other])
    expect(await open('task_owned')).not.toBe(first)
  })

  test('closing a lane lets go of its diagnostics', async () => {
    const { providers, diagnosticsMap, diagnosticsFor } = harness()
    for (let opened = 0; opened < 5; opened += 1) {
      const lane = (await providers['dev.browser.laneCreate']!(
        command('dev.browser.laneCreate', { runtimeSessionId: sessionId, kind: 'task_owned' })
      )) as { id: string; generation: number }
      diagnosticsFor(lane.id).console('info', 'page output')
      expect(diagnosticsMap.size).toBe(1)
      await providers['dev.browser.laneClose']!(
        command('dev.browser.laneClose', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
        })
      )
      expect(diagnosticsMap.size).toBe(0)
    }
  })

  test('navigation runs the SSRF policy and records refusals as policy diagnostics', async () => {
    const { providers, lanes, diagnosticsMap } = harness()
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    // Loopback port that is not a proven Adea-owned service: refused.
    await expect(
      providers['dev.browser.navigate']!(
        command('dev.browser.navigate', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          url: 'http://127.0.0.1:9999/',
        })
      )
    ).rejects.toMatchObject({ code: 'ssrf_blocked' })
    const recorded = diagnosticsMap.get(lane.id)
    expect(recorded).toBeDefined()
    // An owned preview service passes policy; without an engine it stays
    // typed-unavailable rather than claiming a navigation happened.
    await expect(
      providers['dev.browser.navigate']!(
        command('dev.browser.navigate', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          url: 'http://localhost:5173/',
        })
      )
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    void lanes
  })

  test('stale generation and scope crossover fail closed', async () => {
    const { providers } = harness()
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'user_context',
      })
    )) as { id: string; generation: number }
    await expect(
      providers['dev.browser.takeover']!(
        command('dev.browser.takeover', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation + 7,
        })
      )
    ).rejects.toMatchObject({ code: 'stale_generation' })
    await expect(
      providers['dev.browser.takeover']!(
        command(
          'dev.browser.takeover',
          { browserLaneId: lane.id, expectedGeneration: lane.generation },
          { scope: otherScope }
        )
      )
    ).rejects.toMatchObject({ code: 'profile_scope_denied' })
  })

  test('takeover → release round-trip bumps generations and suspends agent input', async () => {
    const { providers } = harness()
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    const takeover = (await providers['dev.browser.takeover']!(
      command('dev.browser.takeover', {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
      })
    )) as { automationOwner: string; generation: number }
    expect(takeover.automationOwner).toBe('human_takeover')
    expect(takeover.generation).toBe(lane.generation + 1)
    const released = (await providers['dev.browser.release']!(
      command('dev.browser.release', {
        browserLaneId: lane.id,
        expectedGeneration: takeover.generation,
      })
    )) as { automationOwner: string; generation: number; state: string }
    expect(released.automationOwner).toBe('agent')
    expect(released.state).toBe('ready')
  })

  test('engine-dependent operations are typed-unavailable without an engine', async () => {
    const { providers } = harness()
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    for (const operation of ['dev.browser.attach', 'dev.browser.input'] as const) {
      await expect(
        providers[operation]!(
          command(operation, {
            browserLaneId: lane.id,
            expectedGeneration: lane.generation,
            direction: operation === 'dev.browser.attach' ? 'read' : 'write',
          })
        )
      ).rejects.toMatchObject({ code: 'capability_unavailable' })
    }
  })

  test('browserProviderError maps lane errors onto the typed DevError codes', () => {
    const mapped = browserProviderError(new Error('boom'))
    expect(mapped.code).toBe('invalid_state')
  })
})

// #718: the annotate operation captures the frame host-side at submit time.
describe('browser annotate (#718)', () => {
  async function annotateLane(overrides: { engine?: Record<string, unknown> } = {}) {
    const harnessResult = harness(overrides)
    const lane = (await harnessResult.providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    return { ...harnessResult, lane }
  }

  test('a rect annotation echoes normalized geometry and binds the captured screenshot', async () => {
    const { providers, lane } = await annotateLane({
      engine: screenshotOnlyEngine,
    })
    const result = (await providers['dev.browser.annotate']!(
      command('dev.browser.annotate', {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: 'target-1',
        annotation: {
          targetId: 'target-1',
          kind: 'rect',
          x: 0.1,
          y: 0.2,
          width: 0.3,
          height: 0.4,
        },
      })
    )) as {
      targetId: string
      kind: string
      x: number
      y: number
      width: number
      height: number
      id: string
      screenshotId: string
      createdAt: string
    }
    expect(result).toMatchObject({
      targetId: 'target-1',
      kind: 'rect',
      x: 0.1,
      y: 0.2,
      width: 0.3,
      height: 0.4,
    })
    expect(result.id).toBeTruthy()
    expect(result.screenshotId).toBeTruthy()
    expect(result.createdAt).toBeTruthy()
  })

  test('annotate, takeover and release reach the engine the registrar installs', async () => {
    // Production builds the providers with no engine and installs it later through setEngine;
    // every handler must use the installed one (no "no lane engine is attached").
    const { providers, lane, setEngine } = await annotateLane()
    const generations: number[] = []
    let shots = 0
    setEngine({
      screenshot: async () => {
        shots += 1
        return {
          bytes: new Uint8Array([1, 2, 3, 4]),
          width: 1280,
          height: 720,
        }
      },
      generationChanged: (_laneId: string, generation: number) => generations.push(generation),
    } as never)
    const annotate = (generation: number) =>
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          browserLaneId: lane.id,
          expectedGeneration: generation,
          targetId: 'target-1',
          annotation: { targetId: 'target-1', kind: 'point', x: 0.5, y: 0.5 },
        })
      )
    // An agent-owned lane is annotated without a takeover.
    await expect(annotate(lane.generation)).resolves.toMatchObject({
      kind: 'point',
    })
    const taken = (await providers['dev.browser.takeover']!(
      command('dev.browser.takeover', {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
      })
    )) as { generation: number }
    // Under takeover the engine stays attached and annotation still works.
    await expect(annotate(taken.generation)).resolves.toMatchObject({
      kind: 'point',
    })
    const released = (await providers['dev.browser.release']!(
      command('dev.browser.release', {
        browserLaneId: lane.id,
        expectedGeneration: taken.generation,
      })
    )) as { generation: number }
    expect(shots).toBe(2)
    expect(generations).toEqual([taken.generation, released.generation])
  })

  test('a text annotation carries bounded note text through the same binding', async () => {
    const { providers, lane } = await annotateLane({
      engine: screenshotOnlyEngine,
    })
    const result = (await providers['dev.browser.annotate']!(
      command('dev.browser.annotate', {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: 'target-1',
        annotation: {
          targetId: 'target-1',
          kind: 'text',
          x: 0.25,
          y: 0.5,
          text: 'overlap here',
        },
      })
    )) as { kind: string; text?: string; screenshotId: string }
    expect(result.kind).toBe('text')
    expect(result.text).toBe('overlap here')
    expect(result.screenshotId).toBeTruthy()
  })

  test('malformed annotations fail closed before any capture', async () => {
    const { providers, lane } = await annotateLane({
      engine: screenshotOnlyEngine,
    })
    const base = {
      browserLaneId: lane.id,
      expectedGeneration: lane.generation,
      targetId: 'target-1',
    }
    await expect(
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          ...base,
          annotation: { targetId: 'target-1', kind: 'rect', x: 0.1, y: 0.2 },
        })
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          ...base,
          annotation: { targetId: 'target-1', kind: 'point', x: 1.5, y: 0.2 },
        })
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          ...base,
          annotation: { targetId: 'target-1', kind: 'text', x: 0.1, y: 0.2 },
        })
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          ...base,
          expectedGeneration: lane.generation + 1,
          annotation: { targetId: 'target-1', kind: 'point', x: 0.1, y: 0.2 },
        })
      )
    ).rejects.toMatchObject({ code: 'stale_generation' })
  })

  test('without an engine the capture is typed-unavailable, never fabricated', async () => {
    const { providers, lane } = await annotateLane()
    await expect(
      providers['dev.browser.annotate']!(
        command('dev.browser.annotate', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          targetId: 'target-1',
          annotation: { targetId: 'target-1', kind: 'point', x: 0.1, y: 0.2 },
        })
      )
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
  })
})

// #610: the native cookie-source layer is reachable through the gate. Detection
// is a host fact, so this drives the real provider with a scripted home — and
// checks the wire shape carries no path.
describe('cookie sources (#610)', () => {
  test('lists detected sources with typed availability and no host paths on the wire', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const home = mkdtempSync(join(tmpdir(), 'adea-cookie-op-'))
    try {
      const chromeRoot = join(home, 'Library/Application Support/Google/Chrome/Default')
      mkdirSync(chromeRoot, { recursive: true })
      writeFileSync(join(chromeRoot, 'Cookies'), 'sqlite-ish')
      mkdirSync(join(home, 'Library/Cookies'), { recursive: true })
      writeFileSync(join(home, 'Library/Cookies/Cookies.binarycookies'), 'cook')

      const { providers } = harness({ cookieSourceHomeDir: () => home })
      const page = (await providers['dev.browser.cookieSources']!(
        command('dev.browser.cookieSources', {})
      )) as { items: Array<Record<string, unknown>>; observedAt: string }

      // The reply must survive the operation's own decoder — #646's render
      // lane consumes it through `decodeDevReply`, so a stray `total` count
      // or a missing `observedAt` would fail closed on the client.
      expect(() =>
        devOperationDecoders['dev.browser.cookieSources'].reply({
          schemaVersion: 1,
          operation: 'dev.browser.cookieSources',
          requestId: '00000000-0000-4000-8000-000000000004',
          ok: true,
          value: page,
          observedAt: new Date(0).toISOString(),
        })
      ).not.toThrow()
      expect(page.items.map((item) => item.id).toSorted()).toEqual([
        'chrome:Default',
        'safari:legacy',
      ])
      // Typed availability: the unparseable browser is a row, not an absence.
      expect(page.items.find((item) => item.id === 'safari:legacy')).toMatchObject({
        kind: 'safari',
        availability: 'unsupported_format',
      })
      expect(page.items.find((item) => item.id === 'chrome:Default')).toMatchObject({
        kind: 'chrome',
        availability: 'available',
      })
      // No store path (or any home path) crosses the wire.
      expect(JSON.stringify(page)).not.toContain(home)
      expect(JSON.stringify(page)).not.toContain('Cookies.binarycookies')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('on Windows, Chrome and Edge are typed unsupported (app-bound encryption) and Firefox is listed', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const home = mkdtempSync(join(tmpdir(), 'adea-cookie-op-win-'))
    try {
      for (const root of ['Google/Chrome/User Data/Default', 'Microsoft/Edge/User Data/Default']) {
        mkdirSync(join(home, 'AppData/Local', root, 'Network'), { recursive: true })
        writeFileSync(join(home, 'AppData/Local', root, 'Network/Cookies'), 'sqlite-ish')
      }
      const firefox = join(home, 'AppData/Roaming/Mozilla/Firefox/Profiles/abc.default-release')
      mkdirSync(firefox, { recursive: true })
      writeFileSync(join(firefox, 'cookies.sqlite'), 'sqlite-ish')

      const { providers } = harness({
        cookieSourceHomeDir: () => home,
        cookieSourcePlatform: 'win32',
      })
      const page = (await providers['dev.browser.cookieSources']!(
        command('dev.browser.cookieSources', {})
      )) as { items: Array<Record<string, unknown>>; observedAt: string }
      expect(() =>
        devOperationDecoders['dev.browser.cookieSources'].reply({
          schemaVersion: 1,
          operation: 'dev.browser.cookieSources',
          requestId: '00000000-0000-4000-8000-000000000004',
          ok: true,
          value: page,
          observedAt: new Date(0).toISOString(),
        })
      ).not.toThrow()
      expect(page.items).toEqual([
        {
          id: 'chrome:Default',
          kind: 'chrome',
          label: 'Chrome',
          availability: 'unsupported',
          detail: 'app-bound encryption',
        },
        {
          id: 'edge:Default',
          kind: 'edge',
          label: 'Edge',
          availability: 'unsupported',
          detail: 'app-bound encryption',
        },
        {
          id: 'firefox:abc.default-release',
          kind: 'firefox',
          label: 'Firefox · abc.default-release',
          availability: 'available',
        },
      ])
      expect(JSON.stringify(page)).not.toContain(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

// Send to chat: a capture comes back as a recorded screenshot with its bytes inline, under the
// chat attachment limit, carrying the address the gate admitted.
describe('browser capture for chat', () => {
  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  const asked: Record<string, unknown>[] = []
  const captureEngine = {
    capture: async (_lane: unknown, input: Record<string, unknown>) => {
      asked.push(input)
      return {
        bytes: new Uint8Array(png),
        format: 'png',
        width: 200,
        height: 100,
        page: {
          url: 'https://example.test/?token=from-page',
          title: 'Example',
          width: 1000,
          height: 600,
          scrollX: 0,
          scrollY: 0,
          deviceScaleFactor: 2,
        },
        clip: { x: 0, y: 0, width: 100, height: 50 },
        scale: 2,
        element: {
          selector: '#save',
          tag: 'button',
          html: '<button id="save">Save</button>',
          text: 'Save',
          box: { x: 8, y: 8, width: 84, height: 34 },
          styles: {},
        },
      }
    },
  }

  test('the reply decodes, its bytes match the record, and the budget is capped', async () => {
    const { providers } = harness({ engine: captureEngine })
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    const reply = await providers['dev.browser.capture']!(
      command('dev.browser.capture', {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: 'target-1',
        mode: 'element',
        selector: '#save',
        maxBytes: 131_072,
      })
    )
    expect(() =>
      devOperationDecoders['dev.browser.capture'].reply({
        schemaVersion: 1,
        operation: 'dev.browser.capture',
        requestId: '00000000-0000-4000-8000-000000000004',
        ok: true,
        value: reply,
        observedAt: new Date(0).toISOString(),
      })
    ).not.toThrow()
    const decoded = reply as {
      contentBase64: string
      screenshot: { byteLength: string }
      page: { url: string }
      element?: { selector: string }
    }
    expect(Buffer.from(decoded.contentBase64, 'base64').equals(png)).toBe(true)
    expect(decoded.screenshot.byteLength).toBe(String(png.byteLength))
    // Nothing was navigated through the gate, so the page's own address stands; the pane
    // redacts it before anything reaches a chat.
    expect(decoded.page.url).toBe('https://example.test/?token=from-page')
    expect(decoded.element?.selector).toBe('#save')
    expect(asked.at(-1)).toMatchObject({
      targetId: 'target-1',
      mode: 'element',
      selector: '#save',
    })
    expect(Number(asked.at(-1)?.maxBytes)).toBeLessThanOrEqual(128 * 1024)
  })

  test('the reply names the page a link led to, not the address that was opened', async () => {
    const opened = 'https://example.test/'
    let shown = opened
    const { providers } = harness({
      engine: {
        ...captureEngine,
        targets: () => [{ id: 'target-1', type: 'page', url: shown, title: '' }],
        navigate: async (
          _lane: unknown,
          url: string,
          hooks: { admitHop(url: string): Promise<unknown> }
        ) => {
          await hooks.admitHop(url)
          return { targetId: 'target-1', finalUrl: url, hops: [{ url, status: 200 }] }
        },
      },
    })
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', { runtimeSessionId: sessionId, kind: 'task_owned' })
    )) as { id: string; generation: number }
    const shared = { browserLaneId: lane.id, expectedGeneration: lane.generation }
    await providers['dev.browser.navigate']!(
      command('dev.browser.navigate', { ...shared, url: opened })
    )
    const address = async () =>
      (
        (await providers['dev.browser.capture']!(
          command('dev.browser.capture', { ...shared, targetId: 'target-1', mode: 'viewport' })
        )) as { page: { url: string } }
      ).page.url
    shown = 'https://example.test/docs#install'
    expect(await address()).toBe('https://example.test/docs#install')
    // Chrome's error page is not an address; the last one admitted stands.
    shown = 'chrome-error://chromewebdata/'
    expect(await address()).toBe(opened)
  })

  test('without an engine that captures, the operation is unavailable', async () => {
    const { providers } = harness({ engine: screenshotOnlyEngine })
    const lane = (await providers['dev.browser.laneCreate']!(
      command('dev.browser.laneCreate', {
        runtimeSessionId: sessionId,
        kind: 'task_owned',
      })
    )) as { id: string; generation: number }
    await expect(
      providers['dev.browser.capture']!(
        command('dev.browser.capture', {
          browserLaneId: lane.id,
          expectedGeneration: lane.generation,
          targetId: 'target-1',
          mode: 'viewport',
        })
      )
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
  })
})
