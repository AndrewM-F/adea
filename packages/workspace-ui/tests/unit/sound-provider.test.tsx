import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { MusicToggle, SoundProvider, useSound } = await import('../../../audio/src/sound')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const button = () => document.querySelector('button')!
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the provided music toggle follows the mute it toggles', async () => {
  dispose = render(
    () => (
      <SoundProvider>
        <MusicToggle />
      </SoundProvider>
    ),
    document.body
  )
  await settle()
  expect(button().getAttribute('aria-label')).toBe('Mute music')
  button().click()
  await settle()
  expect(button().getAttribute('aria-label')).toBe('Unmute music')
  button().click()
  await settle()
  expect(button().getAttribute('aria-label')).toBe('Mute music')
})

test('a stored mute shows on the provided toggle once the provider reads it', async () => {
  localStorage.setItem('adea:audio:music-muted', '1')
  const { soundController } = await import('../../../audio/src/controller')
  soundController.setMusicMuted(true)
  dispose = render(
    () => (
      <SoundProvider>
        <MusicToggle />
      </SoundProvider>
    ),
    document.body
  )
  await settle()
  expect(document.querySelector('button')!.getAttribute('aria-label')).toBe('Unmute music')
  soundController.setMusicMuted(false)
})

test('playback unlocks on the first gesture and stops listening after it', async () => {
  let ready: (() => boolean) | undefined
  function Probe() {
    const sound = useSound()
    ready = () => sound.ready
    return null
  }
  dispose = render(
    () => (
      <SoundProvider>
        <Probe />
      </SoundProvider>
    ),
    document.body
  )
  expect(ready!()).toBe(false)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  await settle()
  expect(ready!()).toBe(true)
  const { soundController } = await import('../../../audio/src/controller')
  let unlocks = 0
  const original = soundController.unlock.bind(soundController)
  soundController.unlock = async () => {
    unlocks += 1
    return original()
  }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }))
  window.dispatchEvent(new PointerEvent('pointerdown'))
  await settle()
  expect(unlocks).toBe(0)
  soundController.unlock = original
})
