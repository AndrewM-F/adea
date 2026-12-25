// The page's heading follows the form: a refused link asks for a new one, so it no longer says to
// choose a password. The router and the auth server's answer are the only parts stood in for.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { JSX } from '@solidjs/web'

GlobalRegistrator.register({ url: 'https://octy.test/auth/reset-password?token=tok-1' })

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: object) => ({
    options,
    useSearch: () => () => ({ token: 'tok-1' }),
  }),
}))

const { render } = await import('@solidjs/web')
const { Route } = await import('../src/start/routes/auth/reset-password')

const realFetch = globalThis.fetch

afterAll(async () => {
  globalThis.fetch = realFetch
  mock.restore()
  await GlobalRegistrator.unregister()
})

async function settle() {
  for (let turn = 0; turn < 40; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('a used reset link asks for a new one under a heading that says so', async () => {
  globalThis.fetch = (async () =>
    Response.json({ code: 'INVALID_TOKEN' }, { status: 400 })) as typeof fetch
  const container = document.createElement('div')
  document.body.appendChild(container)
  const page = Route.options.component as unknown as () => JSX.Element
  const dispose = render(page, container)
  const heading = () => container.querySelector('h1')?.textContent
  try {
    await settle()
    expect(heading()).toBe('Choose a new password')
    for (const field of container.querySelectorAll('input')) field.value = 'next password 1'
    container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    await settle()

    expect(container.querySelector('input[name="email"]')).not.toBeNull()
    expect(heading()).toBe('Reset your password')
    expect(container.textContent).toContain('We’ll email you a reset link.')
  } finally {
    dispose()
  }
})
