import { afterAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { focusWhenDrawn, keepFocusWhile } = await import('@adea-ai/app-ui/lib/focus-when-drawn')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement

beforeEach(() => {
  document.body.innerHTML =
    '<div role="dialog" tabindex="-1" id="dialog"><button id="save">Save</button><button id="next">Next</button></div>'
})

test('a control disabled while its work runs has focus again when it ends', async () => {
  let busy = false
  const setBusy = keepFocusWhile((value: boolean) => {
    busy = value
    byId('save').disabled = value
  })
  byId('save').focus()
  setBusy(true)
  // What the dialog does with focus that was dropped inside it.
  byId('dialog').focus()
  setBusy(false)
  await frame()
  expect(busy).toBe(false)
  expect(document.activeElement?.id).toBe('save')
})

test('a control its work removed hands focus to the fallback', async () => {
  const setBusy = keepFocusWhile(
    () => undefined,
    () => byId('next')
  )
  byId('save').focus()
  setBusy(true)
  byId('save').remove()
  byId('dialog').focus()
  setBusy(false)
  await frame()
  expect(document.activeElement?.id).toBe('next')
})

test('focus the person moved meanwhile stays where they put it', async () => {
  byId('save').focus()
  focusWhenDrawn(() => byId('save'))
  byId('next').focus()
  await frame()
  expect(document.activeElement?.id).toBe('next')
})

test('work started while focus was already lost hands it to the fallback', async () => {
  byId('dialog').focus()
  const setBusy = keepFocusWhile(
    () => undefined,
    () => byId('next')
  )
  setBusy(true)
  setBusy(false)
  await frame()
  expect(document.activeElement?.id).toBe('next')
})
