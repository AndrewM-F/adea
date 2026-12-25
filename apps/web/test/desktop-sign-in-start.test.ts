import { expect, test } from 'bun:test'

import {
  DESKTOP_BROWSER_OPEN_FAILED,
  desktopSignInStartFailureMessage,
  startDesktopBrowserSignIn,
} from '../src/lib/desktop-sign-in-start'

const LINK = 'https://adea.example/api/auth/desktop/authorize?state=s'

test('a browser that opened needs no link', async () => {
  const calls: unknown[] = []
  const lines: string[] = []
  const result = await startDesktopBrowserSignIn(
    LINK,
    async (command, args) => void calls.push([command, args]),
    (line) => lines.push(line)
  )
  expect(result).toEqual({ opened: true })
  expect(calls).toEqual([['desktop_auth_start', { authorizationUrl: LINK }]])
  expect(lines).toEqual([])
})

test('a browser that did not open hands back the link and logs it happened', async () => {
  const lines: string[] = []
  const result = await startDesktopBrowserSignIn(
    LINK,
    async () => {
      throw new Error(DESKTOP_BROWSER_OPEN_FAILED)
    },
    (line) => lines.push(line)
  )
  expect(result).toEqual({ opened: false, link: LINK })
  expect(lines).toHaveLength(1)
  expect(lines[0]).not.toContain('state=s')
})

test('any other refusal still fails the attempt', async () => {
  await expect(
    startDesktopBrowserSignIn(LINK, async () => {
      throw new Error('untrusted authorization url')
    })
  ).rejects.toThrow('untrusted authorization url')
})

test('a sign-in the keyring cannot keep names the keyring; anything else stays general', () => {
  expect(
    desktopSignInStartFailureMessage(
      new Error('credential store unavailable (unavailable_executable)')
    )
  ).toContain('system keyring')
  expect(desktopSignInStartFailureMessage(new Error('untrusted authorization url'))).toBe(
    'Couldn’t open sign-in. Nothing changed.'
  )
})
