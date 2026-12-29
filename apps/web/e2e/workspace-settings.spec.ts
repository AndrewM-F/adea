import type { Page } from '@playwright/test'

import { expect, test } from './helpers/app-harness-test'
import { resolve } from 'node:path'
import { settingsLabel } from './support/pages/settings'
import { settingsSections } from '../../../packages/workspace-ui/src/settings-section-ids'
import {
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
} from '../../../packages/workspace-ui/src/workspace-settings-section'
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
  desktopPreferences = false,
  desktopWriteFailure = false,
  missingDesktopBridge = false,
  themeProvider = false,
  signedIn = false
): Promise<void> {
  const path = '/__workspace-settings'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/input-notifications`)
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
  if (signedIn)
    await page
      .locator('#harness-root')
      .evaluate((element) => element.setAttribute('data-account-profile', ''))
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
}

test('every settings section survives missing desktop services and repeated navigation', async ({
  page,
}) => {
  await openSettingsHarness(page, true, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  for (const section of [...settingsSections, ...settingsSections.toReversed()]) {
    const tab = dialog.getByRole('tab', {
      name: settingsLabel(section),
      exact: true,
    })
    await tab.click()
    // Every section keeps the dialog inside the window.
    await expectInsideWindow(page, dialog)
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expectTabControlsPanel(page, tab, settingsLabel(section))
    await expect(dialog).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Open settings fixture', exact: true }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
})

test('a signed-in profile photo and name are saved to the account, not this device', async ({
  page,
}) => {
  await openSettingsHarness(page, false, false, false, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Account & app', exact: true }).click()
  const panel = settingsPanel(page, 'Account & app')
  // The first row names the account by its email; the name below is the person's to choose.
  await expect(panel.getByText('octy@example.com', { exact: true })).toBeVisible()
  const photoRow = panel.locator('[data-slot="profile-photo-setting"]')
  // A 2x1 PNG: the upload is center-cropped to a square.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=',
    'base64'
  )
  await photoRow
    .getByLabel('Profile photo file', { exact: true })
    .setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png })
  // The preview is decorative (the avatar is aria-hidden), so it is found by the ui package's slot.
  const preview = photoRow.locator('[data-slot="avatar-image"]')
  await expect(preview).toHaveAttribute('src', /^data:image\/(?:webp|jpeg);base64,/)
  await expect(photoRow.getByRole('button', { name: 'Change', exact: true })).toBeVisible()
  const name = panel.getByRole('textbox', { name: 'Name', exact: true })
  await expect(name).toHaveValue('Sam Carter')
  await name.fill('octy')
  await name.press('Enter')
  const root = page.locator('#harness-root')
  await expect(root).toHaveAttribute('data-account-profile', /"name":"octy"/)
  await expect(root).toHaveAttribute('data-account-profile', /"photo":"data:image\//)
  expect(await page.evaluate(() => localStorage.getItem('adea:local-profile:v1'))).toBeNull()
  await photoRow.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(preview).toHaveCount(0)
  await expect(photoRow.getByRole('button', { name: 'Upload', exact: true })).toBeVisible()
  await expect(root).toHaveAttribute('data-account-profile', /"photo":null/)
})

test('signed out, Account & app shows no profile photo or name', async ({ page }) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Account & app', exact: true }).click()
  const panel = settingsPanel(page, 'Account & app')
  await expect(panel.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(panel.locator('[data-slot="profile-photo-setting"]')).toHaveCount(0)
  await expect(panel.getByRole('textbox', { name: 'Name', exact: true })).toHaveCount(0)
})

test('the app icon choice sits in Account & app and saves from there', async ({ page }) => {
  await openSettingsHarness(page, true)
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
})

test('Name conversations from is kept on this device and cleared when back at the default', async ({
  page,
}) => {
  await openSettingsHarness(page)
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
})

test('Show message times is off by default and kept on this device once chosen', async ({
  page,
}) => {
  await openSettingsHarness(page)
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
})

test('Remember harness and model is on by default and can be turned off', async ({ page }) => {
  await openSettingsHarness(page)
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
})

test('Files editor choices are kept on this device and cleared when back at the defaults', async ({
  page,
}) => {
  await openSettingsHarness(page)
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
})

test('Show hidden and ignored files is on by default and kept on this device only once turned off', async ({
  page,
}) => {
  await openSettingsHarness(page)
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
})

test('Send after dictating lives in the Voice section and is kept in the voice settings', async ({
  page,
}) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(
    settingsPanel(page, 'Input & notifications').getByText('Send after dictating')
  ).toHaveCount(0)
  await dialog.getByRole('tab', { name: 'Voice', exact: true }).click()
  const sendAfter = settingsPanel(page, 'Voice').locator('[data-voice-switch="auto-send"]')
  await expect(sendAfter).not.toBeChecked()
  await sendAfter.press('Space')
  await expect(sendAfter).toBeChecked()
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem('adea:voice-settings:v2') ?? '{}').dictation?.autoSend
      )
    )
    .toBe(true)
})

test('Device sync on the web is a read-only note that sync runs in the desktop app', async ({
  page,
}) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const tab = dialog.getByRole('tab', { name: 'Sync', exact: true })
  await tab.click()
  await expectTabControlsPanel(page, tab, 'Sync')
  const panel = settingsPanel(page, 'Sync')
  await expect(panel).toContainText('Runs in ADEA Desktop')
  await expect(panel).toContainText('Encrypted on your machines')
  await expect(panel.getByRole('switch')).toHaveCount(0)
  // Only the help icons are buttons here.
  await expect(
    panel.getByRole('button').and(panel.locator(':not([aria-label^="About "])'))
  ).toHaveCount(0)
})

test('Device sync without a reachable desktop shell says its status is unavailable', async ({
  page,
}) => {
  await openSettingsHarness(page, false, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('tab', { name: 'Sync', exact: true }).click()
  await expect(settingsPanel(page, 'Sync')).toContainText("Sync status isn't available right now.")
})

test('the Input & notifications section renders without the app sound providers', async ({
  page,
}) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Input & notifications' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const panel = settingsPanel(page, 'Input & notifications')
  await expect(panel).toBeVisible()
  await expect(panel.getByText('Dictation language')).toHaveCount(0)
  await expect(panel.getByText('Workspace soundtrack')).toBeVisible()
  await expect(panel.getByText('Approval needed')).toBeVisible()
  // The soundtrack row composes the shared music toggle, which must render
  // (and stay operable) even though this tree has no SoundProvider.
  const musicToggle = panel.getByRole('button', { name: /music/ })
  await expect(musicToggle).toBeVisible()
  const pressedBefore = await musicToggle.getAttribute('aria-pressed')
  await musicToggle.click()
  await expect(musicToggle).not.toHaveAttribute('aria-pressed', pressedBefore ?? '')
})

test('leaving and re-entering the section keeps the dialog operable', async ({ page }) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await page.getByRole('tab', { name: 'Privacy & data' }).click()
  await expect(settingsPanel(page, 'Privacy & data')).toBeVisible()
  await page.getByRole('tab', { name: 'Input & notifications' }).click()
  await expect(dialog).toBeVisible()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
  await expect(page.getByText('Workspace soundtrack')).toBeVisible()
})

test('desktop settings persist changes after loading a missing preferences file', async ({
  page,
}) => {
  await openSettingsHarness(page, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const inputPanel = settingsPanel(page, 'Input & notifications')
  const mentions = inputPanel.getByRole('switch', { name: 'Approval needed' })
  await expect(mentions).toBeChecked()
  await mentions.press('Space')
  await expect(mentions).not.toBeChecked()
  await expect(dialog.getByText('Settings saved', { exact: true })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Open settings fixture', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(mentions).not.toBeChecked()
})

test('an uncertain native settings write can be checked before another save', async ({ page }) => {
  await openSettingsHarness(page, true, true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const mentions = dialog.getByRole('switch', { name: 'Approval needed' })
  await mentions.press('Space')
  const outcomeCheck = dialog.locator('[data-slot="settings-save-outcome-check"]')
  await expect(outcomeCheck).toContainText('The save may or may not have reached this computer.')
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
  await expect(settingsPanel(page, 'Privacy & data')).toContainText('Local/private content')
})

test('missing desktop bridge degrades private health and offers no System Settings actions without crashing', async ({
  page,
}) => {
  await openSettingsHarness(page, false, false, true)
  expect(await page.evaluate(() => Reflect.get(window, '__adeaDesktop'))).toBeUndefined()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Privacy & data', exact: true }).click()
  await expect(settingsPanel(page, 'Privacy & data')).toContainText(
    'Unavailable in this app or on this computer.'
  )
  await dialog.getByRole('tab', { name: 'Permissions & capabilities', exact: true }).click()
  const pane = dialog.getByRole('region', { name: 'macOS permissions' })
  // No bridge and no Mac: nothing to open, so the page offers no System Settings button.
  await expect(pane.getByRole('button', { name: 'Open System Settings' })).toHaveCount(0)
  await expect(pane.getByText('Cannot check').first()).toBeVisible()
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  await expect(settingsPanel(page, 'Input & notifications')).toBeVisible()
})

test('Settings holds a Workspaces group between Account and Workflows', async ({ page }) => {
  // With the theme provider the framework's Appearance section is listed too, as Global in the
  // Appearance group below Agents & input.
  await openSettingsHarness(page, false, false, false, true)
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const tablist = dialog.getByRole('tablist', { name: 'Settings sections' })
  const adeaLabels = settingsSections.map((section) => settingsLabel(section))
  const terminalIndex = settingsSections.indexOf('terminal')
  await expect(tablist.getByRole('tab')).toHaveText([
    ...adeaLabels.slice(0, terminalIndex),
    'Global',
    ...adeaLabels.slice(terminalIndex),
  ])
  const labels = await tablist.getByRole('tab').allTextContents()
  expect(labels.indexOf('Your workspaces')).toBeGreaterThan(labels.indexOf('Account & app'))
  expect(labels.indexOf('Your workspaces')).toBeLessThan(labels.indexOf('Agents'))
  expect(labels.indexOf('Top bar')).toBeGreaterThan(labels.indexOf('Keyboard shortcuts'))
  expect(labels.indexOf('Global')).toBeGreaterThan(labels.indexOf('Top bar'))
  expect(labels.indexOf('Global')).toBeLessThan(labels.indexOf('Terminal'))
  for (const group of ['Account', 'Workspaces', 'Agents & input', 'Appearance', 'Data & access'])
    await expect(tablist.getByText(group, { exact: true }).first()).toBeVisible()
})

async function openWorkspaceSettingsHarness(
  page: Page,
  section: string,
  readOnly = false,
  deviceLocal = false,
  connections = false
): Promise<void> {
  const path = '/__workspace-settings'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/${section.includes('-') ? section : `workspace-${section}`}`)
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
}

test('every workspace settings section renders standalone and keeps its deep link', async ({
  page,
}) => {
  await openWorkspaceSettingsHarness(page, 'general')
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
  }
  await tablist.getByRole('tab', { name: 'General', exact: true }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(tablist.getByRole('tab', { name: 'Machines', exact: true })).toBeFocused()
  await page.keyboard.press('End')
  // Archived sessions is the last section since the Dev sidebar rework moved it into Settings.
  await expect(tablist.getByRole('tab', { name: 'Archived sessions', exact: true })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tablist.getByRole('tab', { name: 'Account & app', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(new URL(page.url()).hash).toBe('')
})

test('General saves workspace identity changes as they are made', async ({ page }) => {
  await openWorkspaceSettingsHarness(page, 'general')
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
})

test('Home on this device is customized and kept on the device, with no hosted call', async ({
  page,
}) => {
  await openWorkspaceSettingsHarness(page, 'general', false, true)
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
})

test('a host without workspace updates renders General read-only', async ({ page }) => {
  await openWorkspaceSettingsHarness(page, 'general', true)
  const panel = settingsPanel(page, 'General')
  await expect(panel.getByRole('textbox', { name: 'Workspace name' })).toBeDisabled()
  await expect(panel.getByText('Changes save as you make them.')).toHaveCount(0)
  await expect(panel.getByRole('group', { name: 'Virtual world' })).toBeVisible()
})

async function openControlPlaneHarness(
  page: Page,
  mode: 'scoped' | 'unavailable',
  section: 'providers' | 'octy',
  options: { connections?: boolean } = {}
): Promise<void> {
  const path = '/__workspace-settings'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${path}#settings/machine-${section}`)
  await page.locator('#harness-root').evaluate(
    (element, [value, connections]) => {
      element.setAttribute('data-control-plane', value!)
      // The desktop's workspace connections service, which lists harness sign-ins.
      if (connections) element.setAttribute('data-connections', '')
    },
    [mode, options.connections ? 'yes' : ''] as const
  )
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  )
}

test('Usage limits signs in to a signed-out tool and then shows its plan', async ({ page }) => {
  await openControlPlaneHarness(page, 'scoped', 'providers', { connections: true })
  const panel = settingsPanel(page, 'Providers')
  await expect(panel.getByText('Subscriptions', { exact: true })).toHaveCount(0)
  const claude = panel.locator('[data-usage-row="claude"]')
  await expect(claude.getByText('Sign in to Claude Code', { exact: true })).toBeVisible()
  await claude.getByRole('button', { name: 'Sign in: Claude' }).click()
  await expect(claude.getByText('Max · 5-hour 80% left', { exact: true })).toBeVisible()
  await expect(claude.getByRole('switch', { name: 'Show Claude on Home' })).toBeChecked()
})

test('outside the desktop app providers say they stay on the workspace machine', async ({
  page,
}) => {
  await openControlPlaneHarness(page, 'unavailable', 'providers')
  const providers = settingsPanel(page, 'Providers')
  await expect(providers.getByText('Manage providers in ADEA Desktop.')).toBeVisible()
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

test('settings notes are plain copy and the palette resolves in the portaled panel', async ({
  page,
}) => {
  await openSettingsHarness(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // The Input & notifications section's note is always shown, so it is plain copy, never an
  // Alert bar, and it adds nothing to the page's `alert` count.
  const panelLocator = settingsPanel(page, 'Input & notifications')
  await expect(panelLocator.getByText('Applies to ADEA Desktop.', { exact: true })).toBeVisible()
  await expect(panelLocator.locator('[data-slot="alert"]')).toHaveCount(0)
  await expect(panelLocator.getByRole('alert')).toHaveCount(0)
  const probe = await page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"] [role="tabpanel"]')
    const root = getComputedStyle(document.documentElement)
    return {
      primaryToken: root.getPropertyValue('--primary').trim(),
      accentAlias: panel ? getComputedStyle(panel).getPropertyValue('--cw-accent-strong') : null,
    }
  })
  // The settings dialogs portal beside the workspace frame, so the palette
  // must resolve where the portaled content can see it: the shared --cw-*
  // aliases resolve at :root (#1115). An alias that resolves empty inside the
  // portaled panel leaves its accent marks foreground-toned.
  expect(probe.accentAlias?.trim()).toBeTruthy()
  expect(parseColor(probe.accentAlias!)).toEqual(parseColor(probe.primaryToken))
})

test('opening another workspace settings section resets its panel scroll position', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 540 })
  // Octy (agent models, who pays, Pi host) is the tall machine section since Providers lost its models.
  await openControlPlaneHarness(page, 'scoped', 'octy')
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
  // This width shows each group of sections as a dropdown.
  await dialog.getByRole('button', { name: 'Workspaces', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'General', exact: true }).click()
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
})

test('harness accounts list the installed harnesses, reorder them and make one the default', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.removeItem('adea:harness-order:v1'))
  await openWorkspaceSettingsHarness(page, 'machine-agents', false, false, true)
  const panel = settingsPanel(page, 'Harnesses')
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
  const dropTarget = rows.nth(0)
  await list.getByRole('button', { name: 'Reorder Claude Code' }).hover()
  await page.mouse.down()
  try {
    // The first move begins the native drag. The second delivers dragover to the row.
    await dropTarget.hover({ position: { x: 40, y: 8 } })
    await dropTarget.hover({ position: { x: 41, y: 8 } })
    await expect(dropTarget).toHaveAttribute('data-drop-target', 'true')
  } finally {
    await page.mouse.up()
  }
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
})

test('a harness row names no account: keys are picked under Providers', async ({ page }) => {
  await openWorkspaceSettingsHarness(page, 'machine-agents', false, false, true)
  const panel = settingsPanel(page, 'Harnesses')
  await expect(panel.locator('[data-harness-id="claude-code"]')).toBeVisible()
  await expect(panel.getByRole('combobox', { name: /^Account for / })).toHaveCount(0)
  await expect(panel.getByText('Use computer default')).toHaveCount(0)
})
