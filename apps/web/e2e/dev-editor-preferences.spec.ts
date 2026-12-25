import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

// The Files editor with its two Settings choices, through the real editor over an in-memory file:
// word wrap follows the switch while the file is open, and autosave writes after a pause or when
// focus leaves, never over a file that changed on disk.
test.use({ headless: true })

const PATH = '/__dev-editor'
const PREFERENCES_KEY = 'adea:files-editor:v1'

type Harness = Window & {
  devEditorHarness: {
    report(): { text: string; writes: string[] }
    changeOnDisk(next: string): void
    setWordWrap(wordWrap: boolean): void
  }
}

/**
 * Lets the page's own timers run through `ms`, on its clock instead of the wall's, so a write that
 * must not happen has had every chance to. Needs mountEditor's installed clock.
 */
const pass = (page: Page, ms: number) => page.clock.runFor(ms)

async function mountEditor(page: Page, preferences?: object) {
  await page.clock.install()
  await page.addInitScript(
    ([key, value]) => {
      if (value) localStorage.setItem(key as string, value as string)
    },
    [PREFERENCES_KEY, preferences ? JSON.stringify(preferences) : '']
  )
  await page.route('**' + PATH + '**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Editor</title></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(PATH)
  await page.addScriptTag({
    type: 'module',
    content: `import '/@fs${resolve(process.cwd(), 'apps/web/e2e/helpers/dev-editor-harness-app.tsx')}'`,
  })
  const editor = page.getByRole('region', { name: 'Editor: notes.txt' })
  await expect(editor.locator('.cm-content')).toBeVisible()
  return editor
}

const report = (page: Page) =>
  page.evaluate(() => (window as unknown as Harness).devEditorHarness.report())

async function typeAtEnd(page: Page, editor: ReturnType<Page['getByRole']>, text: string) {
  await editor.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(text)
}

const lineHeight = (editor: ReturnType<Page['getByRole']>) =>
  editor
    .locator('.cm-line')
    .first()
    .evaluate((line) => line.getBoundingClientRect().height)

test('with word wrap saved, a long line wraps onto several rows', async ({ page }) => {
  const editor = await mountEditor(page, { wordWrap: true, autosave: 'off' })
  await expect(editor.locator('.cm-lineWrapping')).toHaveCount(1)
  const wrapped = await lineHeight(editor)
  expect(wrapped).toBeGreaterThan(40)
})

test('the switch in Settings reaches an open editor without a reload', async ({ page }) => {
  const editor = await mountEditor(page)
  await expect(editor.locator('.cm-lineWrapping')).toHaveCount(0)
  await page.evaluate(() => (window as Harness).devEditorHarness.setWordWrap(true))
  await expect(editor.locator('.cm-lineWrapping')).toHaveCount(1)
  await page.evaluate(() => (window as Harness).devEditorHarness.setWordWrap(false))
  await expect(editor.locator('.cm-lineWrapping')).toHaveCount(0)
})

test('autosave off keeps the file as edited until Save', async ({ page }) => {
  const editor = await mountEditor(page)
  await typeAtEnd(page, editor, 'typed')
  await expect(editor.locator('.dev-files__badge')).toBeVisible()
  await pass(page, 1600)
  expect((await report(page)).writes).toHaveLength(0)
  await editor.getByRole('button', { name: 'Save file' }).click()
  await expect.poll(async () => (await report(page)).writes.length).toBe(1)
})

test('autosave after a pause writes the file once typing stops', async ({ page }) => {
  const editor = await mountEditor(page, { wordWrap: false, autosave: 'delay' })
  await typeAtEnd(page, editor, 'one')
  await expect(editor.locator('.dev-files__badge')).toBeVisible()
  await expect(editor.locator('.dev-files__badge')).toHaveCount(0, { timeout: 5000 })
  const { text, writes } = await report(page)
  expect(writes).toHaveLength(1)
  expect(text).toContain('second lineone\n')
})

test('autosave when focus leaves writes on blur only', async ({ page }) => {
  const editor = await mountEditor(page, { wordWrap: false, autosave: 'blur' })
  await typeAtEnd(page, editor, 'blur')
  await pass(page, 1600)
  expect((await report(page)).writes).toHaveLength(0)
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await expect.poll(async () => (await report(page)).writes.length).toBe(1)
  await expect(editor.locator('.dev-files__badge')).toHaveCount(0)
})

test('autosave never overwrites a file that changed on disk: it stops at the conflict', async ({
  page,
}) => {
  const editor = await mountEditor(page, { wordWrap: false, autosave: 'delay' })
  await page.evaluate(() =>
    (window as unknown as Harness).devEditorHarness.changeOnDisk('changed elsewhere\n')
  )
  await typeAtEnd(page, editor, 'mine')
  // The conflict is a toast; its ways out (Reload, Overwrite) sit in the editor's toolbar.
  await expect(
    page
      .getByRole('region', { name: 'Notifications' })
      .getByText('Changed on disk since it was opened.')
  ).toBeVisible({ timeout: 5000 })
  await pass(page, 2500)
  const { text, writes } = await report(page)
  expect(writes).toHaveLength(0)
  expect(text).toBe('changed elsewhere\n')
  // It asks the person instead of trying again.
  await expect(editor.getByRole('button', { name: 'Overwrite' })).toBeVisible()
})

test('keeps typing made while a save is running as an edit', async ({ page }) => {
  const editor = await mountEditor(page, { wordWrap: false, autosave: 'delay' })
  await typeAtEnd(page, editor, 'first')
  await expect.poll(async () => (await report(page)).writes.length).toBe(1)
  await page.keyboard.type(' second')
  await expect(editor.locator('.dev-files__badge')).toBeVisible()
  await expect.poll(async () => (await report(page)).writes.length).toBe(2)
  expect((await report(page)).text).toContain('first second')
})

async function mountPreview(page: Page, file: string, extra = '') {
  await page.route('**' + PATH + '**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Editor</title></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${PATH}?file=${encodeURIComponent(file)}${extra}`)
  await page.addScriptTag({
    type: 'module',
    content: `import '/@fs${resolve(process.cwd(), 'apps/web/e2e/helpers/dev-editor-harness-app.tsx')}'`,
  })
  return page.getByRole('region', { name: `Editor: ${file}` })
}

test('Markdown opens on its preview, and edits in the source show in the preview', async ({
  page,
}) => {
  const editor = await mountPreview(page, 'README.md')
  const preview = editor.getByLabel('Preview: README.md')
  await expect(preview.getByText('Fixture title')).toBeVisible()
  await expect(editor.locator('.cm-content')).toBeHidden()

  await editor.getByRole('button', { name: 'Source' }).click()
  await expect(preview).toBeHidden()
  await typeAtEnd(page, editor, 'Added line')
  await editor.getByRole('button', { name: 'Preview' }).click()
  await expect(editor.getByLabel('Preview: README.md').getByText('Added line')).toBeVisible()
})

test('CSV opens as a table with quoted fields kept whole', async ({ page }) => {
  const editor = await mountPreview(page, 'rows.csv')
  const table = editor.getByRole('table')
  await expect(table.getByRole('columnheader', { name: 'count' })).toBeVisible()
  await expect(table.getByRole('cell', { name: 'Ada, L.' })).toBeVisible()
})

test('one file in two panes is one document: edits show in both, and one save cleans both', async ({
  page,
}) => {
  await mountPreview(page, 'notes.txt', '&split=1')
  const editors = page.getByRole('region', { name: 'Editor: notes.txt' })
  await expect(editors).toHaveCount(2)
  const [left, right] = [editors.nth(0), editors.nth(1)]
  await expect(right.locator('.cm-content')).toBeVisible()
  await left.locator('.cm-line').nth(1).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' typed here')
  await expect(right.locator('.cm-content')).toContainText('second line typed here')
  await expect(left.getByText('edited')).toBeVisible()
  await expect(right.getByText('edited')).toBeVisible()

  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await report(page)).writes.length).toBe(1)
  await expect(left.getByText('edited')).toHaveCount(0)
  await expect(right.getByText('edited')).toHaveCount(0)

  // Undo in the other pane does not reach edits it did not make.
  await right.locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(right.locator('.cm-content')).toContainText('second line typed here')
})

test('the git gutter marks lines added and changed since the index', async ({ page }) => {
  await mountPreview(page, 'notes.txt', '&git=1')
  const editor = page.getByRole('region', { name: 'Editor: notes.txt' })
  await expect(editor.locator('.cm-git-change--added')).toHaveCount(1)
  await expect(editor.locator('.cm-git-change--modified')).toHaveCount(0)
  await editor.locator('.cm-line').first().click()
  await page.keyboard.press('Home')
  await page.keyboard.type('x')
  await expect(editor.locator('.cm-git-change--modified')).toHaveCount(1)
})

test('a new Code font size keeps the line numbers and the selection on their lines', async ({
  page,
}) => {
  const editor = await mountPreview(page, 'README.md')
  await editor.getByRole('button', { name: 'Source' }).click()
  await page.evaluate(() => document.documentElement.setAttribute('data-font-settings', ''))
  // The grammar has arrived: it lays the lines out again too, which would hide a missed font.
  await expect(editor.locator('.cm-line span').first()).toBeVisible()
  await typeAtEnd(page, editor, 'last line')
  await page.keyboard.press('Shift+Home')
  await expect(editor.locator('.cm-selectionBackground')).toHaveCount(1)
  const measure = () =>
    editor.evaluate((root) => {
      const [first, last, number, selection] = [
        root.querySelector('.cm-line'),
        root.querySelector('.cm-line:last-child'),
        root.querySelector('.cm-lineNumbers .cm-gutterElement:last-child'),
        root.querySelector('.cm-selectionBackground'),
      ].map((element) => element!.getBoundingClientRect().top)
      return {
        height: last! - first!,
        number: Math.abs(last! - number!),
        selection: Math.abs(last! - selection!),
      }
    })
  const before = await measure()
  // What Appearance › Code writes for a 20px font, then for the default 12px again.
  for (const scale of [20 / 12, 1]) {
    await page.evaluate(
      (value) => document.documentElement.style.setProperty('--font-code-scale', value),
      String(scale)
    )
    await expect
      .poll(async () => Math.round((await measure()).height))
      .toBe(Math.round(before.height * scale))
    await expect.poll(async () => (await measure()).number).toBeLessThan(1)
    await expect.poll(async () => (await measure()).selection).toBeLessThan(3)
  }
})
