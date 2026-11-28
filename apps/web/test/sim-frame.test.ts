import { expect, test } from 'bun:test'
import { applySimFrameTheme, startSimFrame } from '../src/lib/sim-frame'

const parentOrigin = 'https://app.example'
const bridgeId = 'bridge_nonce_123456789'
const launch = {
  code: 'c'.repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  surface: 'hq',
}

function fixture(
  options: {
    exchange?: () => Promise<boolean>
    mount?: Parameters<typeof startSimFrame>[0]['mount']
    theme?: string
    prefersDark?: boolean
  } = {}
) {
  const themes: string[] = []
  const listeners = new Map<string, (event: unknown) => unknown>()
  const posts: unknown[] = []
  let mounted = 0
  let unmounted = 0
  const parent = {
    postMessage(value: unknown, origin: string) {
      posts.push({ value, origin })
    },
  }
  const window = {
    parent,
    location: {
      hash:
        '#' +
        new URLSearchParams({
          parentOrigin,
          bridgeId,
          scene: 'work',
          ...(options.theme === undefined ? {} : { theme: options.theme }),
        }),
      pathname: '/frame',
    },
    matchMedia: (query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' && options.prefersDark === true,
    }),
    history: { replaceState() {} },
    addEventListener(type: string, listener: (event: unknown) => unknown) {
      listeners.set(type, listener)
    },
    removeEventListener(type: string) {
      listeners.delete(type)
    },
  } as unknown as Window
  const stop = startSimFrame({
    window,
    parentOrigins: [parentOrigin],
    exchange: options.exchange ?? (async () => true),
    applyTheme: (theme) => themes.push(theme),
    mount:
      options.mount ??
      (async (_, scene) => {
        expect(scene).toBe('work')
        mounted++
        return {
          unmount() {
            unmounted++
          },
        }
      }),
  })
  const message = (
    type: string,
    payload: unknown = {},
    origin = parentOrigin,
    source: unknown = parent
  ) =>
    listeners.get('message')?.({
      origin,
      source,
      data: { channel: 'adea.agent-sim.bridge', version: 1, bridgeId, type, payload },
    })
  return { message, stop, posts, themes, mounted: () => mounted, unmounted: () => unmounted }
}

test('frame starts in the fragment theme, else the system preference', () => {
  expect(fixture({ theme: 'dark' }).themes).toEqual(['dark'])
  expect(fixture({ theme: 'light', prefersDark: true }).themes).toEqual(['light'])
  expect(fixture({ prefersDark: true }).themes).toEqual(['dark'])
  expect(fixture({ theme: 'sepia' }).themes).toEqual(['light'])
})

test('frame applies host.theme before and after launch, from the exact host only', async () => {
  const f = fixture({ theme: 'light' })
  await f.message('host.theme', { theme: 'dark' })
  expect(f.themes).toEqual(['light', 'dark'])
  await f.message('host.launch', launch)
  expect(f.mounted()).toBe(1)
  await f.message('host.theme', { theme: 'light' })
  await f.message('host.theme', { theme: 'dark' }, 'https://foreign.example')
  await f.message('host.theme', { theme: 'dark' }, parentOrigin, {})
  await f.message('host.theme', { theme: 'blue' })
  expect(f.themes).toEqual(['light', 'dark', 'light'])
  f.stop()
  await f.message('host.theme', { theme: 'dark' })
  expect(f.themes).toEqual(['light', 'dark', 'light'])
})

test('applySimFrameTheme sets the dark class, data-theme and color-scheme', () => {
  const classes = new Set<string>()
  const root = {
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
    },
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
  }
  const doc = { documentElement: root } as unknown as Document
  applySimFrameTheme(doc, 'dark')
  expect([...classes]).toEqual(['dark'])
  expect(root.dataset.theme).toBe('dark')
  expect(root.style.colorScheme).toBe('dark')
  applySimFrameTheme(doc, 'light')
  expect([...classes]).toEqual([])
  expect(root.dataset.theme).toBe('light')
  expect(root.style.colorScheme).toBe('light')
})

test('frame ignores foreign hosts and duplicates; successful mount is disposed once', async () => {
  const f = fixture()
  await f.message('host.launch', launch, 'https://foreign.example')
  expect(f.mounted()).toBe(0)
  await f.message('host.launch', launch)
  await f.message('host.launch', launch)
  expect(f.mounted()).toBe(1)
  await f.message('host.dispose')
  f.stop()
  expect(f.unmounted()).toBe(1)
})

test('failed exchange never requests private runtime bytes', async () => {
  const f = fixture({ exchange: async () => false })
  await f.message('host.launch', launch)
  expect(f.mounted()).toBe(0)
  expect(f.posts).toContainEqual({
    origin: parentOrigin,
    value: {
      channel: 'adea.agent-sim.bridge',
      version: 1,
      bridgeId,
      type: 'frame.error',
      payload: { code: 'launch_rejected' },
    },
  })
})

test('dispose fences a pending mount and unmounts its late result', async () => {
  let finish!: (handle: { unmount(): void }) => void
  let unmounted = 0
  const f = fixture({
    mount: () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  })
  const pending = f.message('host.launch', launch)
  await Promise.resolve()
  f.stop()
  finish({
    unmount() {
      unmounted++
    },
  })
  await pending
  expect(unmounted).toBe(1)
  expect(f.posts).toHaveLength(1)
})

test('frame save waits for the exact authenticated host result and disposal fails an open save', async () => {
  let actions!: Parameters<Parameters<typeof startSimFrame>[0]['mount']>[3]
  const f = fixture({
    mount: async (_, __, ___, next) => {
      actions = next
      return { unmount() {} }
    },
  })
  await f.message('host.launch', { ...launch, surface: 'character-designer' })
  const pending = actions.saveCharacter('avatar-id')
  expect(f.posts.at(-1)).toMatchObject({
    value: {
      type: 'frame.character.save',
      payload: { requestId: 'save1', character: 'avatar-id' },
    },
  })
  await f.message(
    'host.character.save.result',
    { requestId: 'save1', saved: true },
    'https://foreign.example'
  )
  await f.message('host.character.save.result', { requestId: 'different', saved: true })
  await f.message('host.character.save.result', { requestId: 'save1', saved: true })
  expect(await pending).toBe(true)
  const abandoned = actions.saveCharacter('avatar-two')
  f.stop()
  expect(await abandoned).toBe(false)
  expect(await actions.saveCharacter('avatar-three')).toBe(false)
})

test('HQ requests a host designer transition without changing its own URL', async () => {
  let actions!: Parameters<Parameters<typeof startSimFrame>[0]['mount']>[3]
  const f = fixture({
    mount: async (_, __, ___, next) => {
      actions = next
      return { unmount() {} }
    },
  })
  await f.message('host.launch', launch)
  actions.navigate('character-designer')
  expect(f.posts.at(-1)).toMatchObject({
    value: {
      type: 'frame.navigate',
      payload: { target: 'character-designer', requestId: 'navigate1' },
    },
  })
})

const sceneEntity = {
  id: 'workspace:ws-1',
  kind: 'workspace',
  label: 'Home',
  status: 'idle',
  animation: 'rest',
  tone: 'neutral',
  rect: { x: 0, y: 0, width: 240, height: 150 },
}
const sceneSnapshot = (revision: number, extra: Record<string, unknown> = {}) => ({
  sceneVersion: 1,
  workspaceId: 'ws-1',
  revision,
  part: 1,
  parts: 1,
  entities: [sceneEntity],
  ...extra,
})
const frameValue = (type: string, payload: unknown) => ({
  origin: parentOrigin,
  value: { channel: 'adea.agent-sim.bridge', version: 1, bridgeId, type, payload },
})

test('scene messages reach a running engine only after validation, and its answers go to the host', async () => {
  const received: unknown[] = []
  let answer!: (message: { type: 'frame.scene.ack'; payload: { revision: number } }) => void
  const f = fixture({
    mount: async (_launch, _scene, _close, actions) => {
      answer = actions.scene
      return { unmount() {}, scene: { receive: (message) => received.push(message) } }
    },
  })
  await f.message('host.scene.snapshot', sceneSnapshot(1))
  expect(received).toHaveLength(0)
  await f.message('host.launch', launch)
  await f.message('host.scene.snapshot', sceneSnapshot(2))
  expect(received).toEqual([{ type: 'host.scene.snapshot', payload: sceneSnapshot(2) }])
  answer({ type: 'frame.scene.ack', payload: { revision: 2 } })
  expect(f.posts.at(-1)).toEqual(frameValue('frame.scene.ack', { revision: 2 }))

  const posted = f.posts.length
  await f.message('host.scene.snapshot', sceneSnapshot(3), 'https://foreign.example')
  await f.message('host.scene.snapshot', sceneSnapshot(3), parentOrigin, {})
  expect(f.posts).toHaveLength(posted)
  await f.message('host.scene.snapshot', sceneSnapshot(3, { extra: true }))
  expect(f.posts.at(-1)).toEqual(frameValue('frame.scene.nack', { revision: 3, code: 'invalid' }))
  await f.message('host.scene.diff', { ...sceneSnapshot(4), sceneVersion: 2 })
  expect(f.posts.at(-1)).toEqual(
    frameValue('frame.scene.nack', { revision: 4, code: 'version_unsupported' })
  )
  await f.message('host.scene.snapshot', sceneSnapshot(5, { entities: 'x'.repeat(70_000) }))
  expect(f.posts.at(-1)).toEqual(frameValue('frame.scene.nack', { revision: 5, code: 'too_large' }))
  const before = f.posts.length
  await f.message('host.scene.snapshot', { revision: 'six' })
  expect(f.posts).toHaveLength(before)
  expect(received).toHaveLength(1)
  f.stop()
  await f.message('host.scene.snapshot', sceneSnapshot(7))
  expect(received).toHaveLength(1)
})

test('an engine without the scene channel refuses scene messages as unsupported', async () => {
  const f = fixture()
  await f.message('host.launch', launch)
  await f.message('host.scene.snapshot', sceneSnapshot(1))
  expect(f.posts.at(-1)).toEqual(
    frameValue('frame.scene.nack', { revision: 1, code: 'version_unsupported' })
  )
})
