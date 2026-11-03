import { expect, type Locator, type Page } from '@playwright/test'

/**
 * Flow tests walk a flow at the window sizes the desktop app really opens at
 * and assert what a person needs from every step: the surface is inside the
 * window, and each control they must press is on screen and clickable. A unit
 * test of a component cannot see a dialog that grows past the window; these
 * helpers can, because they measure the real layout.
 */

/** A 13-inch MacBook at its default Electron window, and a larger display. */
export const MAC_WINDOWS = [
  { name: 'compact', width: 1280, height: 720 },
  { name: 'comfortable', width: 1512, height: 900 },
] as const

type Box = { x: number; y: number; width: number; height: number }

const insideViewport = (page: Page, box: Box, margin = 0): boolean => {
  const viewport = page.viewportSize()
  if (!viewport) throw new Error('A flow test needs a fixed viewport.')
  // A pixel of slack covers sub-pixel rounding on the dialog's border.
  return (
    box.x >= margin - 1 &&
    box.y >= margin - 1 &&
    box.x + box.width <= viewport.width - margin + 1 &&
    box.y + box.height <= viewport.height - margin + 1
  )
}

/**
 * The surface (dialog, sheet, popover) lies entirely inside the window, `margin` pixels clear of
 * every edge (a centred dialog should leave room around itself, not touch the bottom).
 */
export async function expectInsideWindow(page: Page, surface: Locator, margin = 0): Promise<void> {
  await expect(surface).toBeVisible()
  await expect
    .poll(
      async () => {
        const box = await surface.boundingBox()
        return box !== null && insideViewport(page, box, margin)
      },
      { message: 'the surface should fit inside the window', timeout: 5_000 }
    )
    .toBe(true)
}

/**
 * The control can be pressed as things stand: it is inside the window and the
 * element under its centre is the control itself (nothing clips or covers it).
 */
export async function expectPressable(page: Page, control: Locator): Promise<void> {
  await expect(control).toBeVisible()
  await expect
    .poll(
      async () => {
        const box = await control.boundingBox()
        if (box === null || !insideViewport(page, box)) return false
        return control.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          return hit !== null && (hit === element || element.contains(hit) || hit.contains(element))
        })
      },
      { message: 'the control should be on screen and unobstructed', timeout: 5_000 }
    )
    .toBe(true)
}

/**
 * The control may sit below the fold of a scrolling body, but scrolling that
 * body brings it fully on screen. This is the "I can scroll to it" check.
 */
export async function expectReachableByScrolling(page: Page, control: Locator): Promise<void> {
  await control.scrollIntoViewIfNeeded()
  await expectPressable(page, control)
}

/**
 * Nothing in the page grows sideways past the window: no horizontal page
 * scroll, which is what a clipped, over-wide surface looks like.
 */
export async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))
  expect(overflow.x, 'the page should not scroll sideways').toBeLessThanOrEqual(1)
}
