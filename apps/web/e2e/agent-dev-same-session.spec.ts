import type { Page } from '@playwright/test'

import { expect, test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

// #1173: one RuntimeSession across Agent view and Dev view. The real Agent view Tasks sidebar
// opens a lead turn's session in Dev; the real Dev session chat shows that same session, Dev's
// terminal toggle keeps it, and coming back to Agent view and reading the threads again starts
// nothing. The Agent view port and the Dev runtime are in-page fakes that refuse any call that
// would start or change work. The live run still shows this on the real build (runbook step 6).

async function mount(page: Page) {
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
  await expect(page.getByRole('complementary', { name: 'Tasks' })).toBeVisible({
    timeout: 30_000,
  })
}

const report = (page: Page) => page.evaluate(() => window.agentDevSameSession.report())
const ids = (page: Page) => page.evaluate(() => window.agentDevSameSession.ids)

test('a task opened from Agent view is the same RuntimeSession in Dev chat and terminal, and reading it starts nothing', async ({
  page,
}) => {
  await mount(page)
  const { lead, child } = await ids(page)

  const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
  /** Opens the task (the panel is drawn again after Dev) and waits for its steps. */
  const openTask = async () => {
    const detail = tasksPanel.locator('[data-task-detail="task-octy"]')
    if ((await detail.count()) === 0)
      await tasksPanel.locator('[data-task-row="task-octy"]').click()
    await expect(detail).toBeVisible()
    return detail
  }
  const openLeadInDev = async () => {
    const detail = await openTask()
    await detail.getByRole('button', { name: 'Task options' }).click()
    await page.getByRole('menuitem', { name: 'Open in Dev' }).click()
  }

  // Agent view hands the task's lead turn session to Dev.
  await openLeadInDev()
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

  // A child job of the lead is a subtask that opens its own session, not the lead's.
  await page.getByRole('button', { name: 'Back to Agent view' }).click()
  const detail = await openTask()
  await detail.getByRole('region', { name: 'Subtasks' }).getByRole('button').first().click()
  await detail
    .getByRole('region', { name: 'Subtask: reviewer' })
    .getByRole('button', { name: 'Open job in Dev: reviewer' })
    .click()
  await expect(dev).toHaveAttribute('data-runtime-session-id', child)
  await expect(page.getByRole('heading', { name: 'Child job session' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toHaveCount(0)

  // And back to the lead: the same session again, with its draft.
  await page.getByRole('button', { name: 'Back to Agent view' }).click()
  await openLeadInDev()
  await expect(dev).toHaveAttribute('data-runtime-session-id', lead)
  await expect(page.getByRole('heading', { name: 'Lead turn session' })).toBeVisible()

  // Reading status and opening sessions started nothing: Agent view only read which turns wait,
  // the conversation's turns, the lead's events, its child jobs and the child's own run, Dev only listed and
  // attached, and no hosted authority was asked for anything.
  snapshot = await report(page)
  expect(snapshot.refused).toEqual([])
  expect(new Set(snapshot.agentCalls)).toEqual(
    new Set([
      'getAwaitingLeadTurns',
      'getActiveLeadTurns',
      'getChannelLeadTurns',
      'leadTurnEvents',
      'getLeadTurnChildren',
      'leadSessionEvents',
    ])
  )
  expect(snapshot.devCalls.length).toBeGreaterThan(0)
  expect(snapshot.devCalls).toContain('dev.session.list')
  expect(snapshot.devCalls).toContain('dev.session.steer.read')
  expect(
    snapshot.devCalls.filter((operation) => /create|start|send|prompt|cancel/.test(operation))
  ).toEqual([])
  expect(
    snapshot.conversations.filter((conversation) => conversation.runtimeSessionId === lead)
  ).toEqual([{ runtimeSessionId: lead, draft: 'draft on the lead session' }])
})
