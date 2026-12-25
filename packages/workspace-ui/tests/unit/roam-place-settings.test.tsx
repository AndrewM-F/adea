// Settings for one Roam place, used as a person uses them over a small in-memory Roam: what is in
// effect and where it comes from, changing it here and going back, what a role may not do, moving
// after reading what it changes, archive and restore, and links that survive a rename.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { RoamPlaceSettingsPanel } = await import('../../src/roam/place-settings')
const { roamRefusalText } = await import('../../src/roam/place-model')
const { chooseRoamPlace, chosenRoamPlace, roamPlaceHash } =
  await import('../../src/roam/place-link')
const { currentSettingsHash } = await import('../../src/settings-section')
const { fakeRoamPlaces } = await import('../fixtures/fake-roam-places')
const { promisesSettled, until } = await import('./until')

const disposers: (() => void)[] = []
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(() => GlobalRegistrator.unregister())

const button = (label: string, root: ParentNode = document) =>
  [...root.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === label
  )
const offered = () =>
  [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((each) =>
    each.textContent?.includes('Example Large')
  )
const refusedFor = (reason: string) => roamRefusalText(new RoamError('forbidden', reason))
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')

async function open(place: string, fake = fakeRoamPlaces()) {
  chooseRoamPlace(place)
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <RoamPlaceSettingsPanel roam={fake.roam} />, host))
  const text = () => host.textContent ?? ''
  const toggle = (label: string) =>
    host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  const field = (label: string) => toggle(label)!
  const type = (label: string, value: string) => {
    const input = field(label)
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
  }
  const pick = (label: string, value: string) => {
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const answer = async (label: string) => {
    await until(() => Boolean(dialog()), 'the question')
    button(label, dialog()!)!.click()
  }
  return { ...fake, host, text, toggle, button, type, pick, dialog, answer }
}

const BASH = 'Coding tools: Run commands'
const MANAGE = 'Coding tools: Change these tools'
const CHANGE = 'Change here: Coding tools'

describe('Roam place settings', () => {
  test('a project shows what is in effect and where each part comes from', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.toggle(BASH)), 'the tools')
    expect(view.text()).toContain('From all projects.')
    expect(view.host.querySelector<HTMLInputElement>('input[aria-label="Folder"]')!.value).toBe(
      '/work/website/shop'
    )
    expect(view.toggle(BASH)!.checked).toBe(true)
    expect(view.toggle(BASH)!.disabled).toBe(true)
    expect(view.text()).toContain('Set by a file')
    const places = [...view.host.querySelectorAll('select[aria-label="Settings for"] option')]
    expect(places.map((each) => each.textContent)).toEqual([
      'All projects',
      'Handbook',
      'Website',
      'Website / Shop',
      'Website / Shop / Fix the checkout',
    ])
  })

  test('tools are changed here without touching the places above, then put back', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.button(CHANGE)), 'the tools')
    view.button(CHANGE)!.focus()
    view.button(CHANGE)!.click()
    await until(() => view.toggle(BASH)?.disabled === false, 'its own tools')
    await promisesSettled()
    // The pressed button is gone; the keyboard goes on from the same tool set.
    expect(document.activeElement).not.toBe(document.body)
    expect(view.toggle(BASH)!.checked).toBe(true)
    view.toggle(BASH)!.click()
    await until(() => view.toggle(BASH)?.checked === false, 'the tool off')
    expect(view.nodes.get('root')!.tools.get('coding')!.get('bash')).toBe(true)
    // Roam never lets agents change their own tools again once a person stopped it.
    view.toggle(MANAGE)!.click()
    await until(() => view.toggle(MANAGE)?.checked === false, 'agents not changing them')
    expect(view.toggle(MANAGE)!.disabled).toBe(true)
    expect(view.toggle(BASH)!.disabled).toBe(false)
    view.button('Use the ones above: Coding tools')!.click()
    await view.answer('Go back')
    await until(() => view.toggle(BASH)?.checked === true, 'the tools from above')
    expect(view.toggle(BASH)!.disabled).toBe(true)
  })

  test('new chat defaults, inheritance and single settings save where they are shown', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.toggle('Share new chats')), 'the defaults')
    view.toggle('Share new chats')!.click()
    await until(() => view.toggle('Share new chats')?.checked === false, 'sharing off')
    view.type('Folder', '/work/shop-next')
    await until(() => view.nodes.get('shop')!.defaults!.folder === '/work/shop-next', 'the folder')
    view.toggle('Skills')!.click()
    await until(() => view.toggle('Skills')?.checked === false, 'skills off')
    expect(view.nodes.get('web')!.off.size).toBe(0)
    view.toggle('Use settings from above')!.click()
    await until(() => !view.nodes.get('shop')!.inherits, 'inheritance off')
  })

  test('the model for new chats is chosen here and shown by its name', async () => {
    const fake = fakeRoamPlaces()
    const shop = fake.nodes.get('shop')!
    const view = await open('shop', fake)
    await until(() => view.text().includes('Chosen in each chat'), 'the defaults')
    view.button('Model: Choose a model')!.click()
    await until(() => Boolean(offered()), 'the models')
    offered()!.click()
    await until(() => shop.defaults!.model !== null, 'the choice')
    expect(shop.defaults!.model).toEqual({ provider: 'p1', model: 'large', thinking: 'medium' })
    await until(() => view.text().includes('Example Large'), 'its name')
    expect(view.text()).not.toContain('p1')

    shop.defaults!.model = { provider: 'removed', model: 'old', thinking: 'off' }
    fake.changed()
    await until(() => view.text().includes('no longer available'), 'that it is gone')
    expect(view.text()).not.toContain('removed')
    view.button('Choose in each chat')!.click()
    await until(() => shop.defaults!.model === null, 'no choice')
  })

  test('a chat shows its project’s defaults, leads to them, and can be pinned', async () => {
    const view = await open('chat')
    await until(() => Boolean(view.toggle('Pin this chat')), 'the pin')
    expect(view.text()).toContain('From Shop.')
    expect(view.toggle('Share new chats')!.disabled).toBe(true)
    expect(view.button('Add project')).toBeUndefined()
    view.toggle('Pin this chat')!.click()
    await until(() => view.toggle('Pin this chat')?.checked === true, 'the pin on')
    view.button('Open Shop')!.click()
    await until(() => view.toggle('Share new chats')?.disabled === false, 'the project')
    expect(chosenRoamPlace()).toBe('shop')
  })

  test('a viewer sees everything and is offered nothing', async () => {
    const view = await open('shop', fakeRoamPlaces({ root: null, web: null, shop: 'viewer' }))
    await until(() => Boolean(view.toggle(BASH)), 'the tools')
    // Places above that are not shared with them are never named.
    expect(view.text()).toContain('From a place above.')
    expect(view.text()).not.toContain('Website')
    for (const input of view.host.querySelectorAll('input')) expect(input.disabled).toBe(true)
    for (const label of [CHANGE, 'Archive', 'Add project'])
      expect(view.button(label)).toBeUndefined()
    expect(view.host.querySelector('select[aria-label="Move to"]')).toBeNull()
  })

  test('a move says what it changes first, and Cancel moves nothing', async () => {
    const view = await open('shop')
    const moveTo = 'select[aria-label="Move to"]'
    await until(() => Boolean(view.host.querySelector(moveTo)), 'the move')
    const targets = [...view.host.querySelectorAll(`${moveTo} option`)]
    expect(targets.map((each) => each.textContent)).toEqual([
      'Choose a place',
      'All projects',
      'Handbook',
    ])
    view.pick('Move to', 'docs')
    await until(() => Boolean(view.dialog()), 'the question')
    expect(view.dialog()!.textContent).toContain('Move Shop to Handbook?')
    expect(view.dialog()!.textContent).toContain('Stops using Release skill and 1 other setting.')
    expect(view.dialog()!.textContent).toContain('No longer shared with Sam.')
    await view.answer('Cancel')
    await until(() => !view.dialog(), 'the question gone')
    expect(view.nodes.get('shop')!.parent).toBe('web')
    view.pick('Move to', 'docs')
    await view.answer('Move')
    await until(() => view.nodes.get('shop')!.parent === 'docs', 'the move')
  })

  test('an archived project leaves the list and is restored from the place above', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.button('Archive')), 'archive')
    view.button('Archive')!.click()
    await until(() => Boolean(document.querySelector('[role="alertdialog"]')), 'the question')
    const answer = [...document.querySelectorAll('[role="alertdialog"] button')].at(-1)!
    expect(answer.className).toContain('destructive')
    await view.answer('Archive')
    await until(() => !view.text().includes('Shop'), 'it gone')
    chooseRoamPlace('web')
    await until(() => Boolean(view.button('Restore Shop')), 'the archive')
    view.button('Restore Shop')!.click()
    await until(() => view.text().includes('Website / Shop'), 'it back')
    await until(() => !view.button('Restore Shop'), 'the archive empty')
  })

  test('a new project opens on its own settings', async () => {
    const view = await open('web')
    await until(() => Boolean(view.button('Add project')), 'the form')
    expect(view.button('Add project')!.disabled).toBe(true)
    view.type('Project name', 'Blog')
    view.type('Project folder', '/work/blog')
    await until(() => !view.button('Add project')!.disabled, 'the button')
    view.button('Add project')!.click()
    await until(
      () => view.host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value === 'Blog',
      'the new project'
    )
  })

  test('a refused change is said in a toast and the shown value returns', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.toggle('Skills')), 'the settings')
    view.state.refuse = new RoamError('forbidden')
    view.toggle('Skills')!.click()
    await until(() => recordedTitles().length > 0, 'the toast')
    expect(recordedTitles()).toEqual(['You don’t have permission to change this.'])
    expect(view.toggle('Skills')!.checked).toBe(true)
    view.type('Name', 'Store')
    await until(
      () => view.host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value === 'Shop',
      'the old name'
    )
  })

  test('a refusal for the money says so, not that the person lacks permission', () => {
    expect(refusedFor('spend_limit_reached')).toContain('spending limit is reached')
    expect(refusedFor('workspace_spend_unavailable')).toContain('workspace pays')
    expect(refusedFor('spend_not_counted')).toContain('What was spent isn’t known')
  })

  test('a folder that can’t be used is not called forbidden', () => {
    expect(refusedFor('folderMissing')).toContain('doesn’t exist')
    expect(refusedFor('notAFolder')).toContain('not a folder')
    expect(roamRefusalText(new RoamError('invalid', 'args'))).toContain('full path')
  })

  test('a name typed while another change is saving goes to its own project', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.toggle('Skills')), 'the settings')
    const saving = Promise.withResolvers<void>()
    const { call } = view.roam
    view.roam.call = (async (op: never, input: never) => {
      if (op === 'places.switchSetting') await saving.promise
      return call(op, input)
    }) as typeof call
    view.toggle('Skills')!.click()
    await promisesSettled()
    view.type('Name', 'Store')
    await promisesSettled()
    view.pick('Settings for', 'docs')
    const name = () => view.host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value
    await until(() => name() === 'Handbook', 'the other project')
    saving.resolve()
    await until(() => view.nodes.get('shop')!.name === 'Store', 'the name')
    expect(view.nodes.get('docs')!.name).toBe('Handbook')
  })

  test('a folder typed while another change is saving goes to its own project', async () => {
    const view = await open('shop')
    await until(() => Boolean(view.toggle('Skills')), 'the settings')
    const saving = Promise.withResolvers<void>()
    const { call } = view.roam
    view.roam.call = (async (op: never, input: never) => {
      if (op === 'places.switchSetting') await saving.promise
      return call(op, input)
    }) as typeof call
    view.toggle('Skills')!.click()
    await promisesSettled()
    view.type('Folder', '/work/store')
    await promisesSettled()
    view.pick('Settings for', 'docs')
    const name = () => view.host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value
    await until(() => name() === 'Handbook', 'the other project')
    saving.resolve()
    await until(() => view.nodes.get('shop')!.defaults!.folder === '/work/store', 'the folder')
  })

  test('a link opens its place, also after a rename, and a stale one opens the top', async () => {
    expect(currentSettingsHash(roamPlaceHash('docs'))).toBe('#settings/workspace-overrides')
    expect(chosenRoamPlace()).toBe('docs')
    const view = await open('docs')
    const name = () => view.host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value
    await until(() => name() === 'Handbook', 'the place')
    view.type('Name', 'Guide')
    await until(() => name() === 'Guide', 'the new name')
    currentSettingsHash(roamPlaceHash('gone'))
    await until(() => name() === undefined && view.text().includes('Coding tools'), 'the top')
    currentSettingsHash(roamPlaceHash('docs'))
    await until(() => name() === 'Guide', 'the place again')
    await promisesSettled()
    expect(currentSettingsHash('#settings/workspace-overrides/%E0%A4%A')).toBe(
      '#settings/workspace-overrides'
    )
  })
})
