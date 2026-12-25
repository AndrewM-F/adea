import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { keepFocus } = await import('../../src/keep-focus')

let root: HTMLElement
let stop: () => void
const lost: string[] = []
const button = (name: string) => root.querySelector<HTMLButtonElement>(`#${name}`)!
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  document.body.innerHTML =
    '<div id="root"><h2 id="heading" tabindex="-1"></h2><button id="save"></button><button id="next"></button></div><button id="outside"></button>'
  root = document.querySelector<HTMLElement>('#root')!
  lost.length = 0
  stop = keepFocus(root, (element) => {
    lost.push(element.id)
    return button('heading')
  })
})
afterEach(() => stop())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a control that goes with its action gives the keyboard to the landing place', async () => {
  button('save').focus()
  button('save').remove()
  await settle()
  expect(document.activeElement?.id).toBe('heading')
  expect(lost).toEqual(['save'])
})

test('a control disabled while its action runs has the keyboard again afterwards', async () => {
  button('save').focus()
  // What a browser does with a focused control that is disabled.
  button('save').blur()
  button('save').disabled = true
  await settle()
  expect(document.activeElement).toBe(document.body)
  button('save').disabled = false
  await settle()
  expect(document.activeElement?.id).toBe('save')
  expect(lost).toEqual([])
})

test('focus the person moved or let go of is not taken', async () => {
  button('save').focus()
  button('save').disabled = true
  document.querySelector<HTMLElement>('#outside')!.focus()
  button('save').disabled = false
  await settle()
  expect(document.activeElement?.id).toBe('outside')
  button('next').focus()
  button('next').blur()
  await settle()
  button('next').remove()
  await settle()
  expect(document.activeElement).toBe(document.body)
})

test('leaving a control that changes the page as it loses focus is not undone', async () => {
  button('save').addEventListener('blur', () => button('save').append('left'))
  button('save').focus()
  // Between two controls a browser reports the change while nothing has focus yet.
  button('save').blur()
  await settle()
  expect(document.activeElement).toBe(document.body)
})
