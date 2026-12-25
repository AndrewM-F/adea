// The cookie import panel: each browser profile is its own source, its domains are listed with
// counts only, and the plan is asked for exactly the domains the person checked or typed (the
// panel used to send none, and every preview failed "no importable domains remain").
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CookieImportPanel } = await import('../src/browser/cookie-import-panel')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let tick = 0; tick < 4; tick += 1) await pause(5)
}

const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll('button')].find((element) =>
    element.textContent?.trim().startsWith(text)
  ) as HTMLButtonElement | undefined

describe('cookie import panel', () => {
  test('lists each profile, its domains with counts, and plans the chosen domains', async () => {
    const calls: { operation: string; body: Record<string, unknown> }[] = []
    const run = async (operation: string, body: Record<string, unknown>) => {
      calls.push({ operation, body })
      if (operation === 'dev.browser.cookieSources')
        return {
          items: [
            {
              id: 'chrome:Default',
              kind: 'chrome',
              label: 'Chrome · Personal',
              availability: 'available',
            },
            {
              id: 'chrome:Profile 1',
              kind: 'chrome',
              label: 'Chrome · Work',
              availability: 'available',
            },
          ],
        }
      if (operation === 'dev.browser.cookieSourceDomains')
        return {
          items: [
            { domain: 'github.com', cookies: 12, importable: true },
            { domain: 'google.com', cookies: 40, importable: false },
            { domain: 'example.com', cookies: 1, importable: true },
          ],
        }
      if (operation === 'dev.browser.cookieImportPlan') throw new Error('stop here')
      throw new Error(`unexpected ${operation}`)
    }
    const container = document.createElement('div')
    document.body.append(container)
    const dispose = render(
      () => (
        <CookieImportPanel
          laneId="lane-1"
          generation={3}
          run={run as never}
          onClose={() => undefined}
        />
      ),
      container
    )
    try {
      await settle()
      expect(container.textContent).toContain('Chrome · Personal')
      expect(container.textContent).toContain('Chrome · Work')
      const choose = [...container.querySelectorAll('button')].filter(
        (element) => element.textContent?.trim() === 'Choose domains'
      )
      expect(choose).toHaveLength(2)
      choose[1]!.click()
      await settle()
      expect(
        calls.find((call) => call.operation === 'dev.browser.cookieSourceDomains')?.body
      ).toMatchObject({
        sourceProfileId: 'chrome:Profile 1',
      })
      expect(container.textContent).toContain('github.com')
      expect(container.textContent).toContain('12 cookies')
      expect(container.textContent).toContain('not importable')
      // Nothing chosen, nothing to preview.
      expect(button(container, 'Preview import')?.disabled).toBe(true)

      // Search narrows the list.
      const search = container.querySelector(
        'input[aria-label="Search domains"]'
      ) as HTMLInputElement
      search.value = 'git'
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()
      expect(container.textContent).not.toContain('example.com')
      search.value = ''
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()

      // Check github.com, and type a domain the profile does not list.
      const boxes = [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[]
      const github = boxes.find((box) =>
        box.closest('[data-slot], div')?.textContent?.includes('github.com')
      )
      github!.click()
      await settle()
      const typed = container.querySelector('input[aria-label="Add a domain"]') as HTMLInputElement
      typed.value = 'https://App.Linear.app/team'
      typed.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()
      button(container, 'Add')!.click()
      await settle()
      expect(container.textContent).toContain('app.linear.app')
      expect(button(container, 'Preview import')?.textContent).toContain('(2)')
      button(container, 'Preview import')!.click()
      await settle()
      const plan = calls.find((call) => call.operation === 'dev.browser.cookieImportPlan')
      expect(plan?.body).toMatchObject({
        browserLaneId: 'lane-1',
        expectedGeneration: 3,
        sourceProfileId: 'chrome:Profile 1',
      })
      expect([...(plan!.body.domains as string[])].toSorted()).toEqual([
        'app.linear.app',
        'github.com',
      ])
    } finally {
      dispose()
      container.remove()
    }
  })
})
