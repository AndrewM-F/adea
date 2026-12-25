import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { ProviderAccountsPane, providerAccountSummary } =
  await import('../../src/provider-accounts-pane')
type Profile = import('../../src/platform').ProviderProfile
type Service = import('../../src/platform').ProviderProfilesService

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const profile = (overrides: Partial<Profile>): Profile => ({
  id: 'p1',
  family: 'claude-code',
  label: 'Work',
  createdAt: '2026-12-15T10:00:00Z',
  signedIn: true,
  identity: 'verified',
  activeRuns: 0,
  ...overrides,
})

test('the summary says what the provider ids prove, never guessing from a name', () => {
  const work = profile({})
  const again = profile({ id: 'p2', label: 'Again', sameAsProfileId: 'p1' })
  expect(providerAccountSummary(work, [work, again])).toBe('Signed in')
  expect(providerAccountSummary(again, [work, again])).toBe('Signed in · same account as Work')
  expect(providerAccountSummary(profile({ sameAsSystemDefault: true }), [])).toBe(
    'Signed in · same account as your system sign-in'
  )
  expect(providerAccountSummary(profile({ identity: 'unverified' }), [])).toBe(
    'Signed in · account not verified'
  )
  expect(providerAccountSummary(profile({ signedIn: false }), [])).toBe('Signed out')
  expect(providerAccountSummary(profile({ activeRuns: 2 }), [])).toBe(
    'Signed in · 2 sessions running'
  )
})

test('add, sign in and remove (with a confirm); removal waits for running sessions', async () => {
  const calls: string[] = []
  let profiles: Profile[] = [profile({ activeRuns: 1 })]
  const service: Service = {
    list: async () => ({ families: ['claude-code', 'codex'], profiles }),
    add: async (family, label) => {
      calls.push(`add:${family}:${label}`)
      profiles = [...profiles, profile({ id: 'p2', family, label, signedIn: false })]
      return profiles
    },
    signIn: async (id) => {
      calls.push(`sign-in:${id}`)
      return profiles
    },
    remove: async (id) => {
      calls.push(`remove:${id}`)
      profiles = profiles.filter((entry) => entry.id !== id)
      return profiles
    },
  }
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <ProviderAccountsPane service={service} />, container)
  await settle()
  const buttons = () => [...container.querySelectorAll('button')]
  const byText = (text: string) => buttons().find((button) => button.textContent?.trim() === text)!

  // A session runs under Work: Remove is not offered yet.
  expect(byText('Remove').disabled).toBe(true)

  byText('Add account').click()
  await settle()
  const name = container.querySelector<HTMLInputElement>('input[aria-label="Account name"]')!
  name.value = 'Personal'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  container
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(calls).toEqual(['add:claude-code:Personal'])

  const row = container.querySelector('[data-profile-id="p2"]')!
  expect(row.textContent).toContain('Signed out')
  ;[...row.querySelectorAll('button')]
    .find((button) => button.textContent?.includes('Sign in'))!
    .click()
  await settle()
  expect(calls.at(-1)).toBe('sign-in:p2')

  ;[...row.querySelectorAll('button')].find((button) => button.textContent === 'Remove')!.click()
  await settle()
  expect(container.textContent).toContain('Sign out and remove?')
  ;[...container.querySelector('[data-profile-id="p2"]')!.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Remove')!
    .click()
  await settle()
  expect(calls.at(-1)).toBe('remove:p2')
  expect(container.querySelector('[data-profile-id="p2"]')).toBeNull()
})

test('a refusal shows the host sentence', async () => {
  const service: Service = {
    list: async () => ({ families: ['codex'], profiles: [profile({ family: 'codex' })] }),
    add: async () => [],
    signIn: async () => {
      throw new Error('the harness is not installed on this machine')
    },
    remove: async () => [],
  }
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <ProviderAccountsPane service={service} />, container)
  await settle()
  ;[...container.querySelectorAll('button')]
    .find((button) => button.textContent?.includes('Sign in'))!
    .click()
  await settle()
  expect(recordedTitles()).toContain('the harness is not installed on this machine')
})

test('an account removed in another window leaves the list once a change to it is refused', async () => {
  let profiles: Profile[] = [profile({}), profile({ id: 'p2', label: 'Personal' })]
  const service: Service = {
    list: async () => ({ families: ['claude-code'], profiles }),
    add: async () => profiles,
    signIn: async () => {
      throw new Error('no such provider profile on this machine')
    },
    remove: async () => profiles,
  }
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <ProviderAccountsPane service={service} />, container)
  await settle()
  profiles = [profiles[0]!]
  container
    .querySelector('[data-profile-id="p2"]')!
    .querySelector<HTMLButtonElement>('button')!
    .click()
  await settle()
  expect(recordedTitles()).toContain('no such provider profile on this machine')
  expect(container.querySelector('[data-profile-id="p2"]')).toBeNull()
  expect(container.querySelector('[data-profile-id="p1"]')).not.toBeNull()
})
