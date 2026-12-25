// What HQ shows when the launch is refused or fails. A signed-out launch answers 403 denied
// unauthenticated, which the client used to throw, so HQ said the service did not respond. The
// real API client runs here against a stubbed fetch, so the status code mapping is covered end to
// end. The DOM is registered before Solid loads because its browser build decides what it is when
// it is imported.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createApiClient } = await import('@adea-ai/api-client')
const { workspaceStore } = await import('@adea-ai/state')
const { HostedSimEntry } = await import('../src/components/hosted-sim-entry')
const { CharacterDesignerEntry } = await import('../src/components/character-designer-entry')
const { RoomDesignerEntry } = await import('../src/components/room-designer-entry')

let dispose: (() => void) | undefined
beforeEach(() => {
  workspaceStore.getState().setSelectedWorkspaceId('workspace-1')
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  workspaceStore.getState().setSelectedWorkspaceId(null)
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mount(launch: () => Promise<Response>, surface: 'hq' | 'room' | 'character' = 'hq') {
  const signIns = { count: 0 }
  const client = createApiClient({
    fetchImpl: (async (url: string | URL | Request) =>
      String(url).endsWith('/sim/config')
        ? Response.json({ frameOrigin: 'https://sim.example.com' })
        : launch()) as typeof fetch,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const onSignIn = () => void (signIns.count += 1)
  const surfaces = {
    hq: () => <HostedSimEntry client={client} onSignIn={onSignIn} />,
    room: () => (
      <RoomDesignerEntry
        client={client}
        initialCharacter=""
        initialScene="home"
        onClose={() => {}}
        onOpenAgent={() => {}}
        onSignIn={onSignIn}
      />
    ),
    character: () => (
      <CharacterDesignerEntry
        client={client}
        initialCharacter=""
        onClose={() => {}}
        onSignIn={onSignIn}
      />
    ),
  }
  dispose = render(surfaces[surface], host)
  await settle()
  const notice = () => host.querySelector('[data-agent-sim-notice]')
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  return { host, notice, button, signIns }
}

const denied = (status: number, body: unknown) => async () => Response.json(body, { status })

test('a signed-out launch asks to sign in, with the Sign in action', async () => {
  const sim = await mount(denied(403, { status: 'denied', reason: 'unauthenticated' }))
  expect(sim.notice()?.textContent).toContain('Sign in to use Agent Sim')
  expect(sim.notice()?.textContent).not.toContain('did not respond')
  expect(sim.button('Try again')).toBeUndefined()
  sim.button('Sign in')!.click()
  expect(sim.signIns.count).toBe(1)
})

test.each(['room', 'character'] as const)(
  'a signed-out %s designer offers the Sign in action too',
  async (surface) => {
    const sim = await mount(denied(403, { status: 'denied', reason: 'unauthenticated' }), surface)
    expect(sim.notice()?.textContent).toContain(`Sign in to use the ${surface} designer`)
    sim.button('Sign in')!.click()
    expect(sim.signIns.count).toBe(1)
  }
)

test('a 401 launch is signed out too', async () => {
  const sim = await mount(denied(401, { error: 'unauthorized' }))
  expect(sim.notice()?.textContent).toContain('Sign in to use Agent Sim')
  expect(sim.button('Sign in')).toBeDefined()
})

test.each([
  ['a 403 not entitled', denied(403, { status: 'denied', reason: 'not_entitled' })],
  ['a 403 with no reason', denied(403, { error: 'forbidden' })],
  ['a 200 not entitled', denied(200, { status: 'denied', reason: 'not_entitled' })],
])('%s says the account does not include Agent Sim', async (_name, launch) => {
  const sim = await mount(launch)
  expect(sim.notice()?.textContent).toContain('Agent Sim is not included in this account')
  expect(sim.notice()?.textContent).not.toContain('did not respond')
  expect(sim.button('Sign in')).toBeUndefined()
  expect(sim.button('Try again')).toBeUndefined()
})

test.each([
  [
    'a network failure',
    async () => {
      throw new TypeError('Failed to fetch')
    },
  ],
  [
    'a timeout',
    async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    },
  ],
  ['a server error', async () => Response.json({ error: 'internal' }, { status: 500 })],
])('%s keeps the service did not respond notice', async (_name, launch) => {
  const sim = await mount(launch)
  expect(sim.notice()?.textContent).toContain('Agent Sim is unavailable right now')
  expect(sim.notice()?.textContent).toContain('The Agent Sim service did not respond.')
  expect(sim.button('Try again')).toBeDefined()
  expect(sim.button('Sign in')).toBeUndefined()
})
