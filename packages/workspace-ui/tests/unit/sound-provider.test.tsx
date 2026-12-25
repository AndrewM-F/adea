import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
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
const { promisesSettled, until } = await import('./until')
/** The toggle is pressed once the provider has applied the mute; its name stays the same. */
const muted = async (pressed: boolean) => {
  await until(
    () => button()?.getAttribute('aria-pressed') === String(pressed),
    `the toggle to be ${pressed ? 'pressed' : 'released'}`
  )
  expect(button().getAttribute('aria-label')).toBe('Mute music')
}

test('the provided music toggle follows the mute it toggles', async () => {
  dispose = render(
    () => (
      <SoundProvider>
        <MusicToggle />
      </SoundProvider>
    ),
    document.body
  )
  await muted(false)
  button().click()
  await muted(true)
  button().click()
  await muted(false)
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
  await muted(true)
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
  await until(() => ready!(), 'playback unlocked')
  const { soundController } = await import('../../../audio/src/controller')
  let unlocks = 0
  const original = soundController.unlock.bind(soundController)
  soundController.unlock = async () => {
    unlocks += 1
    return original()
  }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }))
  window.dispatchEvent(new PointerEvent('pointerdown'))
  // An unlock would start from the gesture's own handler; none has once queued work has run.
  await promisesSettled()
  expect(unlocks).toBe(0)
  soundController.unlock = original
})

test('unmuting clears a mute stored under the old key, so it stays unmuted after a restart', async () => {
  const { SoundController } = await import('../../../audio/src/controller')
  localStorage.setItem('adea:audio:muted', '1')
  const controller = new SoundController()
  expect(controller.musicMuted).toBe(true)
  controller.setMusicMuted(false)
  expect(new SoundController().musicMuted).toBe(false)
})
