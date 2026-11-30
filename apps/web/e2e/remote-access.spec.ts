import type { Page } from '@playwright/test'
import { resolve } from 'node:path'

import { expect, test } from './helpers/app-harness-test'
import { approveBrowser } from './helpers/approved-browser'

// Octy, the site octy.ink serves to a signed-in browser: the worker gate as the dev server
// answers it, and the Approvals, Today and Chat journeys over mocked Adea routes. The machine that
// runs turns is simulated in the harness behind the same client methods the relay answers through,
// so these prove what the pages show and send; the sealed relay itself is proven in api-client.

const timestamp = '2026-11-13T04:00:00.000Z'
const workspace = {
  accent: null,
  id: 'workspace-remote',
  isPersonal: true,
  logo: { kind: 'monogram' as const },
  name: 'Personal',
  scene: 'home',
  sortOrder: 0,
  updatedAt: timestamp,
  version: 1,
}
const userId = 'user-remote'
const digest = (fill: string) => `sha256:${fill.repeat(64)}`

function channel(id: string, title: string, kind: string, updatedAt: string) {
  return {
    createdAt: updatedAt,
    id,
    isPrimaryProjectChannel: false,
    kind,
    lifecycleState: 'active',
    participants: [],
    sortOrder: 0,
    title,
    updatedAt,
    version: 1,
    visibility: 'participants',
    workspaceId: workspace.id,
  }
}

function requested(requestId: string, prompt: string, fill: string) {
  return {
    kind: 'approval.requested',
    seq: '1',
    payload: {
      requestId,
      prompt,
      effectDigest: digest(fill),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    },
  }
}

const json = (body: unknown) => ({ contentType: 'application/json', json: body })

/** Adea's routes for one personal workspace with two conversations and one running turn. */
async function mockWorkspace(page: Page) {
  const base = `**/api/v1/workspaces/${workspace.id}`
  await page.route('**/api/workspaces', (route) => route.fulfill(json([workspace])))
  await page.route(`${base}/channels`, (route) =>
    route.fulfill(
      json([
        channel('chn-launch', 'Launch plan', 'project', '2026-11-13T03:00:00.000Z'),
        channel('chn-octy', 'Octy', 'direct_agent', '2026-11-13T03:55:00.000Z'),
      ])
    )
  )
  await page.route(`${base}/channels/*/lead-turns**`, (route) =>
    route.fulfill(
      json({
        leadTurns: route.request().url().includes('chn-launch')
          ? [
              {
                schemaVersion: 'adea-lead-turn/v1',
                intentId: 'intent-1',
                messageId: 'message-1',
                state: 'running',
                availability: 'available',
                dispatchId: 'dispatch-1',
              },
            ]
          : [],
      })
    )
  )
  await page.route(`${base}/channels/*/messages**`, (route) =>
    route.fulfill(json({ messages: [] }))
  )
  for (const part of ['agents', 'artifacts', 'tasks'])
    await page.route(`${base}/${part}`, (route) => route.fulfill(json([])))
  await page.route(`${base}/read-state`, (route) => route.fulfill(json({ readState: [] })))
  await page.route(`${base}/relay/presence`, (route) =>
    route.fulfill(
      json({ machines: [{ deviceId: 'primary-machine', online: true, lastSeenAt: timestamp }] })
    )
  )
  await page.route(`${base}/events**`, (route) => route.abort())
}

async function open(page: Page, path: string, machine?: Record<string, unknown[]>) {
  const harness = '/__remote-access'
  await page.route(`**${harness}**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${harness}?page=${encodeURIComponent(path)}`)
  if (machine)
    await page.evaluate((events) => {
      window.remoteMachine = { events: events as never, decisions: [] }
    }, machine)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/remote-access-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
}

/** This page as a browser the workspace's main machine approved. */
async function approved(page: Page) {
  await approveBrowser(page, {
    workspaceId: workspace.id,
    userId,
    bootstrap: {
      activeWorkspace: workspace,
      principal: { temporary: false, userId },
      sessionRotated: false,
      workspaces: [workspace],
    },
  })
}

const machineEvents = () => ({
  'dispatch-1': [
    requested('approval-push', 'Push 3 commits to origin/main', 'a'),
    requested('approval-email', 'Send the weekly update email', 'b'),
  ],
})

test.describe('the worker gate', () => {
  test('sends a signed-out visitor on every Octy page straight to sign-in', async ({ request }) => {
    for (const path of [
      '/today',
      '/approvals',
      '/chat',
      '/chat/workspace-remote/chn-octy',
      '/team',
      '/machines',
      '/me',
    ]) {
      const response = await request.get(path, { maxRedirects: 0 })
      expect(response.status(), path).toBe(307)
      expect(response.headers()['location'], path).toBe(
        `/auth/sign-in?returnTo=${encodeURIComponent(path)}`
      )
      expect(response.headers()['cache-control'], path).toContain('no-store')
    }
  })
})

test.describe('approvals', () => {
  test('a browser the main machine has not approved is offered the request, by workspace', async ({
    page,
  }) => {
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/keyring`, (route) =>
      route.fulfill({ contentType: 'application/json', json: { keyring: null } })
    )
    const asked: unknown[] = []
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/session-approvals`, (route) => {
      asked.push(route.request().postDataJSON())
      return route.fulfill({
        contentType: 'application/json',
        json: {
          requestId: 'request-1',
          principalId: userId,
          label: 'Browser',
          signingPublicKey: 'k',
          encryptionPublicKey: 'e',
          encryptionKeySignature: 's',
          requestedAt: timestamp,
          expiresAt: '2026-11-13T05:00:00.000Z',
        },
      })
    })
    await open(page, '/approvals')
    await expect(page.getByRole('heading', { name: 'Approvals', level: 1 })).toBeVisible()
    await expect(page.getByText('Personal', { exact: true })).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: 'Not approved' })).toBeVisible()
    await page.getByRole('button', { name: 'Ask my main machine' }).click()
    await expect(page.getByRole('button', { name: 'Ask again' })).toBeVisible()
    expect(asked).toHaveLength(1)
    // Nothing waits to be decided from a browser that cannot open the machine's requests.
    await expect(page.getByRole('list', { name: 'Waiting for approval' })).toHaveCount(0)
  })

  test('an approved browser lists what the running turn waits on and decides it', async ({
    page,
  }) => {
    await mockWorkspace(page)
    await approved(page)
    await open(page, '/approvals', machineEvents())
    const waiting = page.getByRole('list', { name: 'Waiting for approval' })
    await expect(waiting.getByRole('listitem')).toHaveCount(2)
    const push = waiting.getByRole('listitem').filter({ hasText: 'Push 3 commits to origin/main' })
    await expect(push).toContainText('Launch plan · Personal')

    await push.getByRole('button', { name: 'Approve' }).click()
    await expect(waiting.getByRole('listitem')).toHaveCount(1)
    expect(await page.evaluate(() => window.remoteMachine?.decisions)).toEqual([
      { dispatchId: 'dispatch-1', approvalId: 'approval-push', decision: 'approve' },
    ])

    // A refusal keeps the request and says why; nothing was approved.
    await page.evaluate(() => {
      window.remoteMachine!.refuseNext = 'PI_APPROVAL_EFFECT_MISMATCH'
    })
    const email = waiting.getByRole('listitem').filter({ hasText: 'Send the weekly update email' })
    await email.getByRole('button', { name: 'Deny' }).click()
    await expect(email.getByRole('alert')).toHaveText(
      'The turn is waiting on a different action now. Nothing was approved.'
    )
    await expect(waiting.getByRole('listitem')).toHaveCount(1)

    await email.getByRole('button', { name: 'Deny' }).click()
    await expect(page.getByText('All caught up')).toBeVisible()
  })

  test('Today leads with what needs you', async ({ page }) => {
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/runtime-nodes`, (route) =>
      route.fallback()
    )
    await approved(page)
    await open(page, '/today', machineEvents())
    const needsYou = page.getByRole('list', { name: 'Needs you' })
    await expect(needsYou.getByRole('listitem')).toHaveCount(2)
    await expect(page.getByRole('list', { name: 'Machines' })).toContainText('Main machine')
  })
})

// A relay device id as the relay issues them.
const studioDevice = 'rnr_01J0000000000000000000000A'

test.describe('machines', () => {
  test('Refresh shows the machine going offline', async ({ page }) => {
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/runtime-nodes`, (route) =>
      route.fulfill({
        contentType: 'application/json',
        json: {
          nodes: [
            {
              id: 'node-1',
              controlPlaneRuntimeNodeRefId: studioDevice,
              kind: 'local_device',
              displayName: 'Studio',
              health: 'healthy',
              pairingState: 'paired',
              lastProofAt: timestamp,
              lastSeenAt: timestamp,
              platform: 'macOS',
              softwareVersion: '0.124.0',
            },
          ],
        },
      })
    )
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/presence`, (route) =>
      route.fulfill(
        json({ machines: [{ deviceId: studioDevice, online: true, lastSeenAt: timestamp }] })
      )
    )
    await open(page, '/machines')
    const studio = page.getByRole('list', { name: 'Machines' }).getByRole('listitem')
    await expect(studio).toContainText('Online')
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/presence`, (route) =>
      route.fulfill({
        contentType: 'application/json',
        json: { machines: [{ deviceId: studioDevice, online: false, lastSeenAt: timestamp }] },
      })
    )
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(studio).toContainText('Offline')
  })
})

test.describe('chat', () => {
  test('lists conversations newest first and opens one full screen with a way back', async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.expect({
      why: 'the workspace mock aborts the event stream; the chat reads conversations by request',
      message: /^Failed to load resource: net::ERR_FAILED$/,
    })
    consoleGuard.expect({
      why: 'the e2e Worker has no auth service; the chat works from the relay session without it',
      status: 500,
      url: /\/api\/auth\/get-session$/,
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/keyring`, (route) =>
      route.fulfill({ contentType: 'application/json', json: { keyring: null } })
    )
    await open(page, '/chat')
    const list = page.getByRole('list', { name: 'Conversations' })
    await expect(list.getByRole('listitem')).toHaveCount(2)
    await expect(list.getByRole('listitem').first()).toContainText('Octy')
    const tabs = page.getByRole('navigation', { name: 'Octy' }).last()
    await expect(tabs.getByRole('link', { name: 'Chat' })).toHaveAttribute('aria-current', 'page')

    await list.getByRole('link', { name: 'Octy' }).click()
    await expect(page.getByRole('heading', { name: 'Octy' })).toBeVisible()
    // A browser the main machine has not approved is sent to ask, rather than shown sealed text.
    await expect(page.getByText('Approve this browser to read and send')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Ask your main machine' })).toHaveAttribute(
      'href',
      '/approvals'
    )
    // The open conversation fills the phone: no tab bar under the composer.
    await expect(page.getByRole('link', { name: 'Today' })).toBeHidden()

    await page.getByRole('link', { name: 'All conversations' }).click()
    await expect(list.getByRole('listitem')).toHaveCount(2)
  })
})
