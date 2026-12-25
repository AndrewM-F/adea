// The mounted parts: an address that names a view opens its session with the views beside it, and
// closing them takes the view out of the address again.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamConnection } from '@adea-ai/types/roam/core'

import type { RoamAgentOps } from '../../src/roam/areas'
import type { RoamHost, RoamOpened } from '../../src/roam/session-host'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, Show } = await import('solid-js')
const { RoamRouteProvider } = await import('../../src/roam/route')
const { linkToView, RoamSessionViews } = await import('../../src/roam/views/session-views')
const { RoamShellLink } = await import('../../src/roam/shell-link')
const { fakeRoam, settle } = await import('./roam-fake')
const { until } = await import('./until')

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const show = (view: () => unknown) => {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(view as never, root))
  return root
}

const connection = (identity: () => unknown = () => ({ personId: 'me' })) =>
  fakeRoam<RoamAgentOps>({ 'roam.identity': identity }, ({ op, input, handlers }) => {
    if (op === 'views.things') handlers.onEvent([])
    if (op === 'views.locate')
      handlers.onEvent({
        kind: 'ready',
        path: [],
        thing: { thing: input.thing, kind: 'other', name: 'Plan', openable: true, ticks: [] },
      })
  })

function address(initial?: string) {
  const [view, setView] = createSignal<string | undefined>(initial)
  const replaced: boolean[] = []
  return {
    view,
    setView,
    replaced,
    route: {
      view,
      setView: (next: string | undefined, { replace }: { replace: boolean }) => {
        replaced.push(replace)
        setView(next)
      },
    },
  }
}

test('the view in the address shows, and closing the views clears the address', async () => {
  const { roam, live } = connection()
  const at = address('s1/doc')
  const [open, setOpen] = createSignal(true)
  const [target, setTarget] = createSignal({ session: 's1' })
  const session = () => target().session
  const root = show(() => (
    <RoamRouteProvider value={() => at.route}>
      <Show when={open()}>
        <RoamSessionViews
          roam={roam as unknown as RoamConnection<never>}
          session={session()}
          conversation="1"
        />
      </Show>
    </RoamRouteProvider>
  ))
  await until(() => root.textContent?.includes('No view for this yet') === true)
  expect(live('views.locate').map(({ input }) => input)).toEqual([
    { workspace: 's1', thing: 'doc' },
  ])
  // The host tells the same session again, as after a link to another of its views.
  setTarget({ session: 's1' })
  flush()
  await settle()
  expect(at.view()).toBe('s1/doc')
  setOpen(false)
  flush()
  await settle()
  expect(at.view()).toBeUndefined()
  expect(at.replaced.at(-1)).toBe(true)
})

test('a view of another session in the address is left alone', async () => {
  const { roam, live } = connection()
  const at = address('s2/doc')
  const root = show(() => (
    <RoamRouteProvider value={() => at.route}>
      <RoamSessionViews
        roam={roam as unknown as RoamConnection<never>}
        session="s1"
        conversation="1"
      />
    </RoamRouteProvider>
  ))
  await until(() => root.textContent?.includes('Nothing to open yet') === true)
  expect(live('views.locate')).toEqual([])
  expect(at.view()).toBe('s2/doc')
})

test('without the person there is no arrangement to show, and it can be tried again', async () => {
  let answers = false
  const { roam } = connection(() => {
    if (!answers) throw new Error('gone')
    return { personId: 'me' }
  })
  const root = show(() => (
    <RoamSessionViews
      roam={roam as unknown as RoamConnection<never>}
      session="s1"
      conversation="1"
    />
  ))
  await until(() => root.textContent?.includes('The views did not open') === true)
  answers = true
  root.querySelector('button')!.click()
  await until(() => root.textContent?.includes('Nothing to open yet') === true)
})

test('a link opens its session once, keeps the open conversation and can be followed again', async () => {
  const { roam } = connection()
  const at = address('s1/doc')
  const [opened, open] = createSignal<RoamOpened | undefined>()
  const made: RoamOpened[] = []
  const host = { roam: () => roam, needsYou: () => new Set(), opened, open } as unknown as RoamHost
  show(() => (
    <RoamShellLink
      host={host}
      route={at.route}
      onOpen={(next) => {
        made.push(next)
        open(next)
      }}
    />
  ))
  flush()
  expect(made).toEqual([{ kind: 'session', session: 's1', side: 'views' }])
  // Closed: the same link must be able to open the views again.
  at.setView(undefined)
  flush()
  expect(opened()).toMatchObject({ session: 's1', side: undefined })
  open({ kind: 'session', session: 's1', conversation: 'sub' })
  at.setView('s1/other')
  flush()
  expect(opened()).toEqual({ kind: 'session', session: 's1', conversation: 'sub', side: 'views' })
  expect(made).toHaveLength(1)
  at.setView('s2')
  flush()
  expect(made.at(-1)).toEqual({ kind: 'session', session: 's2', side: 'views' })
})

test('a copied link is the app address with the view in it', () => {
  window.happyDOM.setURL('https://adea.test/?view=agent&roam=old')
  const link = new URL(linkToView({ workspace: 's1', thing: 'doc' }))
  expect(link.searchParams.get('view')).toBe('agent')
  expect(link.searchParams.get('roam')).toBe('s1/doc')
})

const focused = () => {
  const saved = localStorage.getItem(localStorage.key(0)!)
  return (JSON.parse(saved!) as { focusedLeafId: string }).focusedLeafId
}

test('an empty pane keeps the focus when another part of the address changes', async () => {
  const { roam } = connection()
  const [search, setSearch] = createSignal({ roam: 's1/doc' as string | undefined })
  const root = show(() => (
    <RoamRouteProvider
      value={() => ({
        view: () => search().roam,
        setView: (next: string | undefined) => void setSearch({ roam: next }),
      })}
    >
      <RoamSessionViews
        roam={roam as unknown as RoamConnection<never>}
        session="s1"
        conversation="1"
      />
    </RoamRouteProvider>
  ))
  await until(() => root.textContent?.includes('No view for this yet') === true)
  root.querySelector<HTMLButtonElement>('button[aria-label="Split Right: Plan"]')!.click()
  await until(() => root.textContent?.includes('Nothing to open yet') === true)
  const empty = focused()
  setSearch({ roam: 's1/doc' })
  flush()
  await settle()
  expect(focused()).toBe(empty)
})
