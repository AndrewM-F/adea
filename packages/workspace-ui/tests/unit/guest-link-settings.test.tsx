// Settings › Workspace › General › Guest links (adea#409 F5): drawn for owners and admins only,
// the switch posts the new state, and the trail reads in words.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { GuestLinkSettings, guestLinkEventText, readGuestLinkPolicy } =
  await import('../../src/guest-link-settings')
const { ApiClientError } = await import('@adea-ai/api-client')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WORKSPACE = '00000000-0000-4000-8000-00000000000a'
const event = (kind: string, actorName: string | null, ownerName: string | null) =>
  ({ id: kind, kind, shareId: null, actorName, ownerName, at: '2026-12-18T10:00:00.000Z' }) as never

test('a person who is not an owner or admin sees nothing', async () => {
  const client = {
    async relayJson<T>(): Promise<T> {
      throw new ApiClientError('Not found', 404, 'not_found')
    },
  }
  expect(await readGuestLinkPolicy(client, WORKSPACE)).toBe('hidden')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <GuestLinkSettings client={client} workspaceId={WORKSPACE} />, host)
  await settle()
  expect(host.textContent).toBe('')
})

test('an admin turns links off, and the trail shows what happened', async () => {
  const calls: { path: string; method: string; body?: string }[] = []
  let enabled = true
  const client = {
    async relayJson<T>(path: string, init: RequestInit): Promise<T> {
      calls.push({ path, method: String(init.method), body: init.body as string | undefined })
      if (init.method === 'POST') enabled = JSON.parse(String(init.body)).enabled
      return {
        policy: {
          enabled,
          events: enabled ? [event('created', 'Ana', 'Ana')] : [event('disabled', 'Bo', null)],
        },
      } as T
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <GuestLinkSettings client={client} workspaceId={WORKSPACE} />, host)
  await settle()
  expect(host.textContent).toContain('Allow guest links')
  expect(host.textContent).toContain('Ana made a guest link')
  const toggle = host.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!
  expect(toggle).toBeTruthy()
  toggle.click()
  await settle()
  expect(calls.map(({ path, method }) => [path, method])).toEqual([
    [`/v1/workspaces/${WORKSPACE}/guest-share-policy`, 'GET'],
    [`/v1/workspaces/${WORKSPACE}/guest-share-policy`, 'POST'],
  ])
  expect(JSON.parse(calls[1]!.body!)).toEqual({ enabled: false })
  expect(host.textContent).toContain('Bo turned guest links off')
})

test('a switch still saving when another workspace is shown leaves that one as it is', async () => {
  const OTHER = '00000000-0000-4000-8000-00000000000b'
  let finish: (() => void) | undefined
  const client = {
    async relayJson<T>(path: string, init: RequestInit): Promise<T> {
      if (init.method === 'POST') {
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return { policy: { enabled: false, events: [] } } as T
      }
      return { policy: { enabled: true, events: [event('created', path, null)] } } as T
    },
  }
  const [workspaceId, setWorkspaceId] = createSignal(WORKSPACE)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <GuestLinkSettings client={client} workspaceId={workspaceId()} />, host)
  await settle()
  host.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!.click()
  await settle()
  setWorkspaceId(OTHER)
  flush()
  await settle()
  finish?.()
  await settle()
  expect(host.textContent).toContain('made a guest link')
})

test('every kind of event reads in words, with a stand-in for a deleted account', () => {
  expect(guestLinkEventText(event('opened', null, 'Ana'))).toBe('A guest opened a link from Ana')
  expect(guestLinkEventText(event('revoked', 'Ana', 'Ana'))).toBe('Ana revoked a guest link')
  expect(guestLinkEventText(event('revoked', 'Bo', 'Ana'))).toBe('Bo stopped a link from Ana')
  expect(guestLinkEventText(event('revoked', null, null))).toBe(
    'A link from a former member was stopped automatically'
  )
  expect(guestLinkEventText(event('closed', null, 'Ana'))).toBe(
    'A link from Ana closed after opens from other browsers'
  )
  expect(guestLinkEventText(event('enabled', 'Bo', null))).toBe('Bo turned guest links on')
  expect(guestLinkEventText(event('created', null, null))).toBe('A former member made a guest link')
})
