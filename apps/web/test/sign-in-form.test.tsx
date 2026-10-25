// The sign-in form reads its fields on submit, switches to a pending state, and
// loads the auth client on demand. These cases pin the behaviours the acceptance
// flow depends on: the submitted values reach the provider, any failure in submit
// (including a rejected client import) releases the pending state with a visible
// message, and the message is announced in the status region the acceptance flow
// reads. The client is injected through the `loadAuthClient` prop, so no module
// mock is registered and other test files in the same process are unaffected.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

type Attempt = { mode: 'sign-in' | 'sign-up'; email: string; password: string; name?: string }

const attempts: Attempt[] = []
let providerError: unknown = null
let normalizeFails = false

const fakeClient = {
  authErrorCode: (failure: unknown) =>
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? String((failure as { code: unknown }).code)
      : null,
  normalizeEmail: (value: string) => {
    if (normalizeFails) throw new Error('normalize failed')
    return value.trim().toLowerCase()
  },
  createAuthClientAdapter: () => ({
    signIn: async (input: { email: string; password: string }) => {
      attempts.push({ mode: 'sign-in', ...input })
      if (providerError) throw providerError
    },
    signUp: async (input: { email: string; password: string; name: string }) => {
      attempts.push({ mode: 'sign-up', ...input })
      if (providerError) throw providerError
    },
  }),
}

const { render } = await import('solid-js/web')
const { SignInForm } = await import('../src/components/sign-in-form')

// The injected loader is typed by the form's prop; the fake covers only the
// three members the form uses.
type Loader = NonNullable<Parameters<typeof SignInForm>[0]['loadAuthClient']>
const loadFake: Loader = () => Promise.resolve(fakeClient as never)
const loadRejected: Loader = () => Promise.reject(new Error('chunk load failed'))

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  attempts.length = 0
  providerError = null
  normalizeFails = false
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(loadAuthClient: Loader = loadFake) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(() => <SignInForm returnTo="/" loadAuthClient={loadAuthClient} />, container)
  )
  return container
}

function field(container: HTMLElement, name: string) {
  return container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
}

function submitButton(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>('button[type="submit"]')!
}

function statusText(container: HTMLElement) {
  return container.querySelector('form [role="status"]')?.textContent?.trim() ?? ''
}

function modeButton(container: HTMLElement, label: string) {
  const match = [...container.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === label
  )
  if (!match) throw new Error(`no mode button named ${label}`)
  return match
}

async function settle() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('sign-in form submit', () => {
  test('sends the values the person typed, including the display name on sign-up', async () => {
    const container = mount()
    modeButton(container, 'Create account').click()
    await settle()
    field(container, 'name').value = 'Ada Person'
    field(container, 'email').value = ' Person@Example.test '
    field(container, 'password').value = 'correct-horse-1'

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([
      {
        mode: 'sign-up',
        name: 'Ada Person',
        email: 'person@example.test',
        password: 'correct-horse-1',
      },
    ])
  })

  test('a failure before the request releases pending and shows a message', async () => {
    const container = mount()
    field(container, 'email').value = 'person@example.test'
    field(container, 'password').value = 'correct-horse-1'
    normalizeFails = true

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([])
    expect(submitButton(container).disabled).toBe(false)
    expect(field(container, 'email').disabled).toBe(false)
    expect(statusText(container).length).toBeGreaterThan(0)
  })

  test('a provider rejection is announced in the form status region', async () => {
    const container = mount()
    field(container, 'email').value = 'person@example.test'
    field(container, 'password').value = 'wrong-password-1234'
    providerError = { code: 'invalid_credentials' }

    submitButton(container).click()
    await settle()

    expect(statusText(container)).toContain('did not match')
    expect(submitButton(container).disabled).toBe(false)
  })

  test('a rejected client import shows the load message and releases pending', async () => {
    // The warm-up on mount also rejects; it must be handled, or bun reports an
    // unhandled rejection and fails this test.
    const container = mount(loadRejected)
    field(container, 'email').value = 'person@example.test'
    field(container, 'password').value = 'correct-horse-1'

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([])
    expect(statusText(container)).toBe(
      'Adea could not load sign-in. Check your connection and try again.'
    )
    expect(submitButton(container).disabled).toBe(false)
    expect(field(container, 'email').disabled).toBe(false)
  })
})
