// The profile photo and name belong to the signed-in account (Settings › Account): read from it
// and saved to it, shown only while signed in, and forgotten on sign-out. A copy an earlier version
// kept on this device is never shown; it is offered to an empty account once on sign-in, then
// deleted. The DOM is registered before the components load because Solid's browser build decides
// what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const {
  centerSquare,
  LOCAL_PROFILE_STORAGE_KEY,
  normalizeLocalProfile,
  profilePhotoBlob,
  readLocalProfile,
  takeLegacyLocalProfile,
} = await import('../../src/local-profile')
const {
  accountEmail,
  accountPhoto,
  accountProfileAvailable,
  accountProfileName,
  bindAccountProfile,
} = await import('../../src/account-profile')
const { ProfileSettings } = await import('../../src/profile-settings')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')

type Profile = {
  displayName?: string | null
  email?: string
  name: string | null
  photo: string | null
  updatedAt: string | null
}

const PHOTO = 'data:image/webp;base64,UklGRg=='
const OTHER = 'data:image/webp;base64,TkVX'
const disposers: Array<() => void> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  await bindAccountProfile(null)
  localStorage.clear()
  flush()
  clearRecordedToasts()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** An account service in memory: records each call, answers the profile it keeps. */
function account(
  initial: Partial<Profile> = {},
  options: { fail?: boolean; signUpName?: string } = {}
) {
  const profile: Profile = { name: null, photo: null, updatedAt: null, ...initial }
  const calls: string[] = []
  const answer = () =>
    options.fail
      ? Promise.reject(new Error('down'))
      : Promise.resolve({
          profile: options.signUpName
            ? { ...profile, displayName: profile.name ?? options.signUpName }
            : { ...profile },
        })
  const client = {
    getAccountProfile: () => {
      calls.push('get')
      return answer()
    },
    updateAccountProfile: (input: { name?: string | null; photo?: null }) => {
      calls.push(`update ${JSON.stringify(input)}`)
      if ('name' in input) profile.name = input.name ?? null
      if ('photo' in input) profile.photo = null
      return answer()
    },
    uploadAccountProfilePhoto: (photo: Blob) => {
      calls.push(`upload ${photo.type}`)
      profile.photo = OTHER
      return answer()
    },
  }
  return { client, calls, profile }
}

const memory = (initial?: string) => {
  const items = new Map<string, string>()
  if (initial !== undefined) items.set(LOCAL_PROFILE_STORAGE_KEY, initial)
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  }
}

describe('device copy from earlier versions', () => {
  test('is read normalized, then taken: read once and deleted', () => {
    const storage = memory(JSON.stringify({ name: '  Andrew   M ', photo: PHOTO }))
    expect(readLocalProfile(storage)).toEqual({ name: 'Andrew M', photo: PHOTO })
    expect(takeLegacyLocalProfile(storage)).toEqual({ name: 'Andrew M', photo: PHOTO })
    expect(storage.items.has(LOCAL_PROFILE_STORAGE_KEY)).toBe(false)
    expect(takeLegacyLocalProfile(storage)).toEqual({ name: '', photo: '' })
  })

  test('drops a photo that is not a small inline png, jpeg or webp, and caps the name', () => {
    for (const photo of [
      'https://example.com/me.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'javascript:alert(1)',
      `data:image/png;base64,${'A'.repeat(350_001)}`,
    ])
      expect(normalizeLocalProfile({ photo }).photo).toBe('')
    expect(normalizeLocalProfile({ name: 'x'.repeat(80) }).name).toHaveLength(40)
    expect(readLocalProfile(memory('not json'))).toEqual({ name: '', photo: '' })
  })

  test('crops the centered square of a wide or tall image', () => {
    expect(centerSquare(400, 200)).toEqual({ x: 100, y: 0, side: 200 })
    expect(centerSquare(100, 300)).toEqual({ x: 0, y: 100, side: 100 })
  })

  test('a data URL becomes an upload of its own type and bytes', async () => {
    const blob = profilePhotoBlob('data:image/png;base64,iVBORw==')
    expect(blob.type).toBe('image/png')
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })
})

describe('account profile', () => {
  test('signed in shows the account photo; never the device copy; signed out shows none', async () => {
    localStorage.setItem(LOCAL_PROFILE_STORAGE_KEY, JSON.stringify({ name: 'dev', photo: OTHER }))
    // Signed out: the device copy is not shown, and stays for the sign-in offer.
    await bindAccountProfile(null)
    expect(accountPhoto()).toBeUndefined()
    expect(accountProfileAvailable()).toBe(false)
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).not.toBeNull()

    const { client } = account({ name: 'Octy', photo: PHOTO })
    await bindAccountProfile({ principalId: 'user-1', client })
    expect(accountPhoto()).toBe(PHOTO)
    expect(accountProfileName()).toBe('Octy')
    // The account already has a profile: the device copy is deleted without an offer.
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).toBeNull()
  })

  test('sign-out forgets the photo and name at once and deletes the device copy', async () => {
    const { client } = account({ name: 'Octy', photo: PHOTO })
    await bindAccountProfile({ principalId: 'user-1', client })
    expect(accountPhoto()).toBe(PHOTO)
    // An earlier version's copy written meanwhile (another window of an old build).
    localStorage.setItem(LOCAL_PROFILE_STORAGE_KEY, JSON.stringify({ name: 'x', photo: PHOTO }))
    await bindAccountProfile(null)
    expect(accountPhoto()).toBeUndefined()
    expect(accountProfileName()).toBe('')
    expect(accountProfileAvailable()).toBe(false)
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).toBeNull()
  })

  test('a late answer for an account that signed out is dropped', async () => {
    let resolve!: (value: { profile: Profile }) => void
    const slow = {
      ...account().client,
      getAccountProfile: () => new Promise<{ profile: Profile }>((done) => (resolve = done)),
    }
    const pending = bindAccountProfile({ principalId: 'user-1', client: slow })
    await bindAccountProfile(null)
    resolve({ profile: { name: 'Octy', photo: PHOTO, updatedAt: null } })
    await pending
    expect(accountPhoto()).toBeUndefined()
  })

  test('another account replaces the photo; the same account on a new client keeps it', async () => {
    await bindAccountProfile({ principalId: 'user-1', client: account({ photo: PHOTO }).client })
    let resolve!: (value: { profile: Profile }) => void
    const refetch = {
      ...account().client,
      getAccountProfile: () => new Promise<{ profile: Profile }>((done) => (resolve = done)),
    }
    const pending = bindAccountProfile({ principalId: 'user-1', client: refetch })
    expect(accountPhoto()).toBe(PHOTO)
    resolve({ profile: { name: null, photo: PHOTO, updatedAt: null } })
    await pending
    await bindAccountProfile({ principalId: 'user-2', client: account().client })
    expect(accountPhoto()).toBeUndefined()
  })

  test('an unreachable account service shows the default icon and caches nothing', async () => {
    await bindAccountProfile({ principalId: 'user-1', client: account({}, { fail: true }).client })
    expect(accountPhoto()).toBeUndefined()
    expect(accountProfileAvailable()).toBe(true)
  })

  test('a device copy is offered once to an empty account and moves on request', async () => {
    localStorage.setItem(LOCAL_PROFILE_STORAGE_KEY, JSON.stringify({ name: 'dev', photo: PHOTO }))
    const { client, calls } = account()
    const offers: Array<() => Promise<boolean>> = []
    await bindAccountProfile({ principalId: 'user-1', client }, (legacy, move) => {
      expect(legacy).toEqual({ name: 'dev', photo: PHOTO })
      offers.push(move)
    })
    expect(offers).toHaveLength(1)
    // Deleted when offered, so it is never offered again, moved or not.
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).toBeNull()
    expect(accountPhoto()).toBeUndefined()
    expect(await offers[0]!()).toBe(true)
    expect(calls).toEqual(['get', 'upload image/webp', 'update {"name":"dev"}'])
    expect(accountPhoto()).toBe(OTHER)
    expect(accountProfileName()).toBe('dev')

    await bindAccountProfile(null)
    await bindAccountProfile({ principalId: 'user-1', client }, () => offers.push(async () => true))
    expect(offers).toHaveLength(1)
  })
})

const mount = (readPhoto?: (file: Blob) => Promise<string>) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ProfileSettings readPhoto={readPhoto} />, host))
  flush()
  return host
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((item) => item.textContent === text)
const deferred = () => {
  let resolve!: (photo: string) => void
  const promise = new Promise<string>((done) => (resolve = done))
  return { promise, resolve }
}
const choose = async (host: HTMLElement) => {
  const input = host.querySelector('input[type="file"]') as HTMLInputElement
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['x'], 'me.png', { type: 'image/png' })],
  })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
}

describe('ProfileSettings', () => {
  test('signed out, shows no photo or name rows', () => {
    const host = mount(async () => PHOTO)
    expect(host.querySelector('[data-slot="profile-photo-setting"]')).toBeNull()
    expect(host.querySelector('input[aria-label="Name"]')).toBeNull()
  })

  test('uploads a photo to the account, previews it, and removes it', async () => {
    const { client, calls } = account()
    await bindAccountProfile({ principalId: 'user-1', client })
    const host = mount(async () => PHOTO)
    expect(button(host, 'Upload')).toBeDefined()
    expect(button(host, 'Remove')).toBeUndefined()
    await choose(host)
    await settle()
    flush()
    expect(accountPhoto()).toBe(OTHER)
    expect(host.querySelector('[data-testid="profile-photo-preview"]')?.getAttribute('src')).toBe(
      OTHER
    )
    button(host, 'Remove')!.click()
    await settle()
    flush()
    expect(accountPhoto()).toBeUndefined()
    expect(button(host, 'Upload')).toBeDefined()
    expect(calls).toEqual(['get', 'upload image/webp', 'update {"photo":null}'])
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).toBeNull()
  })

  test('says so when the image cannot be read and keeps the account photo', async () => {
    await bindAccountProfile({ principalId: 'user-1', client: account({ photo: PHOTO }).client })
    const host = mount(async () => {
      throw new Error('decode')
    })
    clearRecordedToasts()
    await choose(host)
    flush()
    expect(recordedToasts).toContainEqual({ tone: 'error', title: 'Couldn’t use that image' })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(accountPhoto()).toBe(PHOTO)
  })

  test('a read still in flight is dropped once the account signs out', async () => {
    const { client, calls } = account()
    await bindAccountProfile({ principalId: 'user-1', client })
    const pending = deferred()
    const host = mount(() => pending.promise)
    await choose(host)
    await bindAccountProfile(null)
    pending.resolve(PHOTO)
    await settle()
    expect(calls).toEqual(['get'])
    expect(accountPhoto()).toBeUndefined()
  })

  test('the newest choice wins when an older read finishes last', async () => {
    const { client, calls } = account()
    await bindAccountProfile({ principalId: 'user-1', client })
    const reads = [deferred(), deferred()]
    let call = 0
    const host = mount(() => reads[call++]!.promise)
    await choose(host)
    await choose(host)
    reads[1]!.resolve(PHOTO)
    await settle()
    reads[0]!.resolve('data:image/webp;base64,T0xE')
    await settle()
    expect(calls).toEqual(['get', 'upload image/webp'])
  })

  test('a saved name and email are read again when the read at sign-in failed', async () => {
    const options = { fail: true }
    const { client, calls } = account({ email: 'octy@example.com', name: 'Octy' }, options)
    await bindAccountProfile({ principalId: 'user-1', client })
    expect(accountEmail()).toBe('')
    options.fail = false
    const host = mount()
    await settle()
    flush()
    const input = host.querySelector('input[aria-label="Name"]') as HTMLInputElement
    expect(input.value).toBe('Octy')
    expect(accountEmail()).toBe('octy@example.com')
    // Read once: opening Settings again asks nothing more.
    mount()
    await settle()
    expect(calls).toEqual(['get', 'get'])
    await bindAccountProfile(null)
    expect(accountEmail()).toBe('')
  })

  test('saves the name to the account on blur', async () => {
    const { client, profile } = account()
    await bindAccountProfile({ principalId: 'user-1', client })
    const host = mount()
    const input = host.querySelector('input[aria-label="Name"]') as HTMLInputElement
    input.value = ' octy '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    expect(accountProfileName()).toBe('')
    input.dispatchEvent(new Event('blur'))
    await settle()
    flush()
    expect(accountProfileName()).toBe('octy')
    expect(profile.name).toBe('octy')
    expect(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)).toBeNull()
  })

  test('a name that could not be saved stays in the field to try again', async () => {
    clearRecordedToasts()
    const options = { fail: false }
    const { client } = account({}, options)
    await bindAccountProfile({ principalId: 'user-1', client })
    options.fail = true
    const host = mount()
    const input = host.querySelector('input[aria-label="Name"]') as HTMLInputElement
    input.value = 'octy'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    input.dispatchEvent(new Event('blur'))
    await settle()
    flush()
    expect(recordedToasts.map((entry) => entry.title)).toContain('Couldn’t save your name')
    expect(input.value).toBe('octy')
    options.fail = false
    input.dispatchEvent(new Event('blur'))
    await settle()
    flush()
    expect(accountProfileName()).toBe('octy')
  })

  test('starts with the sign-up name; a typed one replaces it, and clearing brings it back', async () => {
    const { client, calls } = account({}, { signUpName: 'Sam Carter' })
    await bindAccountProfile({ principalId: 'user-1', client })
    const host = mount()
    const input = host.querySelector('input[aria-label="Name"]') as HTMLInputElement
    const commit = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      flush()
      input.dispatchEvent(new Event('blur'))
      await settle()
      flush()
    }
    expect(input.value).toBe('Sam Carter')
    // Typed back to what it was: nothing to save.
    await commit('Sam Carter ')
    expect(calls).toEqual(['get'])
    expect(input.value).toBe('Sam Carter')
    await commit('Sam')
    expect(accountProfileName()).toBe('Sam')
    await commit('')
    expect(accountProfileName()).toBe('Sam Carter')
    expect(input.value).toBe('Sam Carter')
    expect(calls).toEqual(['get', 'update {"name":"Sam"}', 'update {"name":null}'])
  })

  test('a sign-up name does not stop the offer to move what this device kept', async () => {
    localStorage.setItem(LOCAL_PROFILE_STORAGE_KEY, JSON.stringify({ name: 'dev', photo: PHOTO }))
    const { client } = account({}, { signUpName: 'Sam Carter' })
    let offers = 0
    await bindAccountProfile({ principalId: 'user-1', client }, () => offers++)
    expect(offers).toBe(1)
  })
})
