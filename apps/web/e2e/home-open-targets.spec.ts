// What Home's rows and Needs you items open on the real route, with every workspace API mocked, so
// no database is needed.
import type { Page } from '@playwright/test'

import { expect, test } from './support/fixtures'

const timestamp = '2026-10-19T10:00:00.000Z'
const workspace = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Work',
  scene: 'work',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: timestamp,
}
const agent = {
  createdAt: timestamp,
  id: '33333333-3333-4333-8333-333333333333',
  keepsMemory: true,
  lifecycleState: 'active',
  name: 'Pi',
  presentationMetadata: {},
  profile: { id: 'profile', state: 'available', version: '1' },
  projectId: null,
  roleSummary: 'Helps',
  updatedAt: timestamp,
  workspaceId: workspace.id,
}
const channel = {
  agentId: agent.id,
  createdAt: timestamp,
  id: 'channel-launch',
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [
    { kind: 'user', userId: 'home-e2e-user' },
    { kind: 'agent', agentId: agent.id },
  ],
  sortOrder: 0,
  title: 'Launch',
  updatedAt: timestamp,
  version: 1,
  visibility: 'participants',
  workspaceId: workspace.id,
}
const task = {
  artifactRefs: [],
  conversation: {},
  createdAt: timestamp,
  creator: { kind: 'user', userId: 'home-e2e-user' },
  dependencyIds: [],
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'task',
  lifecycleState: 'created',
  objective: 'Ship it',
  priority: 'normal',
  title: 'Ship the release',
  updatedAt: timestamp,
  version: 1,
  workspaceId: workspace.id,
}

async function openShell(page: Page, url: string, hidden: readonly string[] = []) {
  await page.addInitScript((hiddenApps) => {
    if (sessionStorage.getItem('adea:e2e-initialized')) return
    localStorage.clear()
    localStorage.setItem(
      'adea:rail-preferences:v1',
      JSON.stringify({ version: 1, order: ['agent', 'dev'], hidden: hiddenApps })
    )
    localStorage.setItem(
      'adea:home-settings:v1',
      JSON.stringify({ version: 1, widgets: { tasks: true } })
    )
    sessionStorage.setItem('adea:e2e-initialized', 'true')
  }, hidden)
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      json: {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'home-e2e-user' },
        workspaces: [workspace],
      },
    })
  )
  await page.route('**/api/v1/workspaces/**', (route) => {
    const { pathname } = new URL(route.request().url())
    if (pathname.includes('/read-state')) return route.fulfill({ json: { readState: [] } })
    if (route.request().method() !== 'GET') return route.fulfill({ json: {} })
    if (pathname.endsWith('/memory'))
      return route.fulfill({
        json: { entries: [], proposals: [{ id: 'fact', revision: 1, text: 'Likes tea' }] },
      })
    if (pathname.endsWith('/agents')) return route.fulfill({ json: [agent] })
    if (pathname.endsWith('/channels')) return route.fulfill({ json: [channel] })
    if (pathname.endsWith('/tasks')) return route.fulfill({ json: [task] })
    if (pathname.endsWith('/messages'))
      return route.fulfill({ json: { messages: [], nextAfterSequence: null } })
    if (pathname.endsWith('/artifacts')) return route.fulfill({ json: { artifacts: [] } })
    if (pathname.endsWith('/channels/channel-deleted'))
      return route.fulfill({
        json: { error: { code: 'not_found', message: 'Not found' } },
        status: 404,
      })
    return route.fulfill({ json: [] })
  })
  await page.goto(url, { timeout: 60_000 })
  await expect(page.getByRole('navigation', { name: 'ADEA navigation' })).toBeVisible({
    timeout: 60_000,
  })
}

const title = (page: Page) => page.locator('[data-topbar-title]')

test('a task opens in Agent view while Kanban is off the rail, and Back returns to Home', async ({
  page,
}) => {
  await openShell(page, '/?app=home')
  await page.getByRole('button', { name: 'Ship the release' }).click()
  await expect(page.getByRole('dialog', { name: 'Edit task' })).toBeVisible()
  await expect(page).not.toHaveURL(/task=|app=/)

  await page.goBack()
  await expect(page).toHaveURL(/app=home/)
  await expect(page.getByRole('dialog', { name: 'Edit task' })).toHaveCount(0)
})

test('a Needs you item offers the App Library while Agent is off the rail', async ({ page }) => {
  await openShell(page, '/?view=dev&app=home', ['agent'])
  await page.getByRole('region', { name: 'Needs you' }).getByText('Memory to review').click()
  await expect(page).toHaveURL(/app=library/)
})

test('Home does not name the conversation left open in Agent view', async ({ page }) => {
  await openShell(page, `/?view=agent&channel=${channel.id}`)
  await expect(title(page)).toContainText('Pi · Launch')
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'Home', exact: true })
    .click()
  await expect(page).toHaveURL(/app=home/)
  await expect(title(page)).toHaveText('')
})

test('a link to a deleted conversation says so and leaves the address', async ({
  page,
  consoleGuard,
}) => {
  consoleGuard.expect({
    why: 'the link names a conversation that does not exist',
    status: 404,
    url: /\/channels\/channel-deleted$/,
  })
  await openShell(page, '/?view=agent&channel=channel-deleted')
  await expect(page.getByText('This conversation is no longer available').first()).toBeVisible()
  await expect(page).not.toHaveURL(/channel=/)
})
