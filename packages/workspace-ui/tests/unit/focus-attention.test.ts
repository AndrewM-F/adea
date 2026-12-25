// A field that takes focus when it appears does so a frame late. It must not take focus from a
// field the person has already reached.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { focusWithAttentionOnMount } from '../../src/focus-attention'

GlobalRegistrator.register()

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

beforeEach(() => {
  document.body.innerHTML =
    '<div id="dialog" tabindex="-1"><button id="open"></button><input id="picker" /><input id="key" /></div>'
  element('open').focus()
})
afterEach(() => {
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  await frame()
  await frame()
}

test('the field takes focus, with its ring, after the click that opened it', async () => {
  focusWithAttentionOnMount(element('key'))
  // A dialog moves focus to itself when the control that had it goes away.
  element('dialog').focus()
  await settle()
  expect(document.activeElement?.id).toBe('key')
  expect(element('key').hasAttribute('data-focus-attention')).toBe(true)
})

test('the field leaves focus with another field the person reached first', async () => {
  focusWithAttentionOnMount(element('key'))
  element('picker').focus()
  await settle()
  expect(document.activeElement?.id).toBe('picker')
  expect(element('key').hasAttribute('data-focus-attention')).toBe(false)
})
