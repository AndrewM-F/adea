// Octy's default payer with two windows open: a window that set it once still sends with the payer
// chosen last, wherever that was.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { flush } = await import('solid-js')
// A copy of its own: in one run of all files, an earlier file's window is the one it would hear.
const page = 'windows'
const { octyDefaultPayer, setOctyDefaultPayer }: typeof import('../../src/octy-payer') =
  await import(`../../src/octy-payer?${page}`)

afterAll(() => GlobalRegistrator.unregister())

const KEY = 'adea.octy-payer.ws-1'
const savedElsewhere = (key: string | null) => {
  window.dispatchEvent(Object.assign(new Event('storage'), { key }))
  flush()
}

test('a payer changed in another window replaces the one picked here', () => {
  setOctyDefaultPayer('ws-1', 'hq_managed')
  setOctyDefaultPayer('ws-2', 'hq_managed')
  flush()
  localStorage.setItem(KEY, 'byo_api')
  savedElsewhere(KEY)
  expect(octyDefaultPayer('ws-1')).toBe('byo_api')
  expect(octyDefaultPayer('ws-2')).toBe('hq_managed')
  localStorage.removeItem(KEY)
  savedElsewhere(KEY)
  expect(octyDefaultPayer('ws-1')).toBeUndefined()
  localStorage.clear()
  savedElsewhere(null)
  expect(octyDefaultPayer('ws-2')).toBeUndefined()
})
