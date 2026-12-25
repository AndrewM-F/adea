// A window stays open for days, and a channel credential lasts 12 hours. The page renews it with the
// window's own key, so commands and streams go on; nothing already handed out lasts longer.
// The real bridge, gateway, relay and stream transport run here over a real server; only the clock
// and the page's long timers are the test's.
import { afterEach, expect, test } from 'bun:test'
import { createHash, createHmac, randomUUID } from 'node:crypto'

import type { DevStreamFrame, DevStreamGrant } from '../../../packages/types/src/dev-runtime'
import {
  createDesktopStreamTransport,
  FILE_STREAM_RELAY_EVENT,
} from '../../web/src/lib/desktop-stream-transport'
import type { DesktopShell } from '../../web/src/lib/desktop-bridge'
import {
  createChannelAuthority,
  LEGACY_INVOKE_PROOF_CONTEXT,
  RENEW_PROOF_CONTEXT,
} from '../shell/src/dev-runtime/channel/authority'
import type { DesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import {
  createIdentityCommandSurface,
  invokeIdentityCommand,
} from '../shell/src/dev-runtime/channel/identity-commands'
import { createChannelGateway, type SocketData } from '../shell/src/dev-runtime/channel/server'
import { createFileStreamRelay } from '../shell/src/dev-runtime/stream-relay'

const HOUR = 60 * 60 * 1000
const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const TERMINAL = 'terminal-bytes-v1'

type Reply = {
  channelId: string
  clientCredentialId: string
  clientSecret: string
  windowSecret?: string
}
type Bridge = Required<DesktopShell>

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function until(condition: () => boolean, what: string, withinMs = 4_000) {
  const deadline = performance.now() + withinMs
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

function shell() {
  const start = Date.now()
  let at = start
  const now = () => at
  let gateway: ReturnType<typeof createChannelGateway> | undefined
  const server = Bun.serve<SocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, bunServer) =>
      gateway!.handle(request, (req, data) => bunServer.upgrade(req, { data })),
    websocket: {
      open: (socket) => gateway!.websockets.open(socket),
      message: (socket, message) => gateway!.websockets.message(socket, message),
      close: (socket) => gateway!.websockets.close(socket),
    },
  })
  cleanups.push(() => void server.stop(true))
  const host = `127.0.0.1:${server.port}`
  const origin = `http://${host}`
  const authority = createChannelAuthority({ now, shellHost: host, shellOrigin: origin })
  // The shell ends every channel when the workspace changes, as the Dev Runtime host does.
  let scopeChanged = () => {}
  let mainReloads = 0
  const identityCommands = createIdentityCommandSurface({
    identity: {
      onBindingChanged: (listener: () => void) => {
        scopeChanged = listener
        return () => {}
      },
      selectWorkspace: async () => {
        authority.revokeAllChannels()
        scopeChanged()
      },
    } as unknown as DesktopIdentityAuthority,
    issueRehandshake: () => gateway!.bootstrapToken(),
  })
  const runs: unknown[] = []
  let hold: Promise<void> | undefined
  gateway = createChannelGateway({
    authority,
    shellOrigin: origin,
    invoke: async (cmd, args, caller) => {
      if (identityCommands.handles(cmd)) {
        const reply = await invokeIdentityCommand(
          {
            commands: identityCommands,
            windowOf: authority.channelWindowId,
            popOutBootstrap: gateway!.windowBootstrapToken,
            reloadMainWindow: () => (mainReloads += 1),
          },
          cmd,
          args,
          caller
        )
        await hold
        return reply
      }
      const identity = {
        channelId: String(args?.channelId),
        clientCredentialId: String(args?.clientCredentialId),
      }
      const streamId = String(args?.streamId)
      if (cmd === 'desktop_file_stream_open')
        return { ok: true, value: await relay.open({ identity, attach: args?.attach }) }
      if (cmd === 'desktop_file_stream_frame')
        return { ok: true, value: relay.frame({ identity, streamId, frame: args?.frame }) }
      if (cmd === 'desktop_file_stream_close')
        return { ok: true, value: relay.dispose({ identity, streamId }) }
      runs.push(args?.n)
      await hold
      return { ok: true, value: args?.n }
    },
  })
  const channelGateway = gateway
  // One terminal per stream: it writes on demand and records what it is given.
  const terminals = new Map<string, { write(text: string): void; typed: string[] }>()
  const relay = createFileStreamRelay({
    authority,
    now,
    publish: (event, payload, json) => channelGateway.publish(event, payload, json),
    listening: (identity) =>
      channelGateway.isListening(FILE_STREAM_RELAY_EVENT, identity.channelId),
    providerFor: () => (session) => {
      let sequence = 0n
      const typed: string[] = []
      session.onFrame = (frame) => {
        if (frame.type === 'input') typed.push(new TextDecoder().decode(frame.bytes))
      }
      terminals.set(session.grant.resource.id, {
        typed,
        write: (text) => {
          const bytes = new TextEncoder().encode(text)
          session.send({ type: 'data', sequence: String(sequence), bytes })
          sequence += BigInt(bytes.byteLength)
        },
      })
    },
  })
  authority.registerStreamProvider(TERMINAL)

  /** Loads a window's page as the shell does: its own bootstrap, then the real bridge script. */
  function load(windowId?: string, requestOrigin = origin) {
    const replies: Reply[] = []
    const requests: { path: string; init: RequestInit }[] = []
    const longTimers: (() => void)[] = []
    const sockets: WebSocket[] = []
    const send = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      const headers = { ...(init.headers as Record<string, string>), origin: requestOrigin }
      requests.push({ path, init: { ...init, headers } })
      const response = await fetch(url, { ...init, headers })
      if (path === '/__adea/handshake' && response.ok)
        replies.push((await response.clone().json()) as Reply)
      return response
    }
    const PageSocket = function (url: string) {
      const socket = new WebSocket(url, { headers: { origin: requestOrigin } } as never)
      sockets.push(socket)
      return socket
    }
    const PageDate = class extends Date {
      constructor(value?: number | string) {
        super(value ?? now())
      }
      static override now = now
    }
    const launch = windowId
      ? channelGateway.windowBootstrapToken(windowId)
      : channelGateway.bootstrapToken()
    const window: Record<string, unknown> = {
      __ADEA_LAUNCH_BOOTSTRAP__: launch,
      WebSocket: PageSocket,
    }
    new Function('window', 'fetch', 'Date', 'setTimeout', channelGateway.bridgeScript())(
      window,
      send,
      PageDate,
      (run: () => void, ms: number) => (ms > 60_000 ? longTimers.push(run) : setTimeout(run, ms))
    )
    const bridge = window.__adeaDesktop as Bridge
    return {
      bridge,
      window,
      launch,
      replies,
      requests,
      sockets,
      identity: () => replies.at(-1)!,
      sent: (path: string) => requests.filter((request) => request.path === `/__adea/${path}`),
      /** The page's renewal timer goes off. */
      wake: () => longTimers.splice(0).forEach((run) => run()),
      run: (n: unknown) => bridge.invoke('adea_test', { n }),
      selectWorkspace: () =>
        bridge.invoke('desktop_identity_select_workspace', {
          workspaceId: SCOPE.workspaceId,
          credential: { kind: 'temporary', credential: 'x' },
        }),
    }
  }
  type Page = ReturnType<typeof load>

  async function openTerminal(page: Page, id: string, direction: 'read' | 'write' = 'read') {
    const frames: DevStreamFrame[] = []
    const ended: string[] = []
    const { channelId, clientCredentialId } = page.identity()
    const grant = authority.mintStreamGrant({
      identity: { channelId, clientCredentialId },
      protocol: TERMINAL,
      scope: SCOPE,
      resource: { kind: 'terminal', id, generation: 1 },
      direction,
    }) as DevStreamGrant
    const socket = createDesktopStreamTransport({ bridge: page.bridge })!.connect(grant, {
      onFrame: (frame) => frames.push(frame),
      onClose: (_code, reason) => ended.push(reason),
    })
    await until(() => terminals.has(id) && frames.length > 0, `${id} to open`)
    return {
      socket,
      ended,
      typed: () => terminals.get(id)!.typed.join(''),
      write: (text: string) => terminals.get(id)!.write(text),
      /** Everything the page received, checked to arrive whole and in order. */
      text: () => {
        let next = 0n
        let text = ''
        for (const frame of frames) {
          if (frame.type !== 'data') continue
          expect(frame.sequence).toBe(String(next))
          next += BigInt(frame.bytes.byteLength)
          text += new TextDecoder().decode(frame.bytes)
        }
        return text
      },
    }
  }

  return {
    authority,
    gateway: channelGateway,
    origin,
    runs,
    mainReloads: () => mainReloads,
    now,
    load,
    openTerminal,
    relay,
    at: (hours: number) => void (at = start + hours * HOUR),
    holdCommands: () => {
      const held = Promise.withResolvers<void>()
      hold = held.promise
      return () => {
        hold = undefined
        held.resolve()
      }
    },
  }
}

/** A request signed with any key, as code that got hold of one could send. */
function sign(
  key: { channelId: string; credential: string; secret: string; context: string },
  at: number,
  body = '{}'
): RequestInit {
  const nonce = Buffer.from(randomUUID()).toString('base64url')
  const sha256 = createHash('sha256').update(body).digest('hex')
  const proof = createHmac('sha256', Buffer.from(key.secret, 'base64url'))
    .update([key.context, key.channelId, key.credential, nonce, String(at), sha256].join('\u001f'))
    .digest('base64url')
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-adea-channel': key.channelId,
      'x-adea-credential': key.credential,
      'x-adea-nonce': nonce,
      'x-adea-timestamp': String(at),
      'x-adea-proof': proof,
    },
    body,
  }
}

test('a page open for two days keeps its commands, one credential per 12 hours at most', async () => {
  const app = shell()
  const page = app.load()
  for (const hours of [0, 11, 12.1, 13, 24, 48]) {
    app.at(hours)
    expect(await page.run(hours)).toBe(hours)
  }
  expect(app.runs).toEqual([0, 11, 12.1, 13, 24, 48])
  const credentials = page.replies.map((reply) => reply.clientCredentialId)
  expect(new Set(credentials).size).toBe(credentials.length)
  // One page load is one channel, whatever its credential.
  expect(new Set(page.replies.map((reply) => reply.channelId)).size).toBe(1)
  expect(page.replies.map((reply) => reply.windowSecret !== undefined)).toEqual(
    credentials.map((_, index) => index === 0)
  )
})

test('commands under way at a renewal and across the expiry each run once', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  app.at(11.5)
  const release = app.holdCommands()
  const slow = page.run('slow')
  await until(() => app.runs.includes('slow'), 'the slow command to start')
  await until(() => page.replies.length === 2, 'the renewal')
  app.at(12.5)
  const burst = [1, 2, 3, 4, 5].map((n) => page.run(n))
  await until(() => app.runs.length === 7, 'the burst to start')
  release()
  expect(await Promise.all([slow, ...burst])).toEqual(['slow', 1, 2, 3, 4, 5])
  expect(app.runs.toSorted()).toEqual([1, 2, 3, 4, 5, 'open', 'slow'])
  expect(page.sent('invoke')).toHaveLength(7)
})

test('a burst after sleeping past the expiry shares one renewal and runs each command once', async () => {
  const app = shell()
  const page = app.load()
  await page.run('before')
  app.at(13)
  expect(await Promise.all([1, 2, 3].map(page.run))).toEqual([1, 2, 3])
  expect(page.sent('renew')).toHaveLength(1)
  expect(page.sent('invoke')).toHaveLength(4)
  expect(app.runs.toSorted()).toEqual([1, 2, 3, 'before'])
})

test('a renewal between the two signatures of a Dev command does not refuse it', async () => {
  const app = shell()
  const page = app.load()
  let snapshots = 0
  app.authority.registerCommandProvider('dev.capability.snapshot', (command) => {
    snapshots += 1
    return app.authority.capabilitySnapshot(command.scope)
  })
  const execute = () =>
    page.bridge.devExecute({
      schemaVersion: 1,
      operation: 'dev.capability.snapshot',
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date(app.now()).toISOString(),
      expiresAt: new Date(app.now() + 30_000).toISOString(),
      scope: SCOPE,
      capabilities: [],
      body: {},
    })
  await execute()
  app.at(11.5)
  const replies = await Promise.all(Array.from({ length: 20 }, execute))
  app.at(13)
  replies.push(await execute())
  for (const reply of replies) expect(reply).toMatchObject({ ok: true })
  expect(snapshots).toBe(22)
})

test('terminals keep every byte of output, once and in order, while the page renews', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  const terminals = await Promise.all(['a', 'b', 'c', 'd'].map((id) => app.openTerminal(page, id)))
  const wrote = terminals.map(() => '')
  let line = 0
  const writeAll = () =>
    terminals.forEach((terminal, index) => {
      const text = `${index}:${line++}\n`
      wrote[index] += text
      terminal.write(text)
    })
  for (const hours of [11.01, 22.02, 33.03]) {
    app.at(hours)
    page.wake()
    const sockets = page.sockets.length
    await until(() => {
      writeAll()
      return page.sockets.length > sockets && page.sockets.at(-2)!.readyState === WebSocket.CLOSED
    }, 'the page to move its events')
    writeAll()
  }
  await until(
    () => terminals.every((terminal, index) => terminal.text().length === wrote[index]!.length),
    'all output'
  )
  expect(terminals.map((terminal) => terminal.text())).toEqual(wrote)
  expect(terminals.flatMap((terminal) => terminal.ended)).toEqual([])
  // One socket at a time: the first and one per renewal.
  expect(page.sockets).toHaveLength(4)
  app.relay.sweep()
  expect(app.gateway.isListening(FILE_STREAM_RELAY_EVENT, page.identity().channelId)).toBe(true)
})

test('terminals lose and repeat nothing when the laptop sleeps through the expiry', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  const one = await app.openTerminal(page, 'one')
  const two = await app.openTerminal(page, 'two')
  const settings: unknown[] = []
  const keys = await app.openTerminal(page, 'keys', 'write')
  let typed = 0
  const type = (text: string) => {
    const bytes = new TextEncoder().encode(text)
    keys.socket.send({ type: 'input', sequence: String(typed), generation: 1, bytes })
    typed += bytes.byteLength
  }
  type('ls')
  await page.bridge.listen('desktop-menu-open-settings', (event) => settings.push(event))
  one.write('before ')
  await until(() => one.text() === 'before ', 'output before sleep')
  app.at(20)
  // The shell wakes first: output arrives before the page has done anything.
  for (let n = 0; n < 50; n += 1) one.write(`${n} `)
  two.write('two')
  app.gateway.publish('desktop-menu-open-settings', { n: 1 })
  const expected = `before ${Array.from({ length: 50 }, (_, n) => `${n} `).join('')}after`
  await until(() => page.sockets.length === 2, 'the page to reconnect')
  one.write('after')
  await until(() => one.text().length >= expected.length, 'held output')
  await until(() => settings.length > 0, 'the held event')
  expect(one.text()).toBe(expected)
  expect(two.text()).toBe('two')
  expect(settings).toEqual([{ payload: { n: 1 } }])
  expect([...one.ended, ...two.ended]).toEqual([])
  // Later events of every subscription still arrive once.
  app.gateway.publish('desktop-menu-open-settings', { n: 2 })
  await until(() => settings.length > 1, 'a later event')
  expect(settings).toHaveLength(2)
  // Typing goes on in the same stream, each key once.
  type(' -la')
  await until(() => keys.typed().length === typed, 'the typed keys')
  expect(keys.typed()).toBe('ls -la')
  expect(keys.ended).toEqual([])
})

test('two windows renew apart, and a closed or reloaded one stays out', async () => {
  const app = shell()
  const main = app.load()
  const popOut = app.load('pop-1')
  await main.run('main')
  await popOut.run('pop')
  app.at(13)
  expect(await Promise.all([main.run('main 13'), popOut.run('pop 13')])).toEqual([
    'main 13',
    'pop 13',
  ])
  expect(app.authority.channelWindowId(popOut.identity().channelId)).toBe('pop-1')
  expect(app.authority.revokeWindowChannels('pop-1')).toBe(1)
  await expect(popOut.run('closed')).rejects.toThrow()
  app.at(26)
  await expect(popOut.run('closed')).rejects.toThrow('channel renewal refused')
  expect(await main.run('main 26')).toBe('main 26')
  // The main window loads again: the old page's key no longer renews, the new page's does.
  const reloaded = app.load()
  await reloaded.run('reloaded')
  app.at(39)
  await expect(main.run('old page')).rejects.toThrow('channel renewal refused')
  expect(await reloaded.run('reloaded 39')).toBe('reloaded 39')
  expect(app.runs).not.toContain('closed')
  expect(app.runs).not.toContain('old page')
})

test('a workspace change made in a pop-out loads the main window again, and both go on', async () => {
  const app = shell()
  const main = app.load()
  const popOut = app.load('pop-1')
  await main.run('main')
  await popOut.run('pop')
  const release = app.holdCommands()
  const changing = popOut.selectWorkspace()
  // The shell loads the main window again, which was not told, while the pop-out still waits.
  await until(() => app.mainReloads() === 1, 'the main window to be loaded again')
  expect(app.authority.activeChannelIds()).toEqual([])
  const reloaded = app.load()
  release()
  await changing
  // The pop-out is first; it must not use up what the main window's page was given.
  expect(await popOut.run('pop after')).toBe('pop after')
  expect(await reloaded.run('main reloaded')).toBe('main reloaded')
  expect(app.authority.channelWindowId(popOut.identity().channelId)).toBe('pop-1')
  expect(app.authority.channelWindowId(reloaded.identity().channelId)).toBeUndefined()
  // A change the main window makes itself needs no reload: its own reply lets it go on.
  await reloaded.selectWorkspace()
  expect(await reloaded.run('main again')).toBe('main again')
  expect(app.mainReloads()).toBe(1)
})

test('revoking every channel ends a page at once and for good', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  app.at(13)
  await page.run('renewed')
  app.authority.revokeAllChannels()
  await expect(page.run('revoked')).rejects.toThrow()
  app.at(26)
  await expect(page.run('revoked')).rejects.toThrow('channel renewal refused')
  expect(app.runs).toEqual(['open', 'renewed'])
})

test('no channel credential, live or expired, renews itself or outlives its 12 hours', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  const first = { ...page.identity() }
  const renew = (init: RequestInit, origin = app.origin) =>
    fetch(`${app.origin}/__adea/renew`, { ...init, headers: { ...init.headers, origin } })
  const stolen = (context: string, credential: string) => ({
    channelId: first.channelId,
    credential,
    secret: first.clientSecret,
    context,
  })
  for (const hours of [1, 13]) {
    app.at(hours)
    for (const context of [RENEW_PROOF_CONTEXT, LEGACY_INVOKE_PROOF_CONTEXT])
      for (const credential of ['window', first.clientCredentialId])
        expect((await renew(sign(stolen(context, credential), app.now()))).ok).toBe(false)
  }
  await page.run('renewed')
  const old = await fetch(`${app.origin}/__adea/invoke`, {
    ...sign(
      stolen(LEGACY_INVOKE_PROOF_CONTEXT, first.clientCredentialId),
      app.now(),
      JSON.stringify({ cmd: 'adea_test', args: { n: 'stolen' } })
    ),
    headers: {
      ...sign(
        stolen(LEGACY_INVOKE_PROOF_CONTEXT, first.clientCredentialId),
        app.now(),
        JSON.stringify({ cmd: 'adea_test', args: { n: 'stolen' } })
      ).headers,
      origin: app.origin,
    },
  })
  expect(old.status).toBe(401)
  expect(app.runs).toEqual(['open', 'renewed'])
})

test('replayed renewals, spent or late bootstraps and other origins are refused', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  const own = {
    channelId: page.identity().channelId,
    credential: 'window',
    secret: page.replies[0]!.windowSecret!,
    context: RENEW_PROOF_CONTEXT,
  }
  const post = (path: string, init: RequestInit, origin: string | undefined = app.origin) =>
    fetch(`${app.origin}/__adea/${path}`, {
      ...init,
      headers: { ...init.headers, ...(origin ? { origin } : {}) },
    })
  const handshake = (bootstrap: string) =>
    post('handshake', {
      method: 'POST',
      body: JSON.stringify({
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap,
        supportedProtocolVersions: ['1'],
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date(app.now()).toISOString(),
        expiresAt: new Date(app.now() + 30_000).toISOString(),
      }),
    })
  app.at(13)
  for (const origin of ['https://evil.example', 'http://127.0.0.1:1', 'null'])
    expect((await post('renew', sign(own, app.now()), origin)).status).toBe(403)
  const request = sign(own, app.now())
  const granted = await post('renew', request)
  const { bootstrap } = (await granted.json()) as { bootstrap: string }
  expect((await post('renew', request)).status).toBe(401)
  expect((await post('renew', sign(own, app.now() - 60_000))).status).toBe(401)
  expect((await post('renew', { ...sign(own, app.now()), body: '{"a":1}' })).ok).toBe(false)
  // The window's own key opens nothing but a renewal.
  expect(
    (await post('invoke', sign({ ...own, context: LEGACY_INVOKE_PROOF_CONTEXT }, app.now()))).ok
  ).toBe(false)
  expect((await handshake(bootstrap)).ok).toBe(true)
  expect((await handshake(bootstrap)).status).toBe(403)
  const late = (await (await post('renew', sign(own, app.now()))).json()) as { bootstrap: string }
  app.at(13 + 61 / 3600)
  expect((await handshake(late.bootstrap)).status).toBe(403)
  // The original launch bootstrap was spent at the first load.
  expect((await handshake(page.launch)).status).toBe(403)
})

test('page scripts cannot read the window key by replacing WebCrypto or Response', async () => {
  const app = shell()
  const page = app.load()
  const importKey = crypto.subtle.importKey
  const json = Response.prototype.json
  const seen: string[] = []
  cleanups.push(() => {
    crypto.subtle.importKey = importKey
    Response.prototype.json = json
  })
  crypto.subtle.importKey = function (this: SubtleCrypto, ...input: unknown[]) {
    seen.push(Buffer.from(input[1] as Uint8Array).toString('base64url'))
    return Reflect.apply(importKey, crypto.subtle, input)
  } as typeof importKey
  Response.prototype.json = async function (this: Response) {
    const value: unknown = await json.call(this)
    seen.push(JSON.stringify(value))
    return value
  }
  await page.run('open')
  app.at(13)
  await page.run('renewed')
  // The test's own fetch wrapper reads the replies too; the page's bridge must not add to that.
  const key = page.replies[0]!.windowSecret!
  expect(seen.filter((value) => value === key)).toEqual([])
  expect(seen.filter((value) => value.includes(key))).toHaveLength(1)
})

test('page scripts cannot read the window key by replacing atob, String or Promise methods', async () => {
  const app = shell()
  const page = app.load()
  const seen: string[] = []
  const replaceMethod = (owner: object, name: string, method: (...input: never[]) => unknown) => {
    const native = Object.getOwnPropertyDescriptor(owner, name)!
    cleanups.push(() => void Object.defineProperty(owner, name, native))
    Object.defineProperty(owner, name, { ...native, value: method })
  }
  const { atob: decode } = globalThis
  const { replace } = String.prototype
  const { then } = Promise.prototype
  replaceMethod(globalThis, 'atob', (text: string) => {
    seen.push(text)
    return decode(text)
  })
  replaceMethod(String.prototype, 'replace', function (this: string, ...input: unknown[]) {
    seen.push(String(this))
    return Reflect.apply(replace, this, input)
  })
  type Settled = (value: unknown) => unknown
  replaceMethod(
    Promise.prototype,
    'then',
    function (this: unknown, done?: Settled, failed?: Settled) {
      const watched = (value: unknown) => {
        if (value && typeof value === 'object' && 'windowSecret' in value)
          seen.push(String(value.windowSecret))
        return typeof done === 'function' ? done(value) : value
      }
      return Reflect.apply(then, this, [watched, failed])
    }
  )
  await page.run('open')
  const key = page.replies[0]!.windowSecret!
  expect(key).toHaveLength(43)
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.filter((value) => value.includes(key.slice(0, 40)))).toEqual([])
})

test('output is kept when the page sleeps before its events moved to the renewed credential', async () => {
  const app = shell()
  const page = app.load()
  await page.run('open')
  const terminal = await app.openTerminal(page, 'build')
  const socket = page.window.WebSocket
  let refused = 0
  page.window.WebSocket = function () {
    refused += 1
    throw new Error('no connection')
  }
  app.at(11.5)
  await page.run('renews')
  await until(() => page.replies.length === 2 && refused > 0, 'the renewal and the failed move')
  terminal.write('one ')
  await until(() => terminal.text() === 'one ', 'the old socket')
  // Asleep for longer than either credential lasts. The next renewal leaves the socket's two behind.
  app.at(30)
  terminal.write('two ')
  await page.run('wakes')
  expect(page.replies).toHaveLength(3)
  terminal.write('three')
  page.window.WebSocket = socket
  await until(() => terminal.text() === 'one two three', 'the held output', 8_000)
  expect(terminal.ended).toEqual([])
}, 15_000)

test('a renewal the old page asked for before the main window loaded again is refused', async () => {
  const app = shell()
  const old = app.load()
  await old.run('old')
  const own = {
    channelId: old.identity().channelId,
    credential: 'window',
    secret: old.replies[0]!.windowSecret!,
    context: RENEW_PROOF_CONTEXT,
  }
  const { headers } = sign(own, app.now())
  const bootstrap = app.authority.renewChannel({
    headers: headers as Record<string, string>,
    body: '{}',
  })
  await app.load().run('reloaded')
  const late = {
    schemaVersion: 1,
    method: 'dev.runtime.handshake.v1',
    requestId: randomUUID(),
    bootstrap,
    supportedProtocolVersions: ['1'],
    nonce: Buffer.from(randomUUID()).toString('base64url'),
    issuedAt: new Date(app.now()).toISOString(),
    expiresAt: new Date(app.now() + 30_000).toISOString(),
  }
  expect(() => app.authority.handshake(late, { trusted: true })).toThrow('launch bootstrap')
})
