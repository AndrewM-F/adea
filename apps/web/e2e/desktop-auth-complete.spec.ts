import { expect, test } from '@playwright/test'

// The desktop handoff page's early-access state links to the project on
// GitHub. Bare lucide SVGs render display:block at their intrinsic 24px
// (Tailwind preflight), which dropped the mark onto its own line below the
// label; the published inline link keeps them on one line at text size.
test('the early-access handoff link keeps its external-link icon inline at text size', async ({
  page,
}) => {
  await page.goto('/auth/desktop/complete#error=early_access')
  await expect(page.getByRole('button', { name: 'Open Adea' })).toHaveCount(0)
  const link = page.getByRole('link', { name: 'Adea on GitHub' })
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

  // The published inline link lays the label and the mark out on one line.
  expect(layout.display).toBe('inline-flex')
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
  await expect(page.getByRole('heading', { name: 'Adea is in early access' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Return link' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open Adea' })).toBeVisible()
  await expect(page).toHaveURL(/\/auth\/desktop\/complete$/)
})
