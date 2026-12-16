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

const fakeClient = {
  authErrorCode: (failure: unknown) =>
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? String((failure as { code: unknown }).code).toLowerCase()
      : null,
  normalizeEmail,
  createAuthClientAdapter: () => ({
    getSession: async () => (signedInEmail ? { profile: { email: signedInEmail } } : null),
    deleteAccount: async (input: { password: string }) => {
      deletions.push(input)
      if (deleteError) throw deleteError
    },
  }),
}

const { render } = await import('@solidjs/web')
const { DeleteAccountForm } = await import('../src/components/delete-account-form')

type Loader = NonNullable<Parameters<typeof DeleteAccountForm>[0]['loadAuthClient']>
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
  deletions.length = 0
  signedInEmail = 'Person@Example.test'
  deleteError = null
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

  test('a session that ended before the submit goes to sign-in instead of an error', async () => {
    const container = mount()
    deleteError = { code: 'UNAUTHORIZED' }
    await confirm(container, 'person@example.test')
    expect(container.querySelector('form')).toBeNull()
    expect(container.textContent).toContain('Sign in to the account you want to delete first')
  })
})
