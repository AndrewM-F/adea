// The delete-account page shows which account is signed in, needs its password and its email typed
// out, and toasts fixed copy for every refusal. The auth client is injected through the
// `loadAuthClient` prop, so no module mock is registered; toasts are recorded with a spy.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { normalizeEmail } from '@adea-ai/auth/client'
import { toast } from '@adea-ai/ui/components/ui/toast'

GlobalRegistrator.register({ url: 'https://octy.test/auth/delete-account' })

const deletions: Array<{ password: string }> = []
let signedInEmail: string | null = 'Person@Example.test'
let deleteError: unknown = null
let onDelete: (() => void) | undefined
let sessionError: unknown = null
let clientGate: Promise<void> | null = null

const fakeClient = {
  authErrorCode: (failure: unknown) =>
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? String((failure as { code: unknown }).code).toLowerCase()
      : null,
  normalizeEmail,
  createAuthClientAdapter: () => ({
    readSession: async () => {
      if (sessionError) throw sessionError
      return signedInEmail ? { profile: { email: signedInEmail } } : null
    },
    deleteAccount: async (input: { password: string }) => {
      deletions.push(input)
      onDelete?.()
      if (deleteError) throw deleteError
    },
  }),
}

const { render } = await import('@solidjs/web')
const { DeleteAccountForm } = await import('../src/components/delete-account-form')

type Loader = NonNullable<Parameters<typeof DeleteAccountForm>[0]['loadAuthClient']>
const loadFake: Loader = async () => {
  await clientGate
  return fakeClient as never
}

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
  deletions.length = 0
  signedInEmail = 'Person@Example.test'
  deleteError = null
  onDelete = undefined
  sessionError = null
  clientGate = null
  toastTitles.length = 0
})

afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
  await GlobalRegistrator.unregister()
})

function mount() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <DeleteAccountForm loadAuthClient={loadFake} />, container))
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

async function confirm(container: HTMLElement, email: string) {
  await settle()
  input(container, 'password').value = 'account password long'
  input(container, 'confirm-email').value = email
  submit(container).click()
  await settle()
}

describe('deleting the signed-in account', () => {
  test('names the account, then deletes it with the password once the email matches', async () => {
    const container = mount()
    await settle()
    expect(container.textContent).toContain('Signed in as Person@Example.test')

    await confirm(container, ' person@example.TEST ')
    expect(deletions).toEqual([{ password: 'account password long' }])
    expect(container.querySelector('form')).toBeNull()
    expect(text(container, 'status')).toContain('Account deleted')
    expect(text(container, 'status')).toContain('Desktop apps keep working offline')
  })

  test('a mistyped email deletes nothing', async () => {
    const container = mount()
    await confirm(container, 'someone.else@example.test')
    expect(deletions).toEqual([])
    expect(text(container, 'alert')).toContain('Type the email exactly as shown')
    expect(toastTitles).toEqual([])
    expect(container.querySelector('form')).not.toBeNull()
  })

  test('each refusal keeps the form and says that nothing was changed', async () => {
    for (const [code, phrase] of [
      ['OWNS_WORKSPACES', 'You own another workspace'],
      ['PERSONAL_WORKSPACE_SHARED', 'Remove other members'],
      ['INVALID_PASSWORD', 'That password is not right'],
      ['CREDENTIAL_ACCOUNT_NOT_FOUND', 'No password yet'],
      ['internal_server_error', 'could not delete the account right now'],
    ] as const) {
      const container = mount()
      deleteError = { code, message: 'private provider detail' }
      await confirm(container, 'person@example.test')
      expect(lastToast()).toContain(phrase)
      expect(lastToast()).toContain('Nothing was changed')
      expect(container.textContent).not.toContain('private provider detail')
      expect(container.querySelector('form')).not.toBeNull()
      expect(submit(container).disabled).toBe(false)
      for (const dispose of disposers.splice(0)) dispose()
      document.body.innerHTML = ''
    }
  })

  test('a refusal gives focus back to the control that lost it', async () => {
    const container = mount()
    await settle()
    deleteError = { code: 'INVALID_PASSWORD' }
    // The browser drops focus from a control as it is disabled; happy-dom leaves it.
    onDelete = () => submit(container).blur()
    submit(container).focus()
    await confirm(container, 'person@example.test')
    expect(deletions).toHaveLength(1)
    expect(document.activeElement).toBe(submit(container))
  })

  test('a rate limit says to wait', async () => {
    const container = mount()
    deleteError = { code: 'over_request_rate_limit' }
    await confirm(container, 'person@example.test')
    expect(lastToast()).toContain('Too many attempts')
  })

  test('without a session it offers sign-in that returns here, and shows no form', async () => {
    signedInEmail = null
    const container = mount()
    await settle()
    expect(container.querySelector('form')).toBeNull()
    const link = container.querySelector<HTMLAnchorElement>('a')!
    expect(link.getAttribute('href')).toBe('/auth/sign-in?returnTo=%2Fauth%2Fdelete-account')
  })

  test('no answer is not signed out: it says so and tries again', async () => {
    sessionError = new TypeError('Failed to fetch')
    const container = mount()
    await settle()
    expect(container.textContent).not.toContain('Sign in to the account')
    expect(lastToast()).toBe('Couldn’t load. Check your connection.')

    sessionError = null
    ;[...container.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === 'Try again')!
      .click()
    await settle()
    expect(container.textContent).toContain('Signed in as Person@Example.test')
  })

  test('a second press while the first is starting deletes once', async () => {
    const container = mount()
    await settle()
    input(container, 'password').value = 'account password long'
    input(container, 'confirm-email').value = 'person@example.test'
    let release!: () => void
    clientGate = new Promise((resolve) => (release = resolve))
    submit(container).click()
    await settle()
    submit(container).click()
    release()
    await settle()
    expect(deletions).toHaveLength(1)
    expect(text(container, 'status')).toContain('Account deleted')
  })

  test('a session that ended before the submit goes to sign-in instead of an error', async () => {
    const container = mount()
    deleteError = { code: 'UNAUTHORIZED' }
    await confirm(container, 'person@example.test')
    expect(container.querySelector('form')).toBeNull()
    expect(container.textContent).toContain('Sign in to the account you want to delete first')
  })
})
