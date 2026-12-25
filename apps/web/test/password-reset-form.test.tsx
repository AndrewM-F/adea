// The forgotten-password page asks for a link without revealing whether an address has an
// account, and sets a new password once with the emailed token. The auth client is injected
// through the `loadAuthClient` prop, so no module mock is registered; toasts are recorded with a spy.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { normalizeEmail } from '@adea-ai/auth/client'
import { toast } from '@adea-ai/ui/components/ui/toast'

GlobalRegistrator.register({ url: 'https://octy.test/auth/reset-password' })

const requests: Array<{ email: string; redirectTo: string }> = []
const resets: Array<{ newPassword: string; token: string }> = []
let requestError: unknown = null
let resetError: unknown = null

const fakeClient = {
  authErrorCode: (failure: unknown) =>
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? String((failure as { code: unknown }).code).toLowerCase()
      : null,
  normalizeEmail,
  createAuthClientAdapter: () => ({
    requestPasswordReset: async (input: { email: string; redirectTo: string }) => {
      requests.push(input)
      if (requestError) throw requestError
    },
    resetPassword: async (input: { newPassword: string; token: string }) => {
      resets.push(input)
      if (resetError) throw resetError
    },
  }),
}

const { render } = await import('@solidjs/web')
const { PasswordResetForm } = await import('../src/components/password-reset-form')
const { SignInForm } = await import('../src/components/sign-in-form')

type Props = Parameters<typeof PasswordResetForm>[0]
type Loader = NonNullable<Props['loadAuthClient']>
const loadFake: Loader = () => Promise.resolve(fakeClient as never)

const disposers: Array<() => void> = []
const toastTitles: string[] = []
const showToast = spyOn(toast, 'show').mockImplementation((options) => {
  toastTitles.push(options.title)
  return toastTitles.length
})
const dismissToast = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
const lastToast = () => toastTitles.at(-1) ?? ''

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  requests.length = 0
  resets.length = 0
  requestError = null
  resetError = null
  toastTitles.length = 0
})

afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
  await GlobalRegistrator.unregister()
})

function mount(props: Partial<Props> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <PasswordResetForm
          token={props.token ?? null}
          invalidLink={props.invalidLink ?? false}
          returnTo={props.returnTo ?? null}
          loadAuthClient={props.loadAuthClient ?? loadFake}
        />
      ),
      container
    )
  )
  return container
}

async function settle() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const input = (container: HTMLElement, name: string) =>
  container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
const submit = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[type="submit"]')!
const text = (container: HTMLElement, role: string) =>
  container.querySelector(`[role="${role}"]`)?.textContent?.trim() ?? ''

describe('asking for a reset link', () => {
  test('a failed request gives focus back to the control that lost it', async () => {
    const container = mount()
    await settle()
    input(container, 'email').value = 'person@example.test'
    requestError = { code: 'request_failed' }
    submit(container).focus()
    submit(container).click()
    // The browser drops focus from a control as it is disabled; happy-dom leaves it.
    submit(container).blur()
    await settle()
    expect(document.activeElement).toBe(submit(container))
  })

  test('sends the normalized email and a landing URL on this origin that keeps returnTo', async () => {
    const container = mount({ returnTo: '/workspaces/w1' })
    await settle()
    input(container, 'email').value = ' Person@Example.test '
    submit(container).click()
    await settle()

    expect(requests).toHaveLength(1)
    expect(requests[0]!.email).toBe('Person@Example.test')
    const landing = new URL(requests[0]!.redirectTo)
    expect(landing.origin).toBe('https://octy.test')
    expect(landing.pathname).toBe('/auth/reset-password')
    expect(landing.searchParams.get('returnTo')).toBe('/workspaces/w1')
    expect(container.querySelector('form')).toBeNull()
    expect(text(container, 'status')).toContain('If that email has an account')
  })

  test('a failed request keeps the form and never claims a link was sent', async () => {
    const container = mount()
    await settle()
    input(container, 'email').value = 'person@example.test'
    requestError = { code: 'internal_server_error', message: 'private detail' }
    submit(container).click()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(lastToast()).toContain('Couldn’t send the link')
    expect(container.textContent).not.toContain('If that email has an account')
    expect(container.textContent).not.toContain('private detail')
  })

  test('a rate limit keeps the form and says to wait', async () => {
    const container = mount()
    await settle()
    input(container, 'email').value = 'person@example.test'
    requestError = { code: 'over_request_rate_limit' }
    submit(container).click()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(lastToast()).toContain('Too many attempts')
    expect(submit(container).disabled).toBe(false)
  })

  test('an expired or used link explains itself and offers a new one', async () => {
    const container = mount({ invalidLink: true })
    await settle()
    expect(lastToast()).toContain('Link expired or used')
    expect(input(container, 'email')).not.toBeNull()
  })
})

describe('choosing a new password', () => {
  test('sends the token once with the new password, then points back to sign in', async () => {
    const container = mount({ token: 'tok-1', returnTo: '/workspaces/w1' })
    await settle()
    input(container, 'new-password').value = 'next password 1'
    input(container, 'confirm-password').value = 'next password 1'
    submit(container).click()
    await settle()

    expect(resets).toEqual([{ newPassword: 'next password 1', token: 'tok-1' }])
    expect(container.querySelector('form')).toBeNull()
    expect(text(container, 'status')).toContain('Password changed. Sign in again.')
    const link = container.querySelector<HTMLAnchorElement>('a')!
    expect(link.textContent?.trim()).toBe('Sign in')
    expect(link.getAttribute('href')).toBe('/auth/sign-in?returnTo=%2Fworkspaces%2Fw1')
  })

  test('mismatched passwords are refused before any request', async () => {
    const container = mount({ token: 'tok-1' })
    await settle()
    input(container, 'new-password').value = 'next password 1'
    input(container, 'confirm-password').value = 'next password 2'
    submit(container).click()
    await settle()

    expect(resets).toEqual([])
    expect(text(container, 'alert')).toContain('do not match')
    expect(toastTitles).toEqual([])
  })

  test('a refused token switches to asking for a new link, without the provider message', async () => {
    const container = mount({ token: 'tok-1' })
    await settle()
    input(container, 'new-password').value = 'next password 1'
    input(container, 'confirm-password').value = 'next password 1'
    resetError = { code: 'INVALID_TOKEN', message: 'private detail tok-1' }
    submit(container).click()
    await settle()

    expect(lastToast()).toContain('Link expired or used')
    expect(container.textContent).not.toContain('private detail')
    expect(input(container, 'email')).not.toBeNull()
    expect(document.activeElement).toBe(input(container, 'email'))
  })

  test('a password the server finds too long says so beside the field', async () => {
    const container = mount({ token: 'tok-1' })
    await settle()
    input(container, 'new-password').value = 'long '.repeat(30)
    input(container, 'confirm-password').value = 'long '.repeat(30)
    resetError = { code: 'PASSWORD_TOO_LONG' }
    submit(container).click()
    await settle()

    expect(text(container, 'alert')).toContain('Use at most 128 characters.')
    expect(toastTitles).toEqual([])
  })

  test('a client that fails to load says so and keeps the form usable', async () => {
    const container = mount({
      token: 'tok-1',
      loadAuthClient: () => Promise.reject(new Error('x')),
    })
    await settle()
    input(container, 'new-password').value = 'next password 1'
    input(container, 'confirm-password').value = 'next password 1'
    submit(container).click()
    await settle()

    expect(lastToast()).toContain('Couldn’t load')
    expect(submit(container).disabled).toBe(false)
  })
})

describe('sign-in form', () => {
  test('sign in links to the reset page with its returnTo; account creation does not', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SignInForm returnTo="/workspaces/w1" loadAuthClient={loadFake} />, container)
    )
    await settle()
    const link = [...container.querySelectorAll('a')].find(
      (anchor) => anchor.textContent?.trim() === 'Forgot your password?'
    )
    expect(link?.getAttribute('href')).toBe('/auth/reset-password?returnTo=%2Fworkspaces%2Fw1')

    const createAccount = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Create account'
    )!
    createAccount.click()
    await settle()
    expect(
      [...container.querySelectorAll('a')].some(
        (anchor) => anchor.textContent?.trim() === 'Forgot your password?'
      )
    ).toBe(false)
  })
})
