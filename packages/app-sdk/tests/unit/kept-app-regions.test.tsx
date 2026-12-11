// Kept regions and app modes: a kept view mounts the first time it shows (or is woken), then stays,
// hidden, while another one shows; a mode follows the open app only while its owner shows. The DOM
// is registered before Solid loads because its browser build decides what it is when imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush, onCleanup } = await import('solid-js')
const { defineApp, fullWidth } = await import('../../src/define')
const { createAppHost, useAppActive, useAppHost } = await import('../../src/host')
const { KeptAppRegions, createAppModes, preloadAppRegion } = await import('../../src/shell')

type AppDefinition = import('../../src/define').AppDefinition

const Icon = () => null
const disposers: Array<() => void> = []
let mounts: string[] = []
let unmounts: string[] = []

/** A view that records its mounts and shows whether its host says it is on screen. */
function KeptView() {
  const host = useAppHost()
  const active = useAppActive()
  mounts.push(host.app.id)
  onCleanup(() => unmounts.push(host.app.id))
  return <p data-view={host.app.id}>{active() ? 'on screen' : 'hidden'}</p>
}

/** A kept app drawing its own `KeptView` (one loader per app, as a real app has). */
function keptApp(id: string): AppDefinition {
  return defineApp({
    id,
    name: id,
    description: `${id} view`,
    icon: Icon,
    surface: 'agent',
    layout: fullWidth,
    keepMounted: true,
    main: async () => KeptView,
  })
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  mounts = []
  unmounts = []
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const kept = () =>
  [...document.querySelectorAll('.workspace-view-keepalive')].map((node) => [
    node.querySelector('[data-view]')?.getAttribute('data-view'),
    node.hasAttribute('data-kept-hidden'),
  ])

describe('KeptAppRegions', () => {
  test('mounts a view when it first shows and keeps it, hidden, behind the next one', async () => {
    const agent = keptApp('agent')
    const virtual = keptApp('virtual')
    const other = keptApp('other')
    await Promise.all([agent, virtual, other].map((app) => preloadAppRegion(app)))
    const [apps, setApps] = createSignal<readonly AppDefinition[]>([agent, virtual, other])
    const [showing, setShowing] = createSignal<string | undefined>('virtual')
    const hosts = new Map(
      [agent, virtual, other].map((app) => [
        app.id,
        createAppHost({ app, active: () => showing() === app.id }),
      ])
    )
    const root = document.createElement('div')
    document.body.append(root)
    disposers.push(
      render(
        () => (
          <KeptAppRegions apps={apps()} showing={showing()} host={(app) => hosts.get(app.id)!} />
        ),
        root
      )
    )
    flush()
    expect(kept()).toEqual([['virtual', false]])

    setShowing('agent')
    flush()
    // In the order they first showed, each hidden but the one on screen.
    expect(kept()).toEqual([
      ['virtual', true],
      ['agent', false],
    ])
    expect(document.querySelector('[data-view="virtual"]')?.textContent).toBe('hidden')

    // Nothing kept on screen (another view shows): both stay, hidden, and nothing remounts.
    setShowing(undefined)
    flush()
    expect(kept()).toEqual([
      ['virtual', true],
      ['agent', true],
    ])
    setShowing('virtual')
    flush()
    expect(mounts).toEqual(['virtual', 'agent'])
    expect(unmounts).toEqual([])

    // An app turned off leaves.
    setApps([virtual, other])
    flush()
    expect(kept()).toEqual([['virtual', false]])
    expect(unmounts).toEqual(['agent'])
  })

  test('a woken view mounts hidden before it ever shows', async () => {
    const agent = keptApp('agent')
    await preloadAppRegion(agent)
    const [wake, setWake] = createSignal<readonly string[]>([])
    const root = document.createElement('div')
    document.body.append(root)
    disposers.push(
      render(
        () => (
          <KeptAppRegions
            apps={[agent]}
            showing={undefined}
            wake={wake()}
            host={(app) => createAppHost({ app, active: () => false })}
          />
        ),
        root
      )
    )
    flush()
    expect(kept()).toEqual([])
    setWake(['agent'])
    flush()
    expect(kept()).toEqual([['agent', true]])
    // Waking is once: the view stays after the request is done.
    setWake([])
    flush()
    expect(kept()).toEqual([['agent', true]])
  })
})

describe('createAppModes', () => {
  test('an owner takes the mode the open app asks only while it shows', () => {
    // The writes stay outside the root: a write in an owned scope throws in Solid's dev build.
    const [showing, setShowing] = createSignal<string | undefined>('agent')
    const [requested, setRequested] = createSignal<AppDefinition['modeOf']>()
    const mode = createRoot((dispose) => {
      disposers.push(dispose)
      return createAppModes({ showing, requested })
    })
    flush()
    expect(mode('agent')).toBeUndefined()

    // Kanban opens: Agent shows in its board mode.
    setRequested({ app: 'agent', mode: 'board' })
    flush()
    expect(mode('agent')).toBe('board')

    // Leaving Kanban for Dev hides Agent: it keeps the board rather than rebuilding behind Dev.
    setShowing('dev')
    setRequested(undefined)
    flush()
    expect(mode('agent')).toBe('board')
    expect(mode('dev')).toBeUndefined()

    // Opening Agent itself shows it in no mode.
    setShowing('agent')
    flush()
    expect(mode('agent')).toBeUndefined()
  })
})
