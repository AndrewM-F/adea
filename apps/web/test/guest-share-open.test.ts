import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/guest' })

const { newGuestShareSecret, sealGuestText } = await import('@adea-ai/api-client/guest-shares')
const { guestBinding, openGuestShare, suggestToOwner, takeGuestLink } =
  await import('../src/lib/guest-share-open')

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

test('keeps one binding secret per share in this browser', () => {
  const first = guestBinding(SHARE, localStorage)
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
  expect(await suggestToOwner(link, 'b'.repeat(43), 'Again.', answer(429, {}))).toBe('too_many')
  for (const body of sent) expect(body).not.toContain(link.key)
  expect(sent.at(-1)).not.toContain('Again.')
})
