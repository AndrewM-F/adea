// Settings › Notifications: choosing a custom completion sound leaves keyboard focus where it was.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CompletionSoundSetting } = await import('../../src/completion-sound-setting')
type Service = NonNullable<Parameters<typeof CompletionSoundSetting>[0]['service']>

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('Choose file rests while its window is open and keeps keyboard focus', async () => {
  const answer = Promise.withResolvers<{ chosen: false }>()
  let asked = 0
  const service = {
    status: async () => ({ customName: 'ding.wav' }),
    chooseCustom: () => {
      asked += 1
      return answer.promise
    },
  } as unknown as Service
  dispose = render(
    () => <CompletionSoundSetting value="custom" onChange={() => {}} service={service} />,
    document.body
  )
  await settle()
  const choose = [...document.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Choose file'
  )!
  choose.focus()
  choose.click()
  await settle()
  choose.click()
  // A native `disabled` would drop the focus; the browser does so, the test DOM does not.
  expect(choose.disabled).toBe(false)
  expect(choose.getAttribute('aria-disabled')).toBe('true')
  answer.resolve({ chosen: false })
  await settle()
  expect(asked).toBe(1)
  expect(choose.getAttribute('aria-disabled')).toBeNull()
  expect(document.activeElement).toBe(choose)
})
