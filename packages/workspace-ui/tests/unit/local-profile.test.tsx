// Settings › Account's profile photo and username: kept on this device in one localStorage
// record, normalized on read, and edited through the rows the way a person uses them. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const {
  centerSquare,
  LOCAL_PROFILE_STORAGE_KEY,
  localProfile,
  normalizeLocalProfile,
  readLocalProfile,
  updateLocalProfile,
  writeLocalProfile,
} = await import('../../src/local-profile')
const { ProfileSettings } = await import('../../src/profile-settings')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')

const PHOTO = 'data:image/webp;base64,UklGRg=='
const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  updateLocalProfile({ name: '', photo: '' })
  flush()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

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

describe('local profile', () => {
  test('round-trips a name and photo, and clears the record when both are empty', () => {
    const storage = memory()
    expect(readLocalProfile(storage)).toEqual({ name: '', photo: '' })
    expect(writeLocalProfile({ name: '  Andrew   M ', photo: PHOTO }, storage)).toBe(true)
    expect(readLocalProfile(storage)).toEqual({ name: 'Andrew M', photo: PHOTO })
    writeLocalProfile({ name: '', photo: '' }, storage)
    expect(storage.items.has(LOCAL_PROFILE_STORAGE_KEY)).toBe(false)
  })

  test('drops a photo that is not a small inline png, jpeg or webp, and caps the name', () => {
    for (const photo of [
      'https://example.com/me.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'javascript:alert(1)',
      `data:image/png;base64,${'A'.repeat(200_001)}`,
    ])
      expect(normalizeLocalProfile({ photo }).photo).toBe('')
    expect(normalizeLocalProfile({ name: 'x'.repeat(80) }).name).toHaveLength(40)
    expect(readLocalProfile(memory('not json'))).toEqual({ name: '', photo: '' })
  })

  test('crops the centered square of a wide or tall image', () => {
    expect(centerSquare(400, 200)).toEqual({ x: 100, y: 0, side: 200 })
    expect(centerSquare(100, 300)).toEqual({ x: 0, y: 100, side: 100 })
  })
})

const mount = (readPhoto?: (file: Blob) => Promise<string>) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ProfileSettings readPhoto={readPhoto} />, host))
  return host
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((item) => item.textContent === text)
const deferred = () => {
  let resolve!: (photo: string) => void
  const promise = new Promise<string>((done) => (resolve = done))
  return { promise, resolve }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const choose = async (host: HTMLElement) => {
  const input = host.querySelector('input[type="file"]') as HTMLInputElement
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['x'], 'me.png', { type: 'image/png' })],
  })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('ProfileSettings', () => {
  test('uploads a photo, previews it, and removes it', async () => {
    const host = mount(async () => PHOTO)
    expect(button(host, 'Upload')).toBeDefined()
    expect(button(host, 'Remove')).toBeUndefined()
    await choose(host)
    expect(localProfile().photo).toBe(PHOTO)
    expect(host.querySelector('[data-testid="profile-photo-preview"]')?.getAttribute('src')).toBe(
      PHOTO
    )
    button(host, 'Remove')!.click()
    flush()
    expect(localProfile().photo).toBe('')
    expect(button(host, 'Upload')).toBeDefined()
  })

  test('says so when the image cannot be read and keeps the old photo', async () => {
    updateLocalProfile({ photo: PHOTO })
    const host = mount(async () => {
      throw new Error('decode')
    })
    clearRecordedToasts()
    await choose(host)
    flush()
    expect(recordedToasts).toContainEqual({ tone: 'error', title: 'Couldn’t use that image' })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(localProfile().photo).toBe(PHOTO)
  })

  test('Remove wins over a photo still being read', async () => {
    updateLocalProfile({ photo: PHOTO })
    const pending = deferred()
    const host = mount(() => pending.promise)
    await choose(host)
    button(host, 'Remove')!.click()
    pending.resolve('data:image/webp;base64,TkVX')
    await settle()
    expect(localProfile().photo).toBe('')
  })

  test('the newest choice wins when an older read finishes last', async () => {
    const reads = [deferred(), deferred()]
    let call = 0
    const host = mount(() => reads[call++]!.promise)
    await choose(host)
    await choose(host)
    reads[1]!.resolve('data:image/webp;base64,TkVX')
    await settle()
    reads[0]!.resolve('data:image/webp;base64,T0xE')
    await settle()
    expect(localProfile().photo).toBe('data:image/webp;base64,TkVX')
  })

  test('saves the username on blur', () => {
    const host = mount()
    const input = host.querySelector('input[aria-label="Username"]') as HTMLInputElement
    input.value = ' octy '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    expect(localProfile().name).toBe('')
    input.dispatchEvent(new Event('blur'))
    flush()
    expect(localProfile().name).toBe('octy')
    expect(JSON.parse(localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY)!).name).toBe('octy')
  })
})
