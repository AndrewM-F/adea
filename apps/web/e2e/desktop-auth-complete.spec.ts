import { expect, test, type Page } from './support/fixtures'

// The desktop handoff page's early-access state links to the project on
// GitHub. Bare lucide SVGs render display:block at their intrinsic 24px
// (Tailwind preflight), which dropped the mark onto its own line below the
// label; the published inline link keeps them on one line at text size.
test('the early-access handoff link keeps its external-link icon inline at text size', async ({
  page,
}) => {
  await page.goto('/auth/desktop/complete#error=early_access')
  await expect(page.getByRole('button', { name: 'Open ADEA' })).toHaveCount(0)
  const link = page.getByRole('link', { name: 'ADEA on GitLab' })
  await expect(link).toBeVisible()

  const layout = await link.evaluate((element) => {
    const icon = element.querySelector('svg')
    if (!icon) throw new Error('external-link icon missing')
    const labelRange = document.createRange()
    labelRange.selectNodeContents(element.childNodes[0])
    const labelBox = labelRange.getBoundingClientRect()
    const iconBox = icon.getBoundingClientRect()
    return {
      display: getComputedStyle(element).display,
      iconHeight: iconBox.height,
      labelRight: labelBox.right,
      iconLeft: iconBox.left,
      labelCenterY: (labelBox.top + labelBox.bottom) / 2,
      iconCenterY: (iconBox.top + iconBox.bottom) / 2,
    }
  })

  // The link lays the label and the mark out on one line. It is an item of the page's row of
  // actions, where the browser reports `inline-flex` as `flex`.
  expect(layout.display).toBe('flex')
  expect(layout.iconHeight).toBe(16)
  expect(layout.iconLeft).toBeGreaterThanOrEqual(layout.labelRight - 1)
  expect(Math.abs(layout.iconCenterY - layout.labelCenterY)).toBeLessThanOrEqual(2)
})

// `adea login` on a machine without a desktop finishes by pasting the return link
// (docs/specs/adea-cli.md); the page shows exactly the validated callback.
test('a valid handoff shows the return link for command line sign-in', async ({ page }) => {
  const callback = `adea://auth/callback?code=${'c'.repeat(16)}&nonce=${'n'.repeat(22)}&state=${'s'.repeat(22)}`
  await page.goto(`/auth/desktop/complete#callback=${encodeURIComponent(callback)}`)
  const field = page.getByRole('textbox', { name: 'Return link' })
  await expect(field).toHaveValue(callback)
  await expect(page.getByRole('button', { name: 'Copy return link' })).toBeVisible()
})

/** Every `adea://` launch the page attempts, in order. */
function schemeLaunches(page: Page): string[] {
  const launches: string[] = []
  page.on('request', (request) => {
    if (request.url().startsWith('adea:')) launches.push(request.url())
  })
  return launches
}

// A browser launches a custom scheme only from a user gesture: Chromium refuses one without it
// and WebKit's attempt cancels the page's own module loads. So the page never launches `adea://`
// by itself; "Open ADEA" does, on the press.
test('a valid handoff opens ADEA only when Open ADEA is pressed', async ({ page }) => {
  const callback = `adea://auth/callback?code=${'c'.repeat(16)}&nonce=${'n'.repeat(22)}&state=${'s'.repeat(22)}`
  const launches = schemeLaunches(page)
  await page.goto(`/auth/desktop/complete#callback=${encodeURIComponent(callback)}`, {
    waitUntil: 'load',
  })
  await expect(page.getByRole('textbox', { name: 'Return link' })).toHaveValue(callback)
  const status = page.getByRole('status')
  await expect(status).toHaveText('Click Open ADEA to finish signing in.')
  await page.waitForLoadState('networkidle')
  expect(launches).toEqual([])

  await page.getByRole('button', { name: 'Open ADEA' }).click()
  await expect.poll(() => launches).toEqual([callback])
  await expect(status).toHaveText('Opening ADEA. You can close this tab.')
  // The page stays, with the return link still there to copy.
  await expect(page).toHaveURL(/\/auth\/desktop\/complete$/)
  await expect(page.getByRole('textbox', { name: 'Return link' })).toHaveValue(callback)
})

test('an invalid handoff shows no return link', async ({ page }) => {
  await page.goto(`/auth/desktop/complete#callback=${encodeURIComponent('https://evil.example/')}`)
  await expect(page.getByText('Return link expired')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Return link' })).toHaveCount(0)
})

test('a bound denial shows early access without a success or CLI credential handoff', async ({
  page,
}) => {
  const callback = `adea://auth/callback?error=early_access&nonce=${'n'.repeat(22)}&state=${'s'.repeat(22)}`
  await page.goto(`/auth/desktop/complete#callback=${encodeURIComponent(callback)}`)
  await expect(page.getByRole('heading', { name: 'ADEA is in early access' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Return link' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open ADEA' })).toBeVisible()
  await expect(page).toHaveURL(/\/auth\/desktop\/complete$/)
})

test('a bound denial returns the app to sign-in only when Open ADEA is pressed', async ({
  page,
}) => {
  const callback = `adea://auth/callback?error=early_access&nonce=${'n'.repeat(22)}&state=${'s'.repeat(22)}`
  const launches = schemeLaunches(page)
  await page.goto(`/auth/desktop/complete#callback=${encodeURIComponent(callback)}`, {
    waitUntil: 'load',
  })
  await expect(page.getByRole('heading', { name: 'ADEA is in early access' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  expect(launches).toEqual([])

  await page.getByRole('button', { name: 'Open ADEA' }).click()
  await expect.poll(() => launches).toEqual([callback])
  await expect(page.getByRole('heading', { name: 'ADEA is in early access' })).toBeVisible()
})
