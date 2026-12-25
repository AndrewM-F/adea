// A session that could not be read is not a sign-out: the page says so and is tried again, where
// sending the person to sign in would tell them they were signed out.
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { Effect } from 'effect'
import { sessionUnavailableDocument } from '../src/start/http-policy'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))
const { readRemoteEntryAccessEffect, readWorkspaceEntryAccessEffect } =
  await import('../src/server/workspace-entry-access')

const dependencies = {
  environment: { ADEA_ALLOWED_EMAILS: 'person@example.test' },
  authConnectionString: () => undefined,
}
afterEach(() => mock.restore())

test.each([
  ['Octy’s pages', readRemoteEntryAccessEffect],
  ['the workspace', readWorkspaceEntryAccessEffect],
] as const)('%s tell a failed read from a missing session', async (_name, read) => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const answer = (email: () => Promise<string | null>) =>
    Effect.runPromise(read(dependencies, email))
  expect(
    await answer(async () => {
      throw new Error('Usage limit for account exceeded')
    })
  ).toBe('unavailable')
  expect(logged).toHaveBeenCalledTimes(1)
  expect(await answer(async () => null)).toBe('sign-in')
  expect(await answer(async () => 'person@example.test')).toBe('allowed')
  expect(await answer(async () => 'other@example.test')).toBe('denied')
})

test('the page is a 503 that is never stored, and keeps a refreshed session cookie', async () => {
  const page = sessionUnavailableDocument(new Request('https://octy.test/home'), ['a=1; Path=/'])
  expect(page.status).toBe(503)
  expect(page.headers.get('location')).toBeNull()
  expect(page.headers.get('cache-control')).toBe('private, no-store')
  expect(page.headers.get('set-cookie')).toBe('a=1; Path=/')
  expect(await page.text()).toContain("This doesn't sign you out")
  const head = sessionUnavailableDocument(new Request('https://octy.test/home', { method: 'HEAD' }))
  expect([head.status, await head.text()]).toEqual([503, ''])
})
