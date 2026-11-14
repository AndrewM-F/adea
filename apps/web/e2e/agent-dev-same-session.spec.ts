import { expect, type Page } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

// #1173: one RuntimeSession across Agent view and Dev view. The real Agent view Threads sidebar
// opens a lead turn's session in Dev; the real Dev session chat shows that same session, Dev's
// terminal toggle keeps it, and coming back to Agent view and reading the threads again starts
// nothing. The Agent view port and the Dev runtime are in-page fakes that refuse any call that
// would start or change work. The live run still shows this on the real build (runbook step 6).

async function mount(page: Page) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const path = '/__agent-dev-same-session'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head><style>html,body,#harness-root{margin:0;height:100%;}</style></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/agent-dev-same-session-harness-app.tsx'
  )
  await page.evaluate(async (moduleUrl) => {
    await import(/* @vite-ignore */ moduleUrl)
  }, '/@fs' + entry)
  await expect(page.getByRole('complementary', { name: 'Threads' })).toBeVisible({
    timeout: 30_000,
  })
  return errors
}

const report = (page: Page) => page.evaluate(() => window.agentDevSameSession.report())
const ids = (page: Page) => page.evaluate(() => window.agentDevSameSession.ids)

test('a lead thread opened from Agent view is the same RuntimeSession in Dev chat and terminal, and reading it starts nothing', async ({
  page,
}) => {
  const errors = await mount(page)
  const { lead, earlier, child } = await ids(page)

  const threads = page.getByRole('complementary', { name: 'Threads' })
  const leadThread = threads.getByRole('region', { name: 'Lead thread' })
  await expect(leadThread).toContainText('completed')

  // Agent view hands the lead turn's session to Dev.
  await leadThread.getByRole('button', { name: 'Open in Dev' }).click()
  const dev = page.getByRole('region', { name: 'Dev view' })
  await expect(dev).toHaveAttribute('data-runtime-session-id', lead)
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toBeVisible()
  await expect(page.locator('[data-session-surface="chat"]')).toBeVisible()

  // A draft on the session survives Dev's flip to the terminal and back: one session, two surfaces.
  await page.evaluate(
    (id) => window.agentDevSameSession.saveDraft(id, 'draft on the lead session'),
    lead
  )
  await page.getByRole('button', { name: 'Terminal', exact: true }).click()
  await expect(page.getByTestId('terminal-surface')).toHaveAttribute(
    'data-runtime-session-id',
    lead
  )
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toBeVisible()
  let snapshot = await report(page)
  expect(
    snapshot.conversations.filter((conversation) => conversation.runtimeSessionId === lead)
  ).toEqual([{ runtimeSessionId: lead, draft: 'draft on the lead session' }])

  // Back in Agent view, the earlier turn opens its own session, not the lead's.
  await page.getByRole('button', { name: 'Back to Agent view' }).click()
  const earlierThreads = threads.getByRole('region', { name: 'Earlier threads' })
  await earlierThreads.getByRole('button', { name: 'Open in Dev' }).click()
  await expect(dev).toHaveAttribute('data-runtime-session-id', earlier)
  await expect(page.getByRole('heading', { name: 'Earlier turn session' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toHaveCount(0)

  // A child job of the lead opens its own session, not the lead's.
  await page.getByRole('button', { name: 'Back to Agent view' }).click()
  const agents = threads.getByRole('tablist', { name: 'Agents in this turn' })
  await agents.getByRole('tab', { name: 'reviewer' }).click()
  await threads
    .getByRole('region', { name: 'Thread: reviewer' })
    .getByRole('button', { name: 'Open job in Dev: reviewer' })
    .click()
  await expect(dev).toHaveAttribute('data-runtime-session-id', child)
  await expect(page.getByRole('heading', { name: 'Child job session' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toHaveCount(0)

  // And back to the lead: the same session again, with its draft.
  await page.getByRole('button', { name: 'Back to Agent view' }).click()
  await agents.getByRole('tab', { name: 'Octy' }).click()
  await threads
    .getByRole('region', { name: 'Lead thread' })
    .getByRole('button', { name: 'Open in Dev' })
    .click()
  await expect(dev).toHaveAttribute('data-runtime-session-id', lead)
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toBeVisible()

  // Reading status and opening sessions started nothing: Agent view only read the conversation's
  // turns, the lead's events, its child jobs and the child's own run, Dev only listed and
  // attached, and no hosted authority was asked for anything.
  snapshot = await report(page)
  expect(snapshot.refused).toEqual([])
  expect(new Set(snapshot.agentCalls)).toEqual(
    new Set(['getChannelLeadTurns', 'leadTurnEvents', 'getLeadTurnChildren', 'leadSessionEvents'])
  )
  expect(snapshot.devCalls.length).toBeGreaterThan(0)
  expect(snapshot.devCalls).toContain('dev.session.list')
  expect(
    snapshot.devCalls.filter((operation) => /create|start|send|prompt|cancel/.test(operation))
  ).toEqual([])
  expect(
    snapshot.conversations.filter((conversation) => conversation.runtimeSessionId === lead)
  ).toEqual([{ runtimeSessionId: lead, draft: 'draft on the lead session' }])
  expect(errors).toEqual([])
})
