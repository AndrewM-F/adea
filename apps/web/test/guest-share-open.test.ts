import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/guest' })

const { newGuestShareSecret, sealGuestText } = await import('@adea-ai/api-client/guest-shares')
const {
  forgetGuestLink,
  guestBinding,
  keptGuestBinding,
  openGuestShare,
  suggestToOwner,
  takeGuestLink,
} = await import('../src/lib/guest-share-open')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SHARE = '00000000-0000-4000-8000-000000000001'

test('takes the link from the fragment once and clears it from the address bar', () => {
  const token = newGuestShareSecret()
  const key = newGuestShareSecret()
  window.history.replaceState(null, '', `/guest#${SHARE}.${token}.${key}`)
  expect(takeGuestLink(window)).toEqual({ shareId: SHARE, token, key })
  expect(window.location.hash).toBe('')
  // A reload in the same tab still opens it.
  expect(takeGuestLink(window)?.key).toBe(key)
})

test('keeps one binding secret per share in this browser, made only when the guest opens it', () => {
  expect(keptGuestBinding(SHARE, localStorage)).toBeUndefined()
  const first = guestBinding(SHARE, localStorage)
  expect(keptGuestBinding(SHARE, localStorage)).toBe(first)
  expect(guestBinding(SHARE, localStorage)).toBe(first)
  expect(guestBinding('00000000-0000-4000-8000-000000000002', localStorage)).not.toBe(first)
})

test('opens the snapshot with the key and never sends the key', async () => {
  const link = { shareId: SHARE, token: newGuestShareSecret(), key: newGuestShareSecret() }
  const snapshot = { v: 1, title: 'Login bug', sharedBy: 'Sam', messages: [] }
  const sealed = await sealGuestText(link.key, 'snapshot', JSON.stringify(snapshot))
  const sent: string[] = []
  const answer = (status: number, body: unknown) => async (_path: string, init: RequestInit) => {
    sent.push(String(init.body))
    return Response.json(body, { status })
  }
  const opened = await openGuestShare(
    link,
    'b'.repeat(43),
    answer(200, { sealed, expiresAt: '2026-12-16T00:00:00.000Z', allowFeedback: true })
  )
  expect(opened).toEqual({
    status: 'open',
    opened: { snapshot, expiresAt: '2026-12-16T00:00:00.000Z', allowFeedback: true },
  })
  expect(await openGuestShare(link, 'b'.repeat(43), answer(404, {}))).toEqual({ status: 'gone' })
  // A changed key cannot open it.
  const tampered = { ...link, key: newGuestShareSecret() }
  expect(
    await openGuestShare(
      tampered,
      'b'.repeat(43),
      answer(200, { sealed, expiresAt: '2026-12-16T00:00:00.000Z', allowFeedback: false })
    )
  ).toEqual({ status: 'gone' })
  expect(await suggestToOwner(link, 'b'.repeat(43), 'Try this.', answer(202, {}))).toBe('sent')
  expect(
    await suggestToOwner(
      link,
      'b'.repeat(43),
      'Again.',
      answer(429, { code: 'guest_feedback_limit' })
    )
  ).toBe('too_many')
  // The address's own budget is not the share's suggestions being full.
  expect(
    await suggestToOwner(link, 'b'.repeat(43), 'Later.', answer(429, { code: 'too_many_requests' }))
  ).toBe('unreachable')
  for (const body of sent) expect(body).not.toContain(link.key)
  expect(sent.at(-1)).not.toContain('Later.')
})

test('a recheck says so; an open does not', async () => {
  const link = { shareId: SHARE, token: newGuestShareSecret(), key: newGuestShareSecret() }
  const bodies: Record<string, unknown>[] = []
  const answer = async (_path: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    return Response.json({}, { status: 404 })
  }
  await openGuestShare(link, 'b'.repeat(43), answer)
  await openGuestShare(link, 'b'.repeat(43), answer, { recheck: true })
  expect(bodies[0]).not.toHaveProperty('recheck')
  expect(bodies[1]).toMatchObject({ recheck: true })
  // An address over its budget is a connection problem to the guest, not a gone link.
  expect(
    await openGuestShare(link, 'b'.repeat(43), async () => Response.json({}, { status: 429 }))
  ).toEqual({ status: 'unreachable' })
})

test('a link that answered 404 leaves nothing in this origin that could open it again', () => {
  const token = newGuestShareSecret()
  const key = newGuestShareSecret()
  window.history.replaceState(null, '', `/guest#${SHARE}.${token}.${key}`)
  expect(takeGuestLink(window)?.key).toBe(key)
  const binding = guestBinding(SHARE, localStorage)
  const other = guestBinding('00000000-0000-4000-8000-000000000009', localStorage)
  forgetGuestLink(SHARE, sessionStorage, localStorage)
  expect(takeGuestLink(window)).toBeUndefined()
  expect(keptGuestBinding(SHARE, localStorage)).toBeUndefined()
  expect(keptGuestBinding(SHARE, localStorage)).not.toBe(binding)
  // Another share's binding is not this refusal's business.
  expect(keptGuestBinding('00000000-0000-4000-8000-000000000009', localStorage)).toBe(other)
})
