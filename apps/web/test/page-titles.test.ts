// A page's title says what the page shows, also when the address or the sign-in link is no good.
import { expect, test } from 'bun:test'

// The build sets this one; the root route reads it as it loads.
;(globalThis as { __ADEA_DESKTOP_COMPONENTS__?: boolean }).__ADEA_DESKTOP_COMPONENTS__ = false
const { Route: Root } = await import('../src/start/routes/__root')
const { Route: DesktopComplete } = await import('../src/start/routes/auth/desktop/complete')

type Head = (context: { matches: readonly object[] }) => { meta: readonly { title?: string }[] }
const titleOf = (route: { options: object }, matches: number) =>
  (route.options as { head: Head })
    .head({ matches: Array.from({ length: matches }, () => ({})) })
    .meta.find((meta) => meta.title !== undefined)?.title

test('an address no route has is titled Page not found', () => {
  expect(titleOf(Root, 1)).toBe('Page not found | Octy')
  expect(titleOf(Root, 2)).toBe('Octy')
})

test('the desktop sign-in page never claims to be complete: its link may have expired', () => {
  expect(titleOf(DesktopComplete, 2)).toBe('Sign in to ADEA Desktop | ADEA')
})
