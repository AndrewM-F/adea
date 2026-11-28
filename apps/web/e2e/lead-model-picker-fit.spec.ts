import { expect, test, type Locator, type Page } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

// Layout acceptance for the Agent view's lead composer: the model pill leads with its icon and
// folds to it in a narrow composer like Reasoning and Who pays, and the searchable model list is
// the menu's one scroll, with its search box in view however short the window.

let harness: BundledHarnessServer | undefined
let url = ''
test.beforeAll(async () => {
  harness = await startBundledHarnessServer({
    '/__lead-model-picker-fit': 'e2e/helpers/lead-model-picker-fit-harness-app.tsx',
  })
  url = `${harness.origin}/__lead-model-picker-fit`
})
test.afterAll(async () => {
  await harness?.close()
})

const PILLS = ['Model', 'Reasoning', 'Who pays'] as const

/** Each pill in one composer: whether it leads with an icon and whether its value shows. */
function pillLayout(composer: Locator) {
  return composer.locator('button[aria-label]').evaluateAll(
    (buttons, names) => {
      const read = (name: string) => {
        const pill = buttons.find((button) =>
          button.getAttribute('aria-label')?.startsWith(`${name}: `)
        )
        if (!pill) return { name, present: false, icon: false, label: false }
        const first = pill.firstElementChild
        const label = pill.querySelector<HTMLElement>(':scope > [data-control-label]')
        return {
          name,
          present: true,
          icon:
            first !== null &&
            first !== label &&
            (first.tagName.toLowerCase() === 'svg' || first.getAttribute('aria-hidden') === 'true'),
          label: label !== null && getComputedStyle(label).display !== 'none',
        }
      }
      return names.map(read)
    },
    PILLS as unknown as string[]
  )
}

async function openModelList(page: Page) {
  await page.getByRole('button', { name: /^Model: / }).click()
  const panel = page.locator('[data-slot="popover-content"]')
  await expect(panel.getByPlaceholder('Search models')).toBeFocused()
  return panel
}

for (const pick of [false, true]) {
  test(`the model pill leads with its icon and folds to it with the others (${pick ? 'a picked model' : 'the workspace default'})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 820, height: 640 })
    await page.goto(`${url}?widths=wide,narrow${pick ? '&pick' : ''}`)
    const wide = page.locator('[data-composer-width="wide"]')
    const narrow = page.locator('[data-composer-width="narrow"]')
    await expect(wide.getByRole('button', { name: /^Model: / })).toBeVisible()
    await expect(narrow.getByRole('button', { name: /^Model: / })).toBeVisible()
    expect(await pillLayout(wide)).toEqual(
      PILLS.map((name) => ({ name, present: true, icon: true, label: true }))
    )
    // Under the composer's 28rem breakpoint every pill shows only its icon, the model's included.
    expect(await pillLayout(narrow)).toEqual(
      PILLS.map((name) => ({ name, present: true, icon: true, label: false }))
    )
  })
}

for (const pick of [false, true]) {
  test(`the send button stays whole at every composer width, the pills giving way first (${pick ? 'a picked model' : 'the workspace default'})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 960, height: 640 })
    await page.goto(`${url}?widths=wide${pick ? '&pick' : ''}`)
    const composer = page.locator('[data-composer-width="wide"]')
    await expect(composer.getByRole('button', { name: /^Model: / })).toBeVisible()
    await expect(composer.getByRole('button', { name: /^Who pays: / })).toBeVisible()
    const clipped: string[] = []
    for (let width = 360; width <= 900; width += 10) {
      const fit = await composer.evaluate((element, next) => {
        element.style.width = `${next}px`
        const group = element.querySelector<HTMLElement>('[data-slot="input-group"]')!
        const send = group.querySelector<HTMLElement>('button[aria-label="Send message"]')!
        const box = group.getBoundingClientRect()
        const border = parseFloat(getComputedStyle(group).borderRightWidth)
        const button = send.getBoundingClientRect()
        // The pills end before the trailing tools (dictation, send) begin: none runs under them.
        const trailing = send.closest('[data-slot="prompt-input-tools"]')!.getBoundingClientRect()
        const pillsEnd = Math.max(
          ...Array.from(
            group.querySelectorAll<HTMLElement>('button[aria-label*=": "]'),
            (pill) => pill.getBoundingClientRect().right
          )
        )
        // Inside the composer's border, at its full size: nothing of it is cut off.
        return {
          inside:
            button.left >= box.left + border - 0.5 && button.right <= box.right - border + 0.5,
          whole: send.offsetWidth >= send.scrollWidth && button.width >= 24,
          clear: pillsEnd <= trailing.left + 0.5,
        }
      }, width)
      if (!fit.inside || !fit.whole || !fit.clear) clipped.push(`${width}px ${JSON.stringify(fit)}`)
    }
    expect(clipped).toEqual([])
  })
}

for (const height of [900, 340]) {
  test(`the model list is the menu's one scroll and its search box stays in view (${height}px window)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 820, height })
    await page.goto(`${url}?widths=wide`)
    const trigger = page.getByRole('button', { name: /^Model: / })
    await expect(trigger).toBeVisible()
    const panel = await openModelList(page)
    const list = panel.locator('[data-slot="command-list"]')
    const measure = () =>
      panel.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const search = element.querySelector('input')!.getBoundingClientRect()
        const rows = element.querySelector<HTMLElement>('[data-slot="command-list"]')!
        return {
          top: box.top,
          bottom: box.bottom,
          panelScrolls: element.scrollHeight > element.clientHeight,
          listScrolls: rows.scrollHeight > rows.clientHeight,
          searchTop: search.top,
          searchBottom: search.bottom,
          pageScrolls: document.scrollingElement!.scrollHeight > innerHeight,
        }
      })
    // The menu opens above the composer; wait until it has settled there.
    const anchor = (await trigger.boundingBox())!
    await expect.poll(async () => (await measure()).bottom).toBeLessThanOrEqual(anchor.y)
    const before = await measure()
    expect(before.top).toBeGreaterThanOrEqual(0)
    expect(before.searchTop).toBeGreaterThanOrEqual(0)
    expect(before.searchBottom).toBeLessThanOrEqual(height)
    expect(before.panelScrolls).toBe(false)
    expect(before.listScrolls).toBe(true)
    expect(before.pageScrolls).toBe(false)

    await list.hover()
    await page.mouse.wheel(0, 600)
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    const after = await measure()
    expect(after.searchTop).toBe(before.searchTop)
    expect(after.pageScrolls).toBe(false)
    expect(await panel.evaluate((element) => element.scrollTop)).toBe(0)
  })
}
