import { expect, test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

// Settings › Overrides with a Roam: a project's own tools are changed and put back, and a move says
// what it changes first, in a wide window and at a phone's width with nothing cut off.
for (const [name, viewport] of [
  ['wide', { width: 1200, height: 1000 }],
  ['phone', { width: 390, height: 844 }],
] as const)
  test(`project settings are usable in a ${name} window`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const path = '/__roam-project-settings'
    await page.route('**' + path, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<html><body><div id="harness-root" data-roam></div></body></html>',
      })
    )
    await page.goto(`${path}#settings/workspace-overrides`)
    await page.evaluate(
      async (url) => {
        await import(url)
      },
      '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
    )
    await page.locator('select[aria-label="Settings for"]').selectOption('shop')
    const commands = page.getByRole('switch', { name: 'Coding tools: Run commands' })
    await expect(commands).toBeDisabled()
    await page.getByRole('button', { name: 'Change here: Coding tools', exact: true }).click()
    await expect(commands).toBeEnabled()

    const width = await page.evaluate(() => document.documentElement.scrollWidth)
    expect(width).toBeLessThanOrEqual(viewport.width)
    for (const control of await page.getByRole('switch').all()) {
      const box = await control.locator('..').boundingBox()
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width)
    }

    await page.locator('select[aria-label="Move to"]').selectOption('docs')
    const question = page.getByRole('alertdialog')
    await expect(question).toContainText('Move Shop to Handbook?')
    await expect(question).toContainText('No longer shared with Sam.')
    await question.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(question).toBeHidden()
  })
