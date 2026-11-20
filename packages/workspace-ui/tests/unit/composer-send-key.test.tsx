// The composer send key: which key sends, how a bare Enter is kept as a line break, and the row
// that changes it. The DOM is registered before the modules load, as the other component tests do.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const {
  composerSendHint,
  composerSendKey,
  installComposerSendKey,
  keepsLineBreak,
  setComposerSendKey,
} = await import('../../src/composer-send-key')
const { ComposerSendKeySetting } = await import('../../src/composer-send-key-setting')

const disposers: Array<() => void> = []
beforeEach(() => setComposerSendKey('enter'))
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const textarea = () => {
  document.body.innerHTML =
    '<form data-slot="message-composer"><textarea></textarea></form><textarea id="elsewhere"></textarea>'
  return document.querySelector('textarea')!
}
const key = (init: KeyboardEventInit) =>
  new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })

describe('which key sends', () => {
  test('Enter by default, and the choice is kept on this device', () => {
    expect(composerSendKey()).toBe('enter')
    setComposerSendKey('mod-enter')
    flush()
    expect(localStorage.getItem('adea:composer-send-key:v1')).toBe('mod-enter')
    setComposerSendKey('enter')
    flush()
    expect(localStorage.getItem('adea:composer-send-key:v1')).toBeNull()
  })

  test('the hint names the key', () => {
    expect(composerSendHint('enter', 'Ctrl')).toBe('Enter to send · Shift+Enter newline')
    expect(composerSendHint('mod-enter', 'Ctrl')).toBe('Ctrl+Enter to send · Enter newline')
  })
})

describe('keeping a bare Enter as a line break', () => {
  test('only in Ctrl/Cmd+Enter mode, only for a bare Enter, only inside a composer', () => {
    const field = textarea()
    const bare = {
      key: 'Enter',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      isComposing: false,
    }
    expect(keepsLineBreak({ ...bare, target: field }, 'enter')).toBe(false)
    expect(keepsLineBreak({ ...bare, target: field }, 'mod-enter')).toBe(true)
    expect(keepsLineBreak({ ...bare, ctrlKey: true, target: field }, 'mod-enter')).toBe(false)
    expect(keepsLineBreak({ ...bare, metaKey: true, target: field }, 'mod-enter')).toBe(false)
    expect(keepsLineBreak({ ...bare, shiftKey: true, target: field }, 'mod-enter')).toBe(false)
    expect(keepsLineBreak({ ...bare, key: 'a', target: field }, 'mod-enter')).toBe(false)
    expect(keepsLineBreak({ ...bare, isComposing: true, target: field }, 'mod-enter')).toBe(false)
    expect(
      keepsLineBreak({ ...bare, target: document.getElementById('elsewhere') }, 'mod-enter')
    ).toBe(false)
  })

  test('the listener stops a bare Enter before the composer sees it, and nothing else', () => {
    const field = textarea()
    const seen: string[] = []
    field.addEventListener('keydown', (event) =>
      seen.push(`${event.ctrlKey ? 'ctrl+' : ''}${event.key}`)
    )
    disposers.push(installComposerSendKey())
    setComposerSendKey('mod-enter')
    flush()
    field.dispatchEvent(key({}))
    field.dispatchEvent(key({ ctrlKey: true }))
    field.dispatchEvent(key({ key: 'a' }))
    expect(seen).toEqual(['ctrl+Enter', 'a'])
    // The browser's own line break is not cancelled.
    expect(field.dispatchEvent(key({}))).toBe(true)
    setComposerSendKey('enter')
    flush()
    field.dispatchEvent(key({}))
    expect(seen.at(-1)).toBe('Enter')
  })
})

describe('the setting row', () => {
  test('shows the current key and changes it', () => {
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(render(() => <ComposerSendKeySetting />, host))
    const buttons = [...host.querySelectorAll('button')]
    const enter = buttons.find((button) => button.textContent === 'Enter')!
    const modEnter = buttons.find((button) => button.textContent?.endsWith('+Enter'))!
    expect(enter.getAttribute('aria-pressed')).toBe('true')
    modEnter.click()
    flush()
    expect(composerSendKey()).toBe('mod-enter')
    expect(modEnter.getAttribute('aria-pressed')).toBe('true')
    setComposerSendKey('enter')
    flush()
    expect(enter.getAttribute('aria-pressed')).toBe('true')
  })
})
