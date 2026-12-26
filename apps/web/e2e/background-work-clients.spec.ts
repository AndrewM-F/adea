import { expect, test, type BrowserContext, type Page } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

// Pausing one agent's background work, seen by two clients at once (adea#442): the agent host keeps
// one hold per agent, every change names the revision it was decided against, and a client that was
// away catches up instead of acting on what it last saw.

let harness: BundledHarnessServer | undefined
let url = ''
test.beforeAll(async () => {
  harness = await startBundledHarnessServer(
    { '/__background-work': 'e2e/helpers/background-work-harness-app.tsx' },
    { app: true }
  )
  url = `${harness.origin}/__background-work`
})
test.afterAll(async () => {
  await harness?.close()
})

/** The one authority both clients ask, as the agent host keeps its holds. */
function authority() {
  const holds = new Map(
    ['octy', 'scout'].map((id) => [
      id,
      { state: 'running', revision: 0, lead: id === 'octy', finishing: 0 },
    ])
  )
  const refused: string[] = []
  return {
    holds,
    refused,
    attach: (context: BrowserContext) =>
      context.route('**/__background/*', async (route) => {
        const id = new URL(route.request().url()).pathname.split('/').at(-1)!
        const hold = holds.get(id)!
        if (route.request().method() === 'GET') return route.fulfill({ json: hold })
        const change = route.request().postDataJSON() as { state: string; revision: number }
        if (change.revision !== hold.revision) {
          refused.push(`${id}:${change.state}`)
          return route.fulfill({
            status: 409,
            json: { code: 'AUTOMATION_BACKGROUND_REVISION_CONFLICT' },
          })
        }
        const next = {
          ...hold,
          state: change.state,
          revision: hold.revision + 1,
          ...(change.state === 'paused' ? { pausedAt: '2026-12-24T12:00:00.000Z' } : {}),
        }
        holds.set(id, next)
        return route.fulfill({ json: next })
      }),
  }
}

const card = (page: Page, agent: string) =>
  page.locator(`[data-agent="${agent}"]`).getByRole('region', { name: 'Background work' })

async function pause(page: Page, agent: string) {
  await card(page, agent).getByRole('button', { name: 'Pause' }).click()
  await page
    .getByRole('dialog', { name: 'Pause background work' })
    .getByRole('button', { name: 'Pause' })
    .click()
}

test('two clients and a reconnect: one agent pauses everywhere, and a stale client cannot reopen it', async ({
  browser,
}) => {
  const host = authority()
  const contexts = await Promise.all([browser.newContext(), browser.newContext()])
  try {
    const pages: Page[] = []
    for (const context of contexts) {
      await host.attach(context)
      const page = await context.newPage()
      await page.clock.install()
      await page.goto(url)
      for (const agent of ['Octy', 'Scout'])
        await expect(card(page, agent)).toHaveAttribute('data-state', 'on')
      pages.push(page)
    }
    const [first, second] = pages as [Page, Page]

    await pause(first, 'Octy')
    await expect(card(first, 'Octy')).toHaveAttribute('data-state', 'paused')
    await expect(card(first, 'Scout')).toHaveAttribute('data-state', 'on')
    // The other client shows it at its next look, and only for that agent.
    await second.clock.runFor(16_000)
    await expect(card(second, 'Octy')).toHaveAttribute('data-state', 'paused')
    await expect(card(second, 'Scout')).toHaveAttribute('data-state', 'on')

    // The second client loses its connection: what it last saw is not shown as current.
    await contexts[1]!.setOffline(true)
    await contexts[1]!.unroute('**/__background/*')
    await contexts[1]!.route('**/__background/*', (route) => route.abort('internetdisconnected'))
    await second.clock.runFor(16_000)
    await expect(card(second, 'Octy')).toHaveAttribute('data-state', 'waiting_on_host')

    // Meanwhile the first resumes and pauses again; back online, the second catches up.
    await card(first, 'Octy').getByRole('button', { name: 'Resume' }).click()
    await expect(card(first, 'Octy')).toHaveAttribute('data-state', 'on')
    await pause(first, 'Octy')
    await expect(card(first, 'Octy')).toHaveAttribute('data-state', 'paused')
    await contexts[1]!.unroute('**/__background/*')
    await host.attach(contexts[1]!)
    await contexts[1]!.setOffline(false)
    await card(second, 'Octy').getByRole('button', { name: 'Check again' }).click()
    await expect(card(second, 'Octy')).toHaveAttribute('data-state', 'paused')

    // The first resumes and pauses once more before the second looks: its Resume names an older
    // revision, so it is refused and the pause stands.
    await card(first, 'Octy').getByRole('button', { name: 'Resume' }).click()
    await expect(card(first, 'Octy')).toHaveAttribute('data-state', 'on')
    await pause(first, 'Octy')
    await expect(card(first, 'Octy')).toHaveAttribute('data-state', 'paused')
    await card(second, 'Octy').getByRole('button', { name: 'Resume' }).click()
    await expect(second.getByText('Changed on another device. Showing the latest.')).toBeVisible()
    await expect(card(second, 'Octy')).toHaveAttribute('data-state', 'paused')
    expect(host.refused).toEqual(['octy:running'])
    expect(host.holds.get('octy')).toMatchObject({ state: 'paused', revision: 5 })
    expect(host.holds.get('scout')).toMatchObject({ state: 'running', revision: 0 })
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
})
