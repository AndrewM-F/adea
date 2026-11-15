import { expect, type Page } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'
import {
  settingsSectionLabels,
  settingsSections,
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
} from '../../../packages/workspace-ui/src/settings-section'
import { expectInsideWindow } from './helpers/window-fit'

/** A section's panel in the shared Settings dialog, which names each panel by its tab. */
const settingsPanel = (page: Page, label: string) =>
  page
    .getByRole('dialog', { name: 'Settings', exact: true })
    .getByRole('tabpanel', { name: label, exact: true })

/** The tab and the panel it controls name each other, so the panel is reachable from its tab. */
async function expectTabControlsPanel(
  page: Page,
  tab: ReturnType<Page['getByRole']>,
  label: string
) {
  const panel = settingsPanel(page, label)
  await expect(panel).toBeVisible()
  const panelId = await panel.getAttribute('id')
  expect(panelId).toBeTruthy()
  await expect(tab).toHaveAttribute('aria-controls', panelId!)
  await expect(panel).toHaveAttribute('aria-labelledby', (await tab.getAttribute('id'))!)
}

/**
 * Pins the Input & notifications regression (round 4): mounting that section
 * used to throw `useSound must be used within <SoundProvider>` from the
 * soundtrack row's MusicToggle, white-screening the app. The harness mounts
 * the dialog with no providers above it, so any section that stops rendering
 * standalone fails here instead of in the product.
 */
async function openSettingsHarness(
  page: Page,
  microphoneMode: 'retry' | 'delayed' | undefined = undefined,
  desktopPreferences = false,
  desktopWriteFailure = false,
  missingDesktopBridge = false,
  themeProvider = false
): Promise<Error[]> {
  const path = '/__workspace-settings'
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/input-notifications`)
  if (microphoneMode) {
    await page
      .locator('#harness-root')
      .evaluate(
        (element, mode) => element.setAttribute(`data-microphone-${mode}`, ''),
        microphoneMode
      )
  }
  if (desktopPreferences) {
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-desktop-preferences', ''))
  }
  if (desktopWriteFailure) {
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-desktop-write-failure', ''))
  }
  if (missingDesktopBridge) {
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-missing-desktop-bridge', ''))
  }
  if (themeProvider)
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-theme-provider', ''))
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
  return errors
}

test('every settings section survives missing desktop services and repeated navigation', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page, undefined, true, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  for (const section of [...settingsSections, ...settingsSections.toReversed()]) {
    const tab = dialog.getByRole('tab', {
      name: settingsSectionLabels[section],
      exact: true,
    })
    await tab.click()
    // Every section keeps the dialog inside the window.
    await expectInsideWindow(page, dialog)
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expectTabControlsPanel(page, tab, settingsSectionLabels[section])
    await expect(dialog).toBeVisible()
    expect(errors).toEqual([])
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Open settings fixture', exact: true }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
  expect(errors).toEqual([])
})

test('a profile photo and username are set in Account & app and kept on this device', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Account & app', exact: true }).click()
  const panel = settingsPanel(page, 'Account & app')
  const photoRow = panel.locator('[data-slot="profile-photo-setting"]')
  // A 2x1 PNG: the upload is center-cropped to a square.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=',
    'base64'
  )
  await photoRow
    .getByLabel('Profile photo file', { exact: true })
    .setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png })
  await expect(photoRow.getByTestId('profile-photo-preview')).toHaveAttribute(
    'src',
    /^data:image\/(?:webp|jpeg);base64,/
  )
  await expect(photoRow.getByRole('button', { name: 'Change', exact: true })).toBeVisible()
  const username = panel.getByRole('textbox', { name: 'Username', exact: true })
  await username.fill('octy')
  await username.press('Enter')
  const stored = await page.evaluate(() => localStorage.getItem('adea:local-profile:v1'))
  expect(JSON.parse(stored ?? '{}')).toMatchObject({ name: 'octy' })
  await photoRow.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(photoRow.getByTestId('profile-photo-preview')).toHaveCount(0)
  await expect(photoRow.getByRole('button', { name: 'Upload', exact: true })).toBeVisible()
  expect(errors).toEqual([])
})

test('the app icon choice sits in Account & app and saves from there', async ({ page }) => {
  const errors = await openSettingsHarness(page, undefined, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Account & app', exact: true }).click()
  const panel = settingsPanel(page, 'Account & app')
  const icons = panel.getByRole('group', { name: 'App icon', exact: true })
  await expect(icons).toBeVisible()
  const options = icons.getByRole('button')
  const second = options.nth(1)
  await expect(second).toHaveAttribute('aria-pressed', 'false')
  await second.click()
  await expect(second).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.getByText('Could not save the app icon.')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('a rejected microphone permission check stays recoverable and retries', async ({ page }) => {
  const errors = await openSettingsHarness(page, 'retry')
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const microphone = dialog.getByRole('button', { name: 'Check microphone', exact: true })
  await microphone.click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'Microphone access could not be checked. Try again.'
  )
  await expect(microphone).toBeEnabled()
  await microphone.click()
  await expect(dialog.getByRole('button', { name: 'granted', exact: true })).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('tab', { name: 'Privacy & data' }).click()
  await expect(settingsPanel(page, 'Privacy & data')).toBeVisible()
  expect(errors).toEqual([])
})

test('Name conversations from is kept on this device and cleared when back at the default', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Agents', exact: true }).click()
  const panel = settingsPanel(page, 'Agents')
  const naming = panel.getByRole('group', { name: 'Name conversations from' })
  const choice = (name: string) => naming.getByRole('button', { name, exact: true })
  await expect(choice('First message')).toHaveAttribute('aria-pressed', 'true')
  await choice('Short title').click()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:thread-title:v1')))
    .toBe('tidy')
  await choice('First message').click()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:thread-title:v1')))
    .toBeNull()
  expect(errors).toEqual([])
})

test('Show message times is off by default and kept on this device once chosen', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Agents', exact: true }).click()
  const times = settingsPanel(page, 'Agents').getByRole('switch', { name: 'Show message times' })
  const stored = () => page.evaluate(() => localStorage.getItem('adea:chat-view:v1'))
  await expect(times).not.toBeChecked()
  expect(await stored()).toBeNull()
  await times.press('Space')
  await expect(times).toBeChecked()
  await expect.poll(stored).toBe(JSON.stringify({ showTimes: true }))
  // Back at the default keeps nothing.
  await times.press('Space')
  await expect(times).not.toBeChecked()
  await expect.poll(stored).toBeNull()
  expect(errors).toEqual([])
})

test('Remember harness and model is on by default and can be turned off', async ({ page }) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Agents', exact: true }).click()
  const remember = settingsPanel(page, 'Agents').getByRole('switch', {
    name: 'Remember harness and model',
  })
  await expect(remember).toBeChecked()
  await page.evaluate(() =>
    localStorage.setItem(
      'adea:launch-selection:v1',
      JSON.stringify({
        remember: true,
        last: { harnessId: 'codex', modelId: 'gpt' },
        efforts: { codex: 'low' },
      })
    )
  )
  await remember.press('Space')
  await expect(remember).not.toBeChecked()
  // Turning it off forgets what was picked, including the reasoning level kept for each harness.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:launch-selection:v1')))
    .toBe(JSON.stringify({ remember: false, last: {}, efforts: {} }))
  await remember.press('Space')
  await expect(remember).toBeChecked()
  expect(errors).toEqual([])
})

test('Files editor choices are kept on this device and cleared when back at the defaults', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const panel = settingsPanel(page, 'Input & notifications')
  // Word wrap moved to Appearance › Code; autosave is three choices, so a button group.
  await expect(panel.getByRole('switch', { name: 'Word wrap' })).toHaveCount(0)
  const autosave = panel.getByRole('group', { name: 'Autosave' })
  await autosave.getByRole('button', { name: 'After typing', exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:files-editor:v1')))
    .toBe(JSON.stringify({ wordWrap: false, autosave: 'delay' }))
  // Back to the defaults leaves nothing stored.
  await autosave.getByRole('button', { name: 'Off', exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:files-editor:v1')))
    .toBeNull()
  expect(await dialog.getByRole('tab', { name: 'Input & notifications' }).count()).toBe(1)
  expect(errors).toEqual([])
})

test('Show hidden and ignored files is on by default and kept on this device only once turned off', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const panel = settingsPanel(page, 'Input & notifications')
  const hidden = panel.getByRole('switch', { name: 'Show hidden and ignored files' })
  const stored = () => page.evaluate(() => localStorage.getItem('adea:files-view:v1'))
  await expect(hidden).toBeChecked()
  expect(await stored()).toBeNull()
  await hidden.press('Space')
  await expect(hidden).not.toBeChecked()
  await expect.poll(stored).toBe(JSON.stringify({ showHidden: false }))
  // Back at the default keeps nothing.
  await hidden.press('Space')
  await expect(hidden).toBeChecked()
  await expect.poll(stored).toBeNull()
  expect(errors).toEqual([])
})

test('Send after dictating is off by default and kept on this device once chosen', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const panel = settingsPanel(page, 'Input & notifications')
  const sendAfter = panel.getByRole('switch', { name: 'Send after dictating' })
  await expect(sendAfter).not.toBeChecked()
  await sendAfter.press('Space')
  await expect(sendAfter).toBeChecked()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:dictation-auto-send:v1')))
    .toBe('on')
  await sendAfter.press('Space')
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('adea:dictation-auto-send:v1')))
    .toBeNull()
  expect(errors).toEqual([])
})

test('Device sync on the web is a read-only note that sync runs in the desktop app', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const tab = dialog.getByRole('tab', { name: 'Device sync', exact: true })
  await tab.click()
  await expectTabControlsPanel(page, tab, 'Device sync')
  const panel = settingsPanel(page, 'Device sync')
  await expect(panel).toContainText('Runs in the desktop app')
  await expect(panel).toContainText('Encrypted on your devices')
  await expect(panel.getByRole('switch')).toHaveCount(0)
  // Only the help icons are buttons here.
  await expect(
    panel.getByRole('button').and(panel.locator(':not([aria-label^="About "])'))
  ).toHaveCount(0)
  expect(errors).toEqual([])
})

test('Device sync without a reachable desktop shell says its status is unavailable', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page, undefined, false, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Device sync', exact: true }).click()
  await expect(settingsPanel(page, 'Device sync')).toContainText(
    "Sync status isn't available right now."
  )
  expect(errors).toEqual([])
})

test('a permission result from a closed dialog cannot change the reopened dialog', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page, 'delayed')
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Check microphone', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Check microphone', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Open settings fixture', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Check microphone', exact: true })).toBeEnabled()
  // Simulate host completion while the outside fixture control is inert behind the dialog.
  await page
    .locator('#resolve-permission-fixture')
    .evaluate((element: HTMLButtonElement) => element.click())
  await expect(dialog.getByRole('button', { name: 'Check microphone', exact: true })).toBeEnabled()
  await expect(dialog.getByRole('button', { name: 'granted', exact: true })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('the Input & notifications section renders without the app sound providers', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Input & notifications' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const panel = settingsPanel(page, 'Input & notifications')
  await expect(panel).toBeVisible()
  await expect(panel.getByText('Composer dictation')).toBeVisible()
  await expect(panel.getByText('Dictation language')).toBeVisible()
  await expect(panel.getByText('Workspace soundtrack')).toBeVisible()
  await expect(panel.getByText('Approval needed')).toBeVisible()
  // The soundtrack row composes the shared music toggle, which must render
  // (and stay operable) even though this tree has no SoundProvider.
  const musicToggle = panel.getByRole('button', { name: /music/ })
  await expect(musicToggle).toBeVisible()
  const pressedBefore = await musicToggle.getAttribute('aria-pressed')
  await musicToggle.click()
  await expect(musicToggle).not.toHaveAttribute('aria-pressed', pressedBefore ?? '')
  expect(errors).toEqual([])
})

test('leaving and re-entering the section keeps the dialog operable', async ({ page }) => {
  const errors = await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await page.getByRole('tab', { name: 'Privacy & data' }).click()
  await expect(settingsPanel(page, 'Privacy & data')).toBeVisible()
  await page.getByRole('tab', { name: 'Input & notifications' }).click()
  await expect(dialog).toBeVisible()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Check microphone' })).toBeVisible()
  expect(errors).toEqual([])
})

test('desktop settings persist changes after loading a missing preferences file', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page, undefined, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const inputPanel = settingsPanel(page, 'Input & notifications')
  const locale = inputPanel.getByRole('textbox', { name: 'Dictation language' })
  await expect(locale).toHaveValue('')
  const mentions = inputPanel.getByRole('switch', { name: 'Approval needed' })
  await expect(mentions).toBeChecked()
  await mentions.press('Space')
  await expect(mentions).not.toBeChecked()
  await expect(dialog.getByText('Settings saved', { exact: true })).toHaveCount(1)
  await locale.fill('es-PR')
  await locale.press('Tab')
  await expect(dialog.getByText('Settings saved', { exact: true })).toHaveCount(1)
  await dialog.getByRole('tab', { name: 'Privacy & data', exact: true }).click()
  const previews = dialog.getByRole('switch', { name: 'Private notification previews' })
  await expect(previews).not.toBeChecked()
  await previews.locator('..').click()
  await expect(previews).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Open settings fixture', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(locale).toHaveValue('es-PR')
  await expect(mentions).not.toBeChecked()
  await dialog.getByRole('tab', { name: 'Privacy & data', exact: true }).click()
  await expect(previews).toBeChecked()
  expect(errors).toEqual([])
})

test('an uncertain native settings write can be checked before another save', async ({ page }) => {
  const errors = await openSettingsHarness(page, undefined, true, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const mentions = dialog.getByRole('switch', { name: 'Approval needed' })
  await mentions.press('Space')
  const outcomeCheck = dialog.locator('[data-slot="settings-save-outcome-check"]')
  await expect(outcomeCheck).toContainText('The save may or may not have reached this device.')
  await expect(outcomeCheck.getByRole('button', { name: 'Check saved settings' })).toBeVisible()
  await expect(dialog).toBeVisible()
  await expect(mentions).toBeEnabled()

  // The fixture rejected the dispatched compare-save, so reconcile the shell's
  // authoritative snapshot before making another change.
  await outcomeCheck.getByRole('button', { name: 'Check saved settings' }).click()
  await expect(outcomeCheck).toHaveCount(0)
  await expect(mentions).toBeChecked()

  await mentions.press('Space')
  await expect(dialog.getByText('Settings saved', { exact: true })).toHaveCount(1)
  await expect(outcomeCheck).toHaveCount(0)
  await dialog.getByRole('tab', { name: 'Privacy & data', exact: true }).click()
  await expect(dialog.getByRole('switch', { name: 'Private notification previews' })).toBeVisible()
  expect(errors).toEqual([])
})

test('missing desktop bridge degrades private health and offers no System Settings actions without crashing', async ({
  page,
}) => {
  const errors = await openSettingsHarness(page, undefined, false, false, true)
  expect(await page.evaluate(() => Reflect.get(window, '__adeaDesktop'))).toBeUndefined()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Privacy & data', exact: true }).click()
  await expect(settingsPanel(page, 'Privacy & data')).toContainText(
    'Unavailable in this app or on this device.'
  )
  await dialog.getByRole('tab', { name: 'Permissions', exact: true }).click()
  const pane = dialog.getByRole('region', { name: 'macOS permissions' })
  // No bridge and no Mac: nothing to open, so the page offers no System Settings button.
  await expect(pane.getByRole('button', { name: 'Open System Settings' })).toHaveCount(0)
  await expect(pane.getByText('Cannot check').first()).toBeVisible()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
  expect(errors).toEqual([])
})

test('Settings holds a Workspaces group between Account and Workflows', async ({ page }) => {
  // With the theme provider the framework's Appearance section is listed too, after Account.
  const errors = await openSettingsHarness(page, undefined, false, false, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const tablist = dialog.getByRole('tablist', { name: 'Settings sections' })
  const adeaLabels = settingsSections.map((section) => settingsSectionLabels[section])
  await expect(tablist.getByRole('tab')).toHaveText([
    adeaLabels[0]!,
    'Appearance',
    ...adeaLabels.slice(1),
  ])
  const labels = await tablist.getByRole('tab').allTextContents()
  expect(labels.indexOf('Your workspaces')).toBeGreaterThan(labels.indexOf('Appearance'))
  expect(labels.indexOf('Your workspaces')).toBeLessThan(labels.indexOf('Agents'))
  for (const group of ['Account', 'Workspaces', 'Workflows', 'Data & access'])
    await expect(tablist.getByText(group, { exact: true }).first()).toBeVisible()
  expect(errors).toEqual([])
})

async function openWorkspaceSettingsHarness(
  page: Page,
  section: string,
  readOnly = false,
  deviceLocal = false,
  connections = false
): Promise<Error[]> {
  const path = '/__workspace-settings'
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/workspace-${section}`)
  if (readOnly)
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-read-only', ''))
  if (connections)
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-connections', ''))
  if (deviceLocal)
    await page.locator('#harness-root').evaluate((element) => {
      element.setAttribute('data-device-local', '')
      element.setAttribute('data-personal', '')
    })
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
  return errors
}

test('every workspace settings section renders standalone and keeps its deep link', async ({
  page,
}) => {
  const errors = await openWorkspaceSettingsHarness(page, 'general')
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(dialog).toBeVisible()
  const tablist = dialog.getByRole('tablist', { name: 'Settings sections' })
  await expect(tablist).toHaveAttribute('aria-orientation', 'vertical')
  for (const section of [...workspaceSettingsSections, ...workspaceSettingsSections.toReversed()]) {
    const tab = tablist.getByRole('tab', {
      name: workspaceSettingsSectionLabels[section],
      exact: true,
    })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expectTabControlsPanel(page, tab, workspaceSettingsSectionLabels[section])
    // Each workspace section names the workspace it configures.
    await expect(
      settingsPanel(page, workspaceSettingsSectionLabels[section]).getByText(
        'Settings for Settings harness',
        { exact: true }
      )
    ).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`#settings/workspace-${section}$`))
    expect(errors).toEqual([])
  }
  await tablist.getByRole('tab', { name: 'General', exact: true }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(tablist.getByRole('tab', { name: 'Providers', exact: true })).toBeFocused()
  await page.keyboard.press('End')
  await expect(tablist.getByRole('tab', { name: 'Permissions', exact: true })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tablist.getByRole('tab', { name: 'Account & app', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(new URL(page.url()).hash).toBe('')
  expect(errors).toEqual([])
})

test('General saves workspace identity changes as they are made', async ({ page }) => {
  const errors = await openWorkspaceSettingsHarness(page, 'general')
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeVisible()
  const panel = settingsPanel(page, 'General')
  await expect(panel.getByRole('status', { name: 'Workspace identity save status' })).toHaveText(
    'Changes save as you make them.'
  )
  // Order lives in the workspace menu, not in settings.
  await expect(panel.getByText('Workspace order')).toHaveCount(0)
  const name = panel.getByRole('textbox', { name: 'Workspace name' })
  await name.fill('Renamed harness')
  await name.press('Enter')
  await expect(panel.getByRole('status', { name: 'Workspace identity save status' })).toHaveText(
    'Saved.'
  )
  // The target banner follows the saved name.
  await expect(page.getByText('Settings for Renamed harness', { exact: true })).toBeVisible()
  await panel
    .getByRole('group', { name: 'Virtual world' })
    .getByRole('button', { name: 'Home', exact: true })
    .click()
  await expect
    .poll(async () =>
      JSON.parse((await page.locator('#harness-root').getAttribute('data-workspace')) ?? '{}')
    )
    .toMatchObject({ name: 'Renamed harness', scene: 'home', version: 3 })

  // The first swatch is "Inherit the app accent" and starts checked; a preset
  // replaces it and choosing Inherit again clears the override.
  const accent = panel.getByRole('radiogroup', { name: 'Workspace accent' })
  await expect(accent.getByRole('radio', { name: 'Inherit the app accent' })).toBeChecked()
  await accent.getByRole('radio', { name: 'Violet' }).press('Space')
  await expect
    .poll(async () =>
      JSON.parse((await page.locator('#harness-root').getAttribute('data-workspace')) ?? '{}')
    )
    .toMatchObject({ accent: 'violet', version: 4 })
  await accent.getByRole('radio', { name: 'Inherit the app accent' }).press('Space')
  await expect
    .poll(async () =>
      JSON.parse((await page.locator('#harness-root').getAttribute('data-workspace')) ?? '{}')
    )
    .toMatchObject({ accent: null, version: 5 })

  // A custom colour comes from the native color field behind the Custom button; no hex box.
  // It saves as lowercase #rrggbb and no preset stays checked.
  await expect(panel.getByRole('textbox', { name: 'Custom accent hex' })).toHaveCount(0)
  await panel.locator('input[type="color"]').fill('#3a7bd5')
  await expect
    .poll(async () =>
      JSON.parse((await page.locator('#harness-root').getAttribute('data-workspace')) ?? '{}')
    )
    .toMatchObject({ accent: '#3a7bd5', version: 6 })
  await expect(accent.getByRole('radio', { checked: true })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('Home on this device is customized and kept on the device, with no hosted call', async ({
  page,
}) => {
  const errors = await openWorkspaceSettingsHarness(page, 'general', false, true)
  const panel = settingsPanel(page, 'General')
  const status = panel.getByRole('status', { name: 'Workspace identity save status' })
  await expect(status).toHaveText('Changes save as you make them.')

  const name = panel.getByRole('textbox', { name: 'Workspace name' })
  await expect(name).toBeEnabled()
  await name.fill('My Mac')
  await name.press('Enter')
  await expect(status).toHaveText('Saved.')

  await panel.getByRole('button', { name: /^Workspace icon:/ }).click()
  await page.getByTitle('Rocket', { exact: true }).click()
  await expect(status).toHaveText('Saved.')
  await expect(panel.getByRole('button', { name: 'Workspace icon: Rocket' })).toBeVisible()

  await panel.locator('input[type="color"]').fill('#2563eb')
  await expect(panel.getByRole('button', { name: 'Custom', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )

  // Hosted-only rows are plain notes: nothing to load, nothing to fail.
  await expect(
    panel
      .locator('[data-slot="settings-row"]', { hasText: 'Archived workspaces' })
      .getByText('None')
  ).toBeVisible()
  await expect(panel.getByText('Archived workspaces could not be loaded.')).toHaveCount(0)
  await expect(panel.getByRole('alert')).toHaveCount(0)

  // The look survives a reload of the app: it lives on the device.
  await page.reload()
  await page.locator('#harness-root').evaluate((element) => {
    element.setAttribute('data-device-local', '')
    element.setAttribute('data-personal', '')
  })
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
  await expect(
    settingsPanel(page, 'General').getByRole('textbox', { name: 'Workspace name' })
  ).toHaveValue('My Mac')
  await expect(
    settingsPanel(page, 'General').getByRole('button', { name: 'Workspace icon: Rocket' })
  ).toBeVisible()
  expect(await page.locator('#harness-root').getAttribute('data-hosted-calls')).toBeNull()
  expect(errors).toEqual([])
})

test('a host without workspace updates renders General read-only', async ({ page }) => {
  const errors = await openWorkspaceSettingsHarness(page, 'general', true)
  const panel = settingsPanel(page, 'General')
  await expect(panel.getByRole('textbox', { name: 'Workspace name' })).toBeDisabled()
  await expect(panel.getByText('Changes save as you make them.')).toHaveCount(0)
  await expect(panel.getByRole('group', { name: 'Virtual world' })).toBeVisible()
  expect(errors).toEqual([])
})

/** Inert canary standing in for a provider key; it must never reappear on the page. */
const KEY_SECRET_CANARY = 'canary-provider-key-0b7e'

async function openControlPlaneHarness(
  page: Page,
  mode: 'scoped' | 'unavailable',
  section: 'providers' | 'skills',
  options: { connections?: boolean; modelSeed?: 'registered' } = {}
): Promise<Error[]> {
  const path = '/__workspace-settings'
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/workspace-${section === 'skills' ? 'providers' : section}`)
  await page.locator('#harness-root').evaluate(
    (element, [value, skills, connections, seed]) => {
      element.setAttribute('data-control-plane', value!)
      // The provider fixture's starting machine state (see control-plane-settings-fixture.ts).
      if (seed) element.setAttribute('data-model-seed', seed)
      // Skills lives in the Plugins dialog, not in a Settings section.
      if (skills) element.setAttribute('data-plugins-skills', '')
      // The desktop's workspace connections service, which runs harness sign-ins.
      if (connections) element.setAttribute('data-connections', '')
    },
    [
      mode,
      section === 'skills' ? 'skills' : '',
      options.connections ? 'yes' : '',
      options.modelSeed ?? '',
    ] as const
  )
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
  return errors
}

/** The Skills tab of the Plugins dialog, where a workspace's skills are managed. */
async function openSkillsTab(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Plugins', exact: true })
  await dialog.getByRole('tab', { name: 'Skills', exact: true }).click()
  return dialog
}

async function recordedRequests(page: Page) {
  return JSON.parse(
    (await page.locator('#harness-root').getAttribute('data-requests')) ?? '[]'
  ) as Array<{ method: string; path: string; body: Record<string, unknown> | null }>
}

test('Skills lists workspace and read-only system skills and deprecates after confirmation', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'skills')
  const panel = await openSkillsTab(page)
  await expect(panel.getByText('Release notes')).toBeVisible()
  await expect(panel.getByText('This workspace · 1.0.0 · revision 2')).toBeVisible()
  await expect(panel.getByText('Code review')).toBeVisible()
  await expect(panel.getByText('Read-only', { exact: true })).toHaveCount(1)
  // System items offer no lifecycle actions.
  await expect(panel.getByRole('button', { name: 'Deprecate Code review' })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Revoke Code review' })).toHaveCount(0)
  await expect(
    panel.getByText('No agent profiles are visible to this workspace yet.')
  ).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Reload skills' })).toBeVisible()

  await panel.getByRole('button', { name: 'Deprecate Release notes' }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Deprecate Release notes?')
  await confirm.getByRole('textbox', { name: 'Reason' }).fill('Replaced by 2.0.0')
  await confirm.getByRole('button', { name: 'Deprecate', exact: true }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'Release notes deprecated.' })
  ).toBeVisible()
  await expect(panel.getByText('Deprecated', { exact: true })).toBeVisible()
  const deprecation = (await recordedRequests(page)).find(({ path }) => path.endsWith('/deprecate'))
  expect(deprecation?.method).toBe('POST')
  expect(deprecation?.body).toMatchObject({ reason: 'Replaced by 2.0.0' })
  expect(String(deprecation?.body?.idempotencyKey)).toMatch(/^adea-/u)
  expect(errors).toEqual([])
})

test('Providers replaces and removes a key, then adds one picked from the list with a write-only key', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers')
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('heading', { name: 'Providers' })).toBeVisible()
  await expect(panel.getByText('API key · added 2026-10-06')).toBeVisible()
  // Nobody names a connector or types a provider.
  await expect(panel.getByText(/connector/iu)).toHaveCount(0)

  await panel.getByRole('button', { name: 'Replace the OpenAI key' }).click()
  await panel.getByRole('textbox', { name: 'New OpenAI key' }).fill(`${KEY_SECRET_CANARY}-2`)
  await panel.getByRole('button', { name: 'Replace', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: 'OpenAI key replaced.' })).toBeVisible()
  await expect(panel.getByText('API key · replaced 2026-10-07')).toBeVisible()

  await panel.getByRole('button', { name: 'Remove OpenAI' }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Remove OpenAI?')
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'OpenAI removed from this computer.' })
  ).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toHaveCount(0)

  await panel.getByRole('button', { name: 'Add provider' }).click()
  const add = page.getByRole('dialog', { name: 'Add provider' })
  await expect(add.getByRole('button', { name: /Sign in/u })).toBeVisible()
  await add.getByRole('button', { name: 'Add an API key' }).click()
  const form = page.getByRole('dialog', { name: 'Add an API key' })
  const picker = form.getByRole('combobox', { name: 'Provider' })
  await expect(picker).toHaveValue('openai')
  await picker.selectOption('anthropic')
  const key = form.getByLabel('API key', { exact: true })
  await expect(key).toHaveAttribute('type', 'password')
  await key.fill(KEY_SECRET_CANARY)
  await form.getByRole('button', { name: 'Connect' }).click()
  await expect(panel.getByRole('status').filter({ hasText: 'Anthropic connected.' })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Add an API key' })).toHaveCount(0)
  // The provider's own row, with its company mark.
  const anthropic = panel.locator('[data-slot="provider-row"]').filter({ hasText: 'Anthropic' })
  await expect(anthropic.getByText('Anthropic', { exact: true })).toBeVisible()
  await expect(anthropic.locator('[data-provider-mark="anthropic"]')).toBeVisible()

  const created = (await recordedRequests(page)).find(
    ({ method, path }) => method === 'POST' && path.endsWith('/provider-keys')
  )
  // The fixture records only the key's length, so the page itself never holds it.
  expect(created?.body).toEqual({
    idempotencyKey: expect.any(String),
    provider: 'anthropic',
    secret: `<${KEY_SECRET_CANARY.length} characters>`,
  })

  // The key left once per write and never appears anywhere in the page.
  expect(await page.content()).not.toContain(KEY_SECRET_CANARY)
  expect(errors).toEqual([])
})

type ModelState = {
  connections: {
    connectionRef: string
    provider: string
    status: string
    credentialRevision: number
  }[]
  defaults: {
    revision: number
    lead?: { connectionRef: string; providerModel: string }
    child?: { connectionRef: string; providerModel: string }
    direct?: { connectionRef: string; providerModel: string }
  }
}

/** The provider fixture's machine: its model connections and saved defaults. */
async function modelState(page: Page): Promise<ModelState> {
  return JSON.parse(
    (await page.locator('#harness-root').getAttribute('data-model-state')) ?? '{}'
  ) as ModelState
}

const activeConnections = (state: ModelState, provider: string) =>
  state.connections.filter((item) => item.provider === provider && item.status === 'active')

/** Makes the named machine calls refuse (`inventory`, `register`, `save`, `revoke`, `race`). */
async function failModelCalls(page: Page, ...names: string[]) {
  await page
    .locator('#harness-root')
    .evaluate((element, value) => element.setAttribute('data-model-fail', value), names.join(','))
}

async function replaceOpenAiKey(page: Page) {
  const panel = settingsPanel(page, 'Providers')
  await panel.getByRole('button', { name: 'Replace the OpenAI key' }).click()
  await panel.getByRole('textbox', { name: 'New OpenAI key' }).fill(`${KEY_SECRET_CANARY}-2`)
  await panel.getByRole('button', { name: 'Replace', exact: true }).click()
}

async function addAnthropicKey(page: Page) {
  const panel = settingsPanel(page, 'Providers')
  await panel.getByRole('button', { name: 'Add provider' }).click()
  await page
    .getByRole('dialog', { name: 'Add provider' })
    .getByRole('button', { name: 'Add an API key' })
    .click()
  const form = page.getByRole('dialog', { name: 'Add an API key' })
  await form.getByRole('combobox', { name: 'Provider' }).selectOption('anthropic')
  await form.getByLabel('API key', { exact: true }).fill(KEY_SECRET_CANARY)
  await form.getByRole('button', { name: 'Connect' }).click()
  await expect(page.getByRole('dialog', { name: 'Add an API key' })).toHaveCount(0)
}

test('a key saved before automatic setup is set up from its row and becomes the lead model', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers')
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByText('API key · added 2026-10-06 · Models not set up')).toBeVisible()
  expect((await modelState(page)).connections).toEqual([])

  await panel.getByRole('button', { name: 'Set up OpenAI models' }).click()
  await expect(
    panel
      .getByRole('status')
      .filter({ hasText: 'OpenAI models are set up. The lead now uses gpt-5.5.' })
  ).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Set up OpenAI models' })).toHaveCount(0)
  const state = await modelState(page)
  const [openai] = activeConnections(state, 'openai')
  expect(state.connections).toHaveLength(1)
  expect(state.defaults).toEqual({
    revision: 1,
    lead: { connectionRef: openai!.connectionRef, providerModel: 'gpt-5.5' },
    child: { connectionRef: openai!.connectionRef, providerModel: 'gpt-5.5' },
  })
  expect(errors).toEqual([])
})

test('replacing a key moves the lead, threads and direct sessions to it with their models', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    modelSeed: 'registered',
  })
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toBeVisible()
  await replaceOpenAiKey(page)
  await expect(
    panel.getByRole('status').filter({
      hasText: 'OpenAI key replaced. The lead, threads and direct sessions now use the new key.',
    })
  ).toBeVisible()

  const state = await modelState(page)
  const [current] = activeConnections(state, 'openai')
  expect(current).toMatchObject({ credentialRevision: 2 })
  expect(current!.connectionRef).not.toBe('mconn_seed_openai')
  expect(state.defaults).toEqual({
    revision: 5,
    lead: { connectionRef: current!.connectionRef, providerModel: 'gpt-5.5' },
    child: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
    direct: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
  })
  // The old connection went only once nothing named it.
  expect(state.connections.find((item) => item.connectionRef === 'mconn_seed_openai')?.status).toBe(
    'revoked'
  )
  expect(activeConnections(state, 'anthropic')).toHaveLength(1)
  expect(errors).toEqual([])
})

test('replacing a key leaves roles on other providers as they were', async ({ page }) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    modelSeed: 'registered',
  })
  const panel = settingsPanel(page, 'Providers')
  // Put the lead on Anthropic first, in Agent models, as a person would.
  await panel.getByRole('button', { name: /^Lead\b/u }).click()
  await page
    .getByRole('option')
    .filter({ hasText: 'claude-sonnet-5-5' })
    .filter({ hasText: 'Anthropic' })
    .click()
  await expect
    .poll(async () => (await modelState(page)).defaults.lead?.connectionRef)
    .toBe('mconn_seed_anthropic')

  await replaceOpenAiKey(page)
  await expect(
    panel.getByRole('status').filter({
      hasText: 'OpenAI key replaced. Threads and direct sessions now use the new key.',
    })
  ).toBeVisible()
  const state = await modelState(page)
  const [current] = activeConnections(state, 'openai')
  expect(state.defaults).toEqual({
    revision: 6,
    lead: { connectionRef: 'mconn_seed_anthropic', providerModel: 'claude-sonnet-5-5' },
    child: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
    direct: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
  })
  expect(errors).toEqual([])
})

test('a failed model registration is reported, and Set up models finishes it without a duplicate', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    modelSeed: 'registered',
  })
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toBeVisible()
  // A second Anthropic key cannot be added while one is connected, so remove it first.
  await panel.getByRole('button', { name: 'Remove Anthropic' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'Anthropic removed from this computer.' })
  ).toBeVisible()

  await failModelCalls(page, 'register')
  await addAnthropicKey(page)
  await expect(
    panel.getByRole('alert').filter({
      hasText:
        'The Anthropic key is saved, but its models could not be set up. Use Set up models on its row to try again.',
    })
  ).toBeVisible()
  await expect(panel.getByText(/Models not set up/u)).toBeVisible()
  expect(activeConnections(await modelState(page), 'anthropic')).toEqual([])

  await failModelCalls(page)
  await panel.getByRole('button', { name: 'Set up Anthropic models' }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'Anthropic models are set up.' })
  ).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Set up Anthropic models' })).toHaveCount(0)
  // The retry reused the saved key: one write of it, one connection.
  const writes = (await recordedRequests(page)).filter(
    ({ method, path }) => method === 'POST' && path.endsWith('/provider-keys')
  )
  expect(writes).toHaveLength(1)
  expect(activeConnections(await modelState(page), 'anthropic')).toHaveLength(1)
  expect(errors).toEqual([])
})

test('a model inventory that cannot be read is a failed setup, not a silent success', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers')
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('button', { name: 'Set up OpenAI models' })).toBeVisible()
  await failModelCalls(page, 'inventory')
  await addAnthropicKey(page)
  await expect(
    panel.getByRole('alert').filter({
      hasText: 'The Anthropic key is saved, but its models could not be set up.',
    })
  ).toBeVisible()
  await expect(panel.getByRole('status').filter({ hasText: 'Anthropic connected.' })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Set up Anthropic models' })).toBeVisible()
  expect((await modelState(page)).connections).toEqual([])

  await failModelCalls(page)
  await panel.getByRole('button', { name: 'Set up Anthropic models' }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: /^Anthropic models are set up\./u })
  ).toBeVisible()
  expect(errors).toEqual([])
})

test('a defaults save that loses a race is retried on the new revision', async ({ page }) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    modelSeed: 'registered',
  })
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toBeVisible()
  await failModelCalls(page, 'race')
  await replaceOpenAiKey(page)
  await expect(
    panel.getByRole('status').filter({ hasText: /^OpenAI key replaced\./u })
  ).toBeVisible()
  const state = await modelState(page)
  const [current] = activeConnections(state, 'openai')
  // The other writer's save took revision 5; this one saved on top of it.
  expect(state.defaults.revision).toBe(6)
  expect(state.defaults.lead).toEqual({
    connectionRef: current!.connectionRef,
    providerModel: 'gpt-5.5',
  })
  expect(errors).toEqual([])
})

test('defaults that cannot be saved keep the old connection working until the retry moves them', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    modelSeed: 'registered',
  })
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toBeVisible()
  await failModelCalls(page, 'save')
  await replaceOpenAiKey(page)
  await expect(
    panel.getByRole('alert').filter({
      hasText:
        'OpenAI models are registered, but the default models could not be updated. Use Set up models on its row to try again.',
    })
  ).toBeVisible()
  let state = await modelState(page)
  // Nothing was revoked while the defaults still name the old connection.
  expect(state.connections.find((item) => item.connectionRef === 'mconn_seed_openai')?.status).toBe(
    'active'
  )
  expect(state.defaults.lead?.connectionRef).toBe('mconn_seed_openai')

  await failModelCalls(page)
  await panel.getByRole('button', { name: 'Set up OpenAI models' }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'OpenAI models are set up.' })
  ).toBeVisible()
  state = await modelState(page)
  const [current] = activeConnections(state, 'openai')
  expect(activeConnections(state, 'openai')).toHaveLength(1)
  expect(current).toMatchObject({ credentialRevision: 2 })
  for (const role of ['lead', 'child', 'direct'] as const)
    expect(state.defaults[role]?.connectionRef).toBe(current!.connectionRef)
  expect(errors).toEqual([])
})

/** Closes Settings and opens it again, so the Providers pane mounts fresh. */
async function reopenSettings(page: Page) {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Open settings fixture' }).click()
  await expect(
    settingsPanel(page, 'Providers').getByRole('heading', { name: 'Providers' })
  ).toBeVisible()
}

for (const failure of ['register', 'save'] as const)
  test(`a replacement whose ${failure === 'register' ? 'registration' : 'defaults save'} failed still offers Set up models after Settings reopens`, async ({
    page,
  }) => {
    const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
      modelSeed: 'registered',
    })
    const panel = settingsPanel(page, 'Providers')
    await expect(panel.getByRole('button', { name: 'Replace the OpenAI key' })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Set up OpenAI models' })).toHaveCount(0)
    await failModelCalls(page, failure)
    await replaceOpenAiKey(page)
    await expect(
      panel.getByRole('alert').filter({ hasText: 'Use Set up models on its row to try again.' })
    ).toBeVisible()

    // A fresh pane knows nothing of the failure; the machine's state still says setup is due.
    await reopenSettings(page)
    const reopened = settingsPanel(page, 'Providers')
    await expect(
      reopened.getByText('API key · replaced 2026-10-07 · Models not set up')
    ).toBeVisible()
    let state = await modelState(page)
    expect(state.defaults.lead?.connectionRef).toBe('mconn_seed_openai')
    expect(
      state.connections.find((item) => item.connectionRef === 'mconn_seed_openai')?.status
    ).toBe('active')

    await failModelCalls(page)
    await reopened.getByRole('button', { name: 'Set up OpenAI models' }).click()
    await expect(
      reopened.getByRole('status').filter({ hasText: 'OpenAI models are set up.' })
    ).toBeVisible()
    await expect(reopened.getByRole('button', { name: 'Set up OpenAI models' })).toHaveCount(0)
    state = await modelState(page)
    const [current] = activeConnections(state, 'openai')
    expect(activeConnections(state, 'openai')).toHaveLength(1)
    expect(current).toMatchObject({ credentialRevision: 2 })
    expect(state.defaults).toMatchObject({
      lead: { connectionRef: current!.connectionRef, providerModel: 'gpt-5.5' },
      child: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
      direct: { connectionRef: current!.connectionRef, providerModel: 'gpt-5-mini' },
    })

    // Once finished, it stays finished across another reopen.
    await reopenSettings(page)
    await expect(
      settingsPanel(page, 'Providers').getByRole('button', { name: 'Set up OpenAI models' })
    ).toHaveCount(0)
    expect(errors).toEqual([])
  })

test('Sign in runs the harness sign-in and lists the subscription as signed in', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers', {
    connections: true,
  })
  const panel = settingsPanel(page, 'Providers')
  await panel.getByRole('button', { name: 'Add provider' }).click()
  await page
    .getByRole('dialog', { name: 'Add provider' })
    .getByRole('button', { name: /Sign in/u })
    .click()
  const signIn = page.getByRole('dialog', { name: 'Sign in' })
  await expect(signIn.getByText('Anthropic', { exact: true })).toBeVisible()
  await expect(signIn.getByText('OpenAI', { exact: true })).toBeVisible()
  await signIn.getByRole('button', { name: 'Sign in to Anthropic' }).click()
  await expect(
    panel.getByRole('status').filter({ hasText: 'Signed in to Anthropic.' })
  ).toBeVisible()
  await expect(panel.getByText('Claude Pro or Max, through Claude Code')).toBeVisible()
  expect(errors).toEqual([])
})

test('outside the desktop app providers say they stay on the workspace machine', async ({
  page,
}) => {
  const errors = await openControlPlaneHarness(page, 'unavailable', 'providers')
  const providers = settingsPanel(page, 'Providers')
  await expect(providers.getByText('Manage providers in Adea Desktop.')).toBeVisible()
  expect(errors).toEqual([])
})

test('an unconfigured deployment explains why Skills are unavailable', async ({ page }) => {
  const errors = await openControlPlaneHarness(page, 'unavailable', 'skills')
  const skills = await openSkillsTab(page)
  await expect(skills.getByText('Control Plane unavailable. Try later.')).toHaveCount(2)
  expect(errors).toEqual([])
})

// Token values arrive as `#rrggbb`; computed colors as `rgb(r, g, b)`.
// Normalize both to an [r, g, b] tuple before comparing.
function parseColor(value: string): number[] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const digits = hex[1]
    const full = digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits
    return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16))
  }
  return (value.match(/\d+(\.\d+)?/g) ?? []).map(Number).slice(0, 3)
}

test('settings notes keep the shared palette and sized marks', async ({ page }) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // The Input & notifications section ships a note with a leading mark. It is
  // the library Alert in a non-urgent `note` role, so it must not add to the
  // page's `alert` count.
  const panelLocator = settingsPanel(page, 'Input & notifications')
  const noteLocator = panelLocator.getByRole('note').filter({
    hasText: 'Applies to ADEA Desktop',
  })
  await expect(noteLocator).toBeVisible()
  await expect(noteLocator).toHaveAttribute('data-slot', 'alert')
  await expect(panelLocator.getByRole('alert')).toHaveCount(0)
  const iconLocator = noteLocator.locator('[data-slot="alert-icon"] svg')
  await expect(iconLocator).toBeVisible()
  const probe = await page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"] [role="tabpanel"]')
    const noteIcon = panel?.querySelector(
      '[data-slot="alert"][role="note"] [data-slot="alert-icon"] svg'
    )
    const root = getComputedStyle(document.documentElement)
    return {
      primaryToken: root.getPropertyValue('--primary').trim(),
      accentAlias: panel ? getComputedStyle(panel).getPropertyValue('--cw-accent-strong') : null,
      noteIconWidth: noteIcon ? getComputedStyle(noteIcon).width : null,
      noteIconHeight: noteIcon ? getComputedStyle(noteIcon).height : null,
    }
  })
  // The settings dialogs portal beside the workspace frame, so the palette
  // must resolve where the portaled content can see it: the shared --cw-*
  // aliases resolve at :root (#1115). An alias that resolves empty inside the
  // portaled panel leaves its accent marks foreground-toned.
  expect(probe.accentAlias?.trim()).toBeTruthy()
  expect(parseColor(probe.accentAlias!)).toEqual(parseColor(probe.primaryToken))
  // The note's mark is sized by the Alert, not lucide's 24px default.
  const noteIconWidth = Number.parseFloat(probe.noteIconWidth!)
  expect(noteIconWidth).toBeGreaterThan(0)
  expect(noteIconWidth).toBeLessThan(24)
  expect(Number.parseFloat(probe.noteIconHeight!)).toBeCloseTo(noteIconWidth, 1)
})

test('publish form textareas honor their rows contract', async ({ page }) => {
  const errors = await openControlPlaneHarness(page, 'scoped', 'skills')
  const panel = await openSkillsTab(page)
  await expect(panel.getByRole('button', { name: 'Publish a skill…' })).toBeVisible()
  await panel.getByRole('button', { name: 'Publish a skill…' }).click()
  const manifestLocator = panel.locator('#skills-publish-manifest')
  await expect(manifestLocator).toBeVisible()
  const probe = await page.evaluate(() => {
    const manifest = document.querySelector<HTMLTextAreaElement>('#skills-publish-manifest')
    const content = document.querySelector<HTMLTextAreaElement>('#skills-publish-content')
    return {
      manifest: manifest
        ? {
            fieldSizing: getComputedStyle(manifest).fieldSizing,
            rows: manifest.getAttribute('rows'),
            height: getComputedStyle(manifest).height,
          }
        : null,
      content: content
        ? {
            fieldSizing: getComputedStyle(content).fieldSizing,
            rows: content.getAttribute('rows'),
            height: getComputedStyle(content).height,
          }
        : null,
    }
  })
  // The shared Textarea sizes to its content by default; a caller that passes
  // `rows` contracts for that many visible lines, so the composition pins the
  // fixed sizing the rows attribute needs to win.
  expect(probe.manifest).toMatchObject({ fieldSizing: 'fixed', rows: '8' })
  expect(probe.content).toMatchObject({ fieldSizing: 'fixed', rows: '5' })
  expect(Number.parseFloat(probe.manifest!.height)).toBeGreaterThan(140)
  expect(Number.parseFloat(probe.content!.height)).toBeGreaterThan(90)
  expect(errors).toEqual([])
})

test('opening another workspace settings section resets its panel scroll position', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 540 })
  const errors = await openControlPlaneHarness(page, 'scoped', 'providers')
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  // The shared settings layout scrolls its panels in one viewport beside the navigation.
  const scrollport = dialog.locator('[data-slot="settings-layout-panels"]')
  await expect
    .poll(() => scrollport.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(100)
  await scrollport.evaluate((element) => {
    element.scrollTop = 100
  })
  await expect.poll(() => scrollport.evaluate((element) => element.scrollTop)).toBe(100)
  await dialog.getByRole('tab', { name: 'General', exact: true }).click()
  await expect(settingsPanel(page, 'General')).toBeVisible()
  await expect.poll(() => scrollport.evaluate((element) => element.scrollTop)).toBe(0)
  // The panel opens at its top with the workspace box first; the generic line that
  // used to precede it is gone, and the box stays pinned while the panel scrolls.
  await expect(
    settingsPanel(page, 'General').getByText('How this workspace looks and where it opens.')
  ).toHaveCount(0)
  const target = dialog.locator('[data-slot="settings-workspace-target"]')
  await expect(target).toBeInViewport({ ratio: 0.99 })
  await scrollport.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(target).toBeInViewport({ ratio: 0.99 })
  const pinned = await target.evaluate((element) => {
    const panels = element.closest('[data-slot="settings-layout-panels"]')!
    return element.getBoundingClientRect().top - panels.getBoundingClientRect().top
  })
  expect(pinned).toBeLessThan(24)
  expect(errors).toEqual([])
})

test('harness accounts list the installed harnesses, reorder them and make one the default', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.removeItem('adea:harness-order:v1'))
  const errors = await openWorkspaceSettingsHarness(page, 'providers', false, false, true)
  const panel = settingsPanel(page, 'Providers')
  const list = panel.getByRole('list', { name: 'Harnesses' })
  const rows = list.getByRole('listitem')
  await expect(rows).toHaveCount(3)
  // The installed harnesses come from the device; Pi leads until the person reorders them.
  await expect(rows.nth(0)).toContainText('Pi')
  await expect(rows.nth(0)).toContainText('Default')
  await expect(rows.nth(1)).toContainText('Claude Code')
  await expect(rows.nth(1).locator('[data-harness-mark="claude-code"]')).toBeVisible()
  await expect(rows.nth(0).getByRole('button', { name: /^Make .* the default$/ })).toHaveCount(0)

  // Make default lifts a row to the top and moves the badge.
  await rows.nth(2).getByRole('button', { name: 'Make Codex the default' }).click()
  await expect(rows.nth(0)).toContainText('Codex')
  await expect(rows.nth(0)).toContainText('Default')
  await expect(list.getByText('Default', { exact: true })).toHaveCount(1)

  // The arrow keys on a row's handle move it one place.
  const handle = list.getByRole('button', { name: 'Reorder Pi' })
  await handle.focus()
  await page.keyboard.press('ArrowUp')
  await expect(rows.nth(0)).toContainText('Pi')
  await expect(
    panel.getByRole('status').filter({ hasText: 'Pi moved to position 1 of 3' })
  ).toBeAttached()
  await expect(list.getByRole('button', { name: 'Reorder Pi' })).toBeFocused()

  // Dragging a row onto another drops it before that one.
  await list
    .getByRole('button', { name: 'Reorder Claude Code' })
    .dragTo(rows.nth(0), { targetPosition: { x: 40, y: 8 } })
  await expect(rows.nth(0)).toContainText('Claude Code')

  // The order is kept on the device.
  const stored = await page.evaluate(() => localStorage.getItem('adea:harness-order:v1'))
  expect(JSON.parse(stored!)[0]).toBe('claude-code')
  await page.reload()
  await page
    .evaluate(
      async (url) => {
        await import(url)
      },
      '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
    )
    .catch(() => undefined)
  expect(errors).toEqual([])
})

test('a harness account is picked from its row and saved for the workspace', async ({ page }) => {
  const errors = await openWorkspaceSettingsHarness(page, 'providers', false, false, true)
  const panel = settingsPanel(page, 'Providers')
  const account = panel.getByRole('combobox', { name: 'Account for Claude Code' })
  await expect(account).toHaveValue('')
  await account.selectOption({ label: 'Work' })
  await expect(
    panel.getByRole('status').filter({ hasText: 'now uses the selected account' })
  ).toBeVisible()
  await expect(account).toHaveValue('00000000-0000-4000-8000-0000000000d1')
  // The page says almost nothing: no sentence repeats under each row.
  await expect(panel.getByText('uses this device’s own sign-in')).toHaveCount(0)
  expect(errors).toEqual([])
})
