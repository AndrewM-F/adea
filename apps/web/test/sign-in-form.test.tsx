// The sign-in form reads its fields on submit, switches to a pending state, and
// loads the auth client on demand. These cases pin the behaviours the acceptance
// flow depends on: submitted values reach the provider, verification-pending
// responses replace the form with an accessible check-email state, and actual
// auth failures are toasted without hiding the form. The client is injected
// through the `loadAuthClient` prop, so no module mock is registered and other
// test files in the same process are unaffected; toasts are recorded with a spy.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { normalizeEmail as normalizeEmailWithProductionRules } from '@adea-ai/auth/client'
import { createRoot, createSignal } from 'solid-js'

GlobalRegistrator.register()

type Attempt = {
  mode: 'sign-in' | 'sign-up'
  email: string
  password: string
  name?: string
  callbackURL?: string
}
type ResendAttempt = { email: string; callbackURL: string }

const attempts: Attempt[] = []
const resendAttempts: ResendAttempt[] = []
let providerError: unknown = null
let normalizeFails = false
let signInBehavior: () => Promise<void> = async () => undefined
let resendBehavior: () => Promise<void> = async () => undefined

const fakeClient = {
  authErrorCode: (failure: unknown) =>
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? String((failure as { code: unknown }).code)
          .trim()
          .toLowerCase()
          .replaceAll('-', '_')
      : null,
  normalizeEmail: (value: string) => {
    if (normalizeFails) throw new Error('normalize failed')
    return normalizeEmailWithProductionRules(value)
  },
  createAuthClientAdapter: () => ({
    signIn: async (input: { email: string; password: string; callbackURL?: string }) => {
      attempts.push({ mode: 'sign-in', ...input })
      await signInBehavior()
      if (providerError) throw providerError
    },
    signUp: async (input: { email: string; password: string; name: string }) => {
      attempts.push({ mode: 'sign-up', ...input })
      if (providerError) throw providerError
    },
    resendVerificationEmail: async (input: ResendAttempt) => {
      resendAttempts.push(input)
      await resendBehavior()
    },
  }),
}

const { render } = await import('@solidjs/web')
const { SignInForm } = await import('../src/components/sign-in-form')

// The injected loader is typed by the form's prop; the fake covers only the
// three members the form uses.
type Loader = NonNullable<Parameters<typeof SignInForm>[0]['loadAuthClient']>
const loadFake: Loader = () => Promise.resolve(fakeClient as never)
const loadRejected: Loader = () => Promise.reject(new Error('chunk load failed'))

const disposers: Array<() => void> = []
type RecordedToast = { id: number; tone: string; title: string }
const toasts: RecordedToast[] = []
let nextToastId = 0
const showToast = spyOn(toast, 'show').mockImplementation((options) => {
  const id = ++nextToastId
  toasts.push({ id, tone: options.tone ?? 'default', title: options.title })
  return id
})
const dismissToast = spyOn(toast, 'dismiss').mockImplementation((id) => {
  const index = toasts.findIndex((entry) => entry.id === id)
  if (index >= 0) toasts.splice(index, 1)
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  attempts.length = 0
  resendAttempts.length = 0
  providerError = null
  normalizeFails = false
  signInBehavior = async () => undefined
  resendBehavior = async () => undefined
  toasts.length = 0
})

afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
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

/** Types into a field the way a person does: the value changes, then `input` fires. */
function typeInto(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function submitButton(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>('button[type="submit"]')!
}

function statusText(container: HTMLElement) {
  return container.querySelector('[role="status"]')?.textContent?.trim() ?? ''
}

/** The newest toast still showing: failures and resend outcomes are toasts, not form lines. */
function toastText() {
  return toasts.at(-1)?.title ?? ''
}

function actionButton(container: HTMLElement, label: string) {
  const match = [...container.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === label
  )
  if (!match) throw new Error(`no action button named ${label}`)
  return match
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
  test('sign-up labels remain programmatically associated with their controls', async () => {
    const container = mount()
    await settle()
    modeButton(container, 'Create account').click()
    await settle()

    for (const [labelText, inputName] of [
      ['Display name', 'name'],
      ['Email', 'email'],
      ['Password', 'password'],
    ]) {
      const label = [...container.querySelectorAll('label')].find(
        (candidate) => candidate.textContent?.trim() === labelText
      )
      const input = field(container, inputName)
      expect(label).toBeDefined()
      expect(input.id).not.toBe('')
      expect(label!.htmlFor).toBe(input.id)
      expect([...(input.labels ?? [])]).toContain(label)
    }
  })

  test('sends the values the person typed, including the display name on sign-up', async () => {
    const container = mount()
    modeButton(container, 'Create account').click()
    await settle()
    typeInto(field(container, 'name'), 'Ada Person')
    typeInto(field(container, 'email'), ' Person@Example.test ')
    typeInto(field(container, 'password'), 'correct-horse-1')

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([
      {
        mode: 'sign-up',
        name: 'Ada Person',
        email: 'Person@Example.test',
        password: 'correct-horse-1',
        // The verification link it sends comes back to where the person was going.
        callbackURL: '/',
      },
    ])
  })

  test('sign-in sends the return destination for the verification link it may trigger', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => <SignInForm returnTo="/workspaces/one?tab=tasks" loadAuthClient={loadFake} />,
        container
      )
    )
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([
      {
        mode: 'sign-in',
        email: 'person@example.test',
        password: 'correct-horse-1',
        callbackURL: '/workspaces/one?tab=tasks',
      },
    ])
  })

  test('arriving from a dead verification link says so', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SignInForm returnTo="/" linkExpired loadAuthClient={loadFake} />, container)
    )
    await settle()
    expect(toastText()).toBe('That link no longer works. Sign in to continue.')
  })

  test('a pairing code scanned while signed out comes back after signing in', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SignInForm returnTo="/machines/pair" loadAuthClient={loadFake} />, container)
    )
    const assign = spyOn(window.location, 'assign').mockImplementation(() => {})
    window.location.hash = '#v=1&w=workspace&c=code&e=1'
    try {
      typeInto(field(container, 'email'), 'person@example.test')
      typeInto(field(container, 'password'), 'correct-horse-1')
      submitButton(container).click()
      await settle()

      expect(assign).toHaveBeenCalledWith('/machines/pair#v=1&w=workspace&c=code&e=1')
      // The code itself is never sent.
      expect(attempts).toMatchObject([{ callbackURL: '/machines/pair' }])
    } finally {
      window.location.hash = ''
      assign.mockRestore()
    }
  })

  test('stays busy after signing in until the next page is there', async () => {
    const container = mount()
    const assign = spyOn(window.location, 'assign').mockImplementation(() => {})
    try {
      typeInto(field(container, 'email'), 'person@example.test')
      typeInto(field(container, 'password'), 'correct-horse-1')
      submitButton(container).click()
      await settle()
      expect(assign).toHaveBeenCalledTimes(1)
      expect(submitButton(container).disabled).toBe(true)

      // Going back can bring this very page back from the browser's memory.
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      await settle()
      expect(submitButton(container).disabled).toBe(false)
    } finally {
      assign.mockRestore()
    }
  })

  test('a failure before the request releases pending and shows a message', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    normalizeFails = true

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([])
    expect(submitButton(container).disabled).toBe(false)
    expect(field(container, 'email').disabled).toBe(false)
    expect(toastText().length).toBeGreaterThan(0)
  })

  test('a provider rejection is announced in a toast', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'wrong-password-1234')
    providerError = { code: 'invalid_credentials' }

    submitButton(container).click()
    await settle()

    expect(toastText()).toContain('Email or password is wrong')
    expect(submitButton(container).disabled).toBe(false)
  })

  test('a refused sign-in gives focus back to the control that lost it', async () => {
    const container = mount()
    await settle()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'wrong-password-1234')
    providerError = { code: 'invalid_credentials' }

    submitButton(container).focus()
    submitButton(container).click()
    // The browser drops focus from a control as it is disabled; happy-dom leaves it.
    submitButton(container).blur()
    expect(document.activeElement).toBe(document.body)
    await settle()

    expect(document.activeElement).toBe(submitButton(container))
  })
  test('a failure says what to do about it', async () => {
    // The codes are the ones Better Auth answers with; no code is a dropped connection or an outage.
    for (const [mode, code, message] of [
      ['Sign in', 'INVALID_EMAIL_OR_PASSWORD', 'Email or password is wrong.'],
      ['Sign in', 'INVALID_EMAIL', 'Enter a valid email.'],
      ['Sign in', undefined, 'Couldn’t sign you in. Try again in a moment.'],
      ['Create account', 'PASSWORD_TOO_SHORT', 'Use at least 8 characters.'],
      ['Create account', 'PASSWORD_TOO_LONG', 'Use at most 128 characters.'],
      ['Create account', 'VALIDATION_ERROR', 'Check the details, or sign in instead.'],
      ['Create account', undefined, 'Couldn’t create the account. Try again in a moment.'],
    ] as const) {
      const container = mount()
      modeButton(container, mode).click()
      await settle()
      if (mode === 'Create account') typeInto(field(container, 'name'), 'Ada Person')
      typeInto(field(container, 'email'), 'person@example.test')
      typeInto(field(container, 'password'), 'some-password-1')
      providerError = code ? { code } : new TypeError('Failed to fetch')
      submitButton(container).click()
      await settle()
      expect(toastText()).toBe(message)
      disposers.pop()?.()
      container.remove()
    }
  })

  test('a failure gives the keyboard back to the field it was in', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'wrong-password-1')
    field(container, 'password').focus()
    signInBehavior = async () => {
      // A browser drops the focus of a disabled field; happy-dom keeps it, so move it off here.
      const elsewhere = modeButton(container, 'Create account')
      elsewhere.focus()
      elsewhere.blur()
      throw { code: 'INVALID_EMAIL_OR_PASSWORD' }
    }
    submitButton(container).click()
    await settle()
    expect(document.activeElement).toBe(field(container, 'password'))
  })

  test('a verification-pending signup replaces the form with a clear check-email state', async () => {
    const container = mount()
    modeButton(container, 'Create account').click()
    await settle()
    typeInto(field(container, 'name'), 'Ada Person')
    typeInto(field(container, 'email'), 'Person@Example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }

    submitButton(container).click()
    await settle()

    expect(attempts).toHaveLength(1)
    expect(container.querySelector('form')).toBeNull()
    expect(container.querySelector('h2')?.textContent).toBe('Check your email')
    expect(statusText(container)).toBe(
      'Check your inbox for a link. If this email already has an account, sign in or reset your password.'
    )
    expect(statusText(container)).not.toMatch(/we sent|email was sent/i)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('#check-email-title'))
    expect(
      [...container.querySelectorAll('button')].map((button) => button.textContent?.trim())
    ).toEqual(['Send again', 'Edit email', 'Return to sign in'])
    expect(actionButton(container, 'Send again').getAttribute('type')).toBe('button')
  })

  test('an unverified sign-in uses the same state and edits the email in sign-in mode', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_confirmed' }

    submitButton(container).click()
    await settle()

    expect(container.querySelector('form')).toBeNull()
    expect(statusText(container)).toBe('Check your inbox for a verification link.')
    // Already in sign-in mode, "Return to sign in" would repeat "Edit email", so only two show.
    expect(
      [...container.querySelectorAll('button')].map((button) => button.textContent?.trim())
    ).toEqual(['Send again', 'Edit email'])
    const returnButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Edit email'
    )
    expect(returnButton).toBeDefined()
    returnButton!.click()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(field(container, 'email').value).toBe('person@example.test')
    expect(field(container, 'password').value).toBe('')
    expect(submitButton(container).textContent).toContain('Sign in')
  })

  test('edit email returns to the submitted mode and does not retain the password', async () => {
    const container = mount()
    modeButton(container, 'Create account').click()
    await settle()
    typeInto(field(container, 'name'), '  Ada Person  ')
    typeInto(field(container, 'email'), 'Person@Example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }

    submitButton(container).click()
    await settle()
    const editButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Edit email'
    )
    expect(editButton).toBeDefined()
    editButton!.click()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(field(container, 'name').value).toBe('Ada Person')
    expect(field(container, 'email').value).toBe('Person@Example.test')
    expect(field(container, 'password').value).toBe('')
    expect(submitButton(container).textContent).toContain('Create account')
    expect(document.activeElement).toBe(field(container, 'email'))
  })

  test('a distinct provider failure remains on the form with an error message', async () => {
    const container = mount()
    modeButton(container, 'Create account').click()
    await settle()
    typeInto(field(container, 'name'), 'Ada Person')
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'internal_server_error' }

    submitButton(container).click()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(container.querySelector('h2')).toBeNull()
    expect(toastText()).toContain('Couldn’t create the account')
    expect(submitButton(container).disabled).toBe(false)
  })

  test('resend preserves normalized mixed-case email and sends no password, then reports generically', async () => {
    const container = mount()
    typeInto(field(container, 'email'), ' Person@Example.test ')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()

    actionButton(container, 'Send again').click()
    await settle()

    expect(resendAttempts).toEqual([{ email: 'Person@Example.test', callbackURL: '/' }])
    expect(Object.keys(resendAttempts[0]).toSorted()).toEqual(['callbackURL', 'email'])
    expect(toastText()).toBe('Check your inbox for a verification link.')
    expect(toastText()).not.toMatch(/sent|not found|does not exist/i)
  })

  test('resend provider failures use the same anti-enumeration response', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    resendBehavior = async () => {
      throw { code: 'USER_NOT_FOUND', message: 'private provider detail' }
    }

    actionButton(container, 'Send again').click()
    await settle()

    expect(toastText()).toBe('Check your inbox for a verification link.')
    expect(toastText()).not.toContain('private provider detail')
  })

  test('resend never reads as sent when nothing answered', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    resendBehavior = async () => {
      throw new TypeError('Failed to fetch')
    }

    actionButton(container, 'Send again').click()
    await settle()

    expect(toastText()).toBe("We couldn't send the email right now. Try again in a few minutes.")
  })

  test('resend says so when the email could not be sent, so the person retries (#247)', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    resendBehavior = async () => {
      throw { code: 'EMAIL_DELIVERY_FAILED' }
    }

    actionButton(container, 'Send again').click()
    await settle()

    expect(toastText()).toBe("We couldn't send the email right now. Try again in a few minutes.")
  })

  test('resend explains provider rate limits without exposing account state', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    resendBehavior = async () => {
      throw { code: 'TOO_MANY_REQUESTS' }
    }

    actionButton(container, 'Send again').click()
    await settle()

    expect(toastText()).toBe('Too many attempts. Wait a moment, then try again.')
  })

  test('Send again keeps focus once the link was requested', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    let resolveResend!: () => void
    const resendGate = new Promise<void>((resolve) => {
      resolveResend = resolve
    })
    resendBehavior = () => resendGate

    const resend = actionButton(container, 'Send again')
    resend.focus()
    resend.click()
    // The browser drops focus from a control as it is disabled; happy-dom leaves it.
    resend.blur()
    expect(document.activeElement).toBe(document.body)
    await settle()
    resolveResend()
    await settle()

    expect(document.activeElement).toBe(resend)
  })

  test('a resend is single-flight and its completion cannot overwrite the edit-email flow', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'Person@Example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    let resolveResend!: () => void
    const resendGate = new Promise<void>((resolve) => {
      resolveResend = resolve
    })
    resendBehavior = () => resendGate

    const resend = actionButton(container, 'Send again')
    resend.click()
    resend.click()
    await settle()
    expect(resendAttempts).toHaveLength(1)
    expect(resend.disabled).toBe(true)
    expect(
      container.querySelector('[data-slot="spinner"][aria-label]')?.getAttribute('aria-label')
    ).toBe('Requesting a verification link')

    actionButton(container, 'Edit email').click()
    await settle()
    resolveResend()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(field(container, 'email').value).toBe('Person@Example.test')
    expect(field(container, 'password').value).toBe('')
    expect(document.activeElement).toBe(field(container, 'email'))
    expect(toastText()).toBe('')
  })

  test('changing auth mode invalidates an older credential completion', async () => {
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    let resolveSignIn!: () => void
    const signInGate = new Promise<void>((resolve) => {
      resolveSignIn = resolve
    })
    signInBehavior = () => signInGate

    submitButton(container).click()
    await settle()
    expect(attempts).toHaveLength(1)
    modeButton(container, 'Create account').click()
    resolveSignIn()
    await settle()

    expect(container.querySelector('form')).not.toBeNull()
    expect(field(container, 'name')).toBeDefined()
    expect(container.querySelector('h2')).toBeNull()
    expect(submitButton(container).disabled).toBe(false)
  })

  test('a delayed client load cannot submit credentials after the user changes mode', async () => {
    let loadCount = 0
    let releaseLoad: (() => void) | undefined
    const delayedLoader: Loader = () => {
      loadCount += 1
      // Mount warms the chunk; only the submitted request is deliberately held.
      if (loadCount === 1) return Promise.resolve(fakeClient as never)
      return new Promise((resolve) => {
        releaseLoad = () => resolve(fakeClient as never)
      })
    }
    const container = mount(delayedLoader)
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    submitButton(container).click()
    await settle()
    modeButton(container, 'Create account').click()
    releaseLoad?.()
    await settle()

    expect(attempts).toEqual([])
    expect(container.querySelector('form')).not.toBeNull()
    expect(field(container, 'name')).toBeDefined()
  })

  test('an unmounted check-email view ignores a pending resend completion', async () => {
    const initialPath = window.location.pathname
    const container = mount()
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    let resolveResend!: () => void
    const resendGate = new Promise<void>((resolve) => {
      resolveResend = resolve
    })
    resendBehavior = () => resendGate
    actionButton(container, 'Send again').click()
    await settle()
    expect(resendAttempts).toHaveLength(1)

    disposers.pop()?.()
    resolveResend()
    await settle()

    // No completion callback navigates the page or exposes provider details.
    expect(window.location.pathname).toBe(initialPath)
    expect(container.textContent).not.toContain('private provider detail')
  })

  test('a changed return target invalidates an in-flight resend completion', async () => {
    const [returnTo, setReturnTo] = createSignal('/')
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SignInForm returnTo={returnTo()} loadAuthClient={loadFake} />, container)
    )
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')
    providerError = { code: 'email_not_verified' }
    submitButton(container).click()
    await settle()
    let resolveResend!: () => void
    const resendGate = new Promise<void>((resolve) => {
      resolveResend = resolve
    })
    resendBehavior = () => resendGate
    actionButton(container, 'Send again').click()
    await settle()

    setReturnTo('/another-safe-target')
    await settle()
    resolveResend()
    await settle()

    expect(resendAttempts).toEqual([{ email: 'person@example.test', callbackURL: '/' }])
    expect(container.querySelector('h2')?.textContent).toBe('Check your email')
    expect(toastText()).toBe('')
    expect(actionButton(container, 'Send again').disabled).toBe(false)
  })

  test('a rejected client import shows the load message and releases pending', async () => {
    // The warm-up on mount also rejects; it must be handled, or bun reports an
    // unhandled rejection and fails this test.
    const container = mount(loadRejected)
    typeInto(field(container, 'email'), 'person@example.test')
    typeInto(field(container, 'password'), 'correct-horse-1')

    submitButton(container).click()
    await settle()

    expect(attempts).toEqual([])
    expect(toastText()).toBe('Couldn’t load sign-in. Check your connection.')
    expect(submitButton(container).disabled).toBe(false)
    expect(field(container, 'email').disabled).toBe(false)
  })
})

test('a form dropped before it was interactive, as the server drops it, asks nothing of the window', () => {
  const removed = spyOn(window, 'removeEventListener')
  createRoot((dispose) => {
    void (<SignInForm returnTo="/" loadAuthClient={loadFake} />)
    dispose()
  })
  expect(removed.mock.calls.map(([name]) => name)).not.toContain('pageshow')
  removed.mockRestore()
})
