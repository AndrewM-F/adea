import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { EarlyAccessNotice } = await import('../src/components/early-access-notice')

test('someone signed in with an account without access can sign in with another', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => <EarlyAccessNotice product="Octy" />, host)
  const link = [...host.querySelectorAll('a')].find(({ textContent }) =>
    textContent?.includes('another account')
  )
  expect(link?.getAttribute('href')).toBe('/auth/sign-in')
  dispose()
})
