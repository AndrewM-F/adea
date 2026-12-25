import type { Page } from '@playwright/test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { resolve } from 'node:path'

import { expect, test } from './helpers/app-harness-test'
import { approveBrowser } from './helpers/approved-browser'

// Octy, the site octy.ink serves to a signed-in browser: the worker gate as the dev server
// answers it, and the Approvals, Home and Agents journeys over mocked Adea routes. The machine that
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

/** The channel list, read a page at a time (`channels?limit=256`); an array is one page. */
const channelList = (url: URL) => url.pathname === `/api/v1/workspaces/${workspace.id}/channels`

/** Adea's routes for one personal workspace with two conversations and one running turn. */
async function mockWorkspace(page: Page) {
  const base = `**/api/v1/workspaces/${workspace.id}`
  await page.route('**/api/workspaces', (route) => route.fulfill(json([workspace])))
  // The frame names the account on its settings button; the e2e Worker has no auth service.
  await page.route('**/api/auth/get-session', (route) => route.fulfill(json(null)))
  await page.route(channelList, (route) =>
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
  for (const part of ['agents', 'tasks'])
    await page.route(`${base}/${part}`, (route) => route.fulfill(json([])))
  // A conversation asks who owns the workspace, since only they decide Octy's approvals.
  await page.route(`${base}/members`, (route) => route.fulfill(json({ members: [] })))
  await page.route(`${base}/artifacts**`, (route) => {
    const request = route.request()
    if (request.method() !== 'GET') return route.fallback()
    const query = new URL(request.url()).searchParams
    return route.fulfill(
      json(query.has('limit') || query.has('before') || query.has('ids') ? { artifacts: [] } : [])
    )
  })
  await page.route(`${base}/read-state`, (route) => route.fulfill(json({ readState: [] })))
  await page.route(`${base}/relay/presence`, (route) =>
    route.fulfill(
      json({ machines: [{ deviceId: 'primary-machine', online: true, lastSeenAt: timestamp }] })
    )
  )
  await page.route(`${base}/relay/octy-host`, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill(json({ host: null, updatedAt: null }))
      : route.fallback()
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
  // This harness models the same active account as the approved relay session.
  // Leave the real signed-out worker gate and separate auth fixtures unchanged.
  await page.route('**/api/auth/get-session', (route) =>
    route.fulfill(json({ user: { id: userId }, session: { id: 'remote-approval-fixture' } }))
  )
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
      '/home',
      '/approvals',
      '/agents',
      '/agents/workspace-remote/chn-octy',
      '/tasks',
      '/machines',
      '/dev',
      '/connections',
      '/settings',
      '/settings/team',
    ]) {
      const response = await request.get(path, { maxRedirects: 0 })
      expect(response.status(), path).toBe(307)
      expect(response.headers()['location'], path).toBe(
        `/auth/sign-in?returnTo=${encodeURIComponent(path)}`
      )
      expect(response.headers()['cache-control'], path).toContain('no-store')
    }
  })

  test('sends an earlier address to its current page, query included', async ({ request }) => {
    for (const [from, to] of [
      ['/today', '/home'],
      ['/chat', '/agents'],
      ['/chat/workspace-remote/chn-octy?focus=1', '/agents/workspace-remote/chn-octy?focus=1'],
      ['/team', '/settings/team'],
      ['/me', '/settings'],
    ] as const) {
      const response = await request.get(from, { maxRedirects: 0 })
      expect(response.status(), from).toBe(307)
      expect(response.headers()['location'], from).toBe(to)
    }
  })
})

test.describe('approvals', () => {
  test('a browser no device has approved yet is offered the request, by workspace', async ({
    page,
  }) => {
    await mockWorkspace(page)
    // The trailing `*` also answers the Approvals page's approvers read (`keyring?approvers=1`).
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/keyring*`, (route) =>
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
    await page.getByRole('button', { name: 'Ask my machines' }).click()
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
    await expect(
      page
        .getByRole('region', { name: 'Notifications' })
        .getByText('The turn is waiting on a different action now. Nothing was approved.', {
          exact: true,
        })
    ).toBeVisible()
    await expect(waiting.getByRole('listitem')).toHaveCount(1)

    await email.getByRole('button', { name: 'Deny' }).click()
    await expect(page.getByText('All caught up')).toBeVisible()
  })

  test('Home leads with what needs you', async ({ page }) => {
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/runtime-nodes`, (route) =>
      route.fallback()
    )
    await approved(page)
    await open(page, '/home', machineEvents())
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

test.describe('agents', () => {
  test('an approved hosted conversation switches to the VPS and keeps it on reopening', async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.expect({
      why: 'the workspace mock aborts the event stream',
      message: /^Failed to load resource: net::ERR_FAILED$/,
    })
    consoleGuard.expect({
      why: 'the browser fixture registers devices without running their model commands',
      status: 409,
      url: /\/runtime-nodes\/[^/]+\/relay$/,
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await mockWorkspace(page)
    await page.route('**/brand/octy-face.webp', (route) =>
      route.fulfill({
        path: resolve('apps/web/public/brand/octy-face.webp'),
        contentType: 'image/webp',
      })
    )
    const base = `**/api/v1/workspaces/${workspace.id}`
    const primaryDeviceId = `rnr_${'0'.repeat(26)}`
    const vps = { deviceId: `rnr_${'1'.repeat(26)}`, displayName: 'Remote VPS' }
    let storedHost: string | null = null
    const hostReads: Array<string | null> = []
    const savedHosts: string[] = []
    await page.route(`${base}/relay/octy-host`, (route) => {
      const method = route.request().method()
      if (method === 'PUT') {
        expect(route.request().postDataJSON()).toEqual({ host: vps.deviceId })
        storedHost = vps.deviceId
        savedHosts.push(storedHost)
      } else if (method === 'GET') {
        hostReads.push(storedHost)
      } else {
        return route.fallback()
      }
      return route.fulfill(json({ host: storedHost, updatedAt: storedHost ? timestamp : null }))
    })
    await page.route(`**/api/workspaces/${workspace.id}/provider-keys`, (route) =>
      route.fulfill(json({ canManage: false, connections: [] }))
    )
    await page.route('**/api/auth/get-session', (route) =>
      route.fulfill(json({ user: { id: userId }, session: { id: 'fixture' } }))
    )
    await page.route(`${base}/read-state/channels/chn-octy`, (route) =>
      route.fulfill(json({ readState: [] }))
    )
    const expectedIntentId = 'intent-from-hosted-composer'
    let message:
      | { id: string; bodySealed: { ckv: number; nonce: string; ciphertext: string } }
      | undefined
    const recordedTurn = () =>
      message
        ? {
            schemaVersion: 'adea-lead-turn/v1',
            intentId: expectedIntentId,
            messageId: message.id,
            state: 'blocked',
            availability: 'unavailable',
            reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
          }
        : null
    await page.route(
      (url) => url.pathname === `/api/v1/workspaces/${workspace.id}/channels/chn-octy/lead-turn`,
      (route) => route.fulfill(json({ leadTurn: recordedTurn() }))
    )
    await page.route(`${base}/lead-turns/${expectedIntentId}`, (route) =>
      route.fulfill(json({ leadTurn: recordedTurn() }))
    )
    await page.route(`${base}/channels/chn-octy/messages`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const incoming = route.request().postDataJSON()
      expect(incoming.leadTurn).toBe(true)
      expect(incoming.bodyText).toBeUndefined()
      expect(incoming.bodySealed).toBeDefined()
      const saved = {
        id: incoming.messageId,
        bodySealed: incoming.bodySealed,
        workspaceId: workspace.id,
        channelId: 'chn-octy',
        sender: { kind: 'user', userId },
        artifactIds: [],
        mentions: [],
        deleted: false,
        sequence: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
      }
      message = saved
      return route.fulfill(
        json({
          message: saved,
          leadTurn: {
            schemaVersion: 'pi-lead-intent/v1',
            intentId: expectedIntentId,
            messageId: saved.id,
            state: 'blocked',
            reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
          },
        })
      )
    })
    await page.route(`${base}/lead-turns/${expectedIntentId}/relay-intent`, (route) =>
      route.fulfill(
        json({
          admittedAt: new Date().toISOString(),
          intent: {
            schemaVersion: 'pi-lead-intent/v1',
            intentId: expectedIntentId,
            workspaceId: `cp-${workspace.id}`,
            projectId: null,
            messageRef: message!.id,
            authorityRevision: 1,
            principalRef: userId,
            canonicalActorPrincipalId: userId,
            scopeRef: workspace.id,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            sealedPrompt: message!.bodySealed,
            ...DEVICE_LEAD_PROFILE_PIN,
            decisionMode: 'auto',
          },
        })
      )
    )
    await page.route(channelList, (route) =>
      route.fulfill(
        json([{ ...channel('chn-octy', 'Octy', 'direct_agent', timestamp), agentId: 'agent-lead' }])
      )
    )
    await page.route(`${base}/agents`, (route) =>
      route.fulfill(
        json([
          {
            id: 'agent-lead',
            workspaceId: workspace.id,
            name: 'Octy',
            isWorkspaceLead: true,
            lifecycleState: 'active',
            presentationMetadata: {},
            profile: {
              id: DEVICE_LEAD_PROFILE_PIN.profileId,
              state: 'available',
              version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
            },
            projectId: null,
            revision: 0,
            updatedAt: timestamp,
            createdAt: timestamp,
          },
        ])
      )
    )
    await page.route(`${base}/relay/presence`, (route) =>
      route.fulfill(
        json({
          machines: [primaryDeviceId, vps.deviceId].map((deviceId) => ({
            deviceId,
            online: true,
            lastSeenAt: timestamp,
          })),
        })
      )
    )
    const approvedDeviceFixture = await approveBrowser(page, {
      workspaceId: workspace.id,
      userId,
      primaryDeviceId,
      secondaryDevice: vps,
      bootstrap: {
        activeWorkspace: workspace,
        principal: { temporary: false, userId },
        sessionRotated: false,
        workspaces: [workspace],
      },
    })

    const sentIntents: Array<{ path: string; intentId: string; messageRef: string }> = []
    await page.route(`${base}/runtime-nodes/*/relay`, async (route) => {
      const path = new URL(route.request().url()).pathname
      const deviceId = path.endsWith('/runtime-node-secondary/relay')
        ? vps.deviceId
        : primaryDeviceId
      const command = await approvedDeviceFixture.openDeviceCommand(
        deviceId,
        route.request().postDataJSON()
      )
      if (command.method === 'POST' && command.path === '/v1/relay/lead-intents') {
        const delivered = command.body as {
          intent: { intentId: string; messageRef: string; sealedPrompt: unknown }
        }
        expect(delivered.intent.sealedPrompt).toEqual(message?.bodySealed)
        sentIntents.push({
          path,
          intentId: delivered.intent.intentId,
          messageRef: delivered.intent.messageRef,
        })
        // The receipt stops at the route. A terminal host refusal cannot initiate or queue a turn.
        return route.fulfill({ ...json({ code: 'RELAY_HOST_NOT_READY' }), status: 409 })
      }
      return route.fulfill({
        ...json({ code: 'RELAY_DEVICE_OFFLINE', queued: false }),
        status: 409,
      })
    })

    const conversation = `/agents/${workspace.id}/chn-octy`
    await open(page, conversation)
    // The composer's machine pill: a machine icon and the machine's first name, left of the model.
    const picker = page.getByRole('button', { name: /^Machine that runs Octy: / })
    await expect(picker).toHaveAccessibleName('Machine that runs Octy: Main')
    await picker.click()
    await page.getByRole('menuitemradio', { name: /^Remote VPS · online/ }).click()
    await expect(picker).toHaveAccessibleName('Machine that runs Octy: Remote')
    expect(savedHosts).toEqual([vps.deviceId])

    const composer = page.getByRole('region', { name: 'Message composer' }).getByRole('textbox')
    await composer.fill('Plan the fixture release from the VPS.')
    await composer.press('Enter')
    await expect
      .poll(() => sentIntents)
      .toEqual([
        {
          path: `/api/v1/workspaces/${workspace.id}/runtime-nodes/runtime-node-secondary/relay`,
          intentId: expectedIntentId,
          messageRef: expect.any(String),
        },
      ])
    expect(sentIntents[0]?.messageRef).toBe(message?.id)

    const previousHostReads = hostReads.length
    await open(page, conversation)
    await expect(picker).toHaveAccessibleName('Machine that runs Octy: Remote')
    await expect.poll(() => hostReads.slice(previousHostReads)).toContain(vps.deviceId)
    expect(savedHosts).toEqual([vps.deviceId])
  })

  test('the drawer lists conversations newest first, and Agents returns to the one last open', async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.expect({
      why: 'the workspace mock aborts the event stream; the page reads conversations by request',
      message: /^Failed to load resource: net::ERR_FAILED$/,
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await mockWorkspace(page)
    await page.route(`**/api/v1/workspaces/${workspace.id}/relay/keyring`, (route) =>
      route.fulfill({ contentType: 'application/json', json: { keyring: null } })
    )
    await open(page, '/tasks')
    const tabs = page.getByRole('navigation', { name: 'Octy' })
    await expect(tabs.getByRole('link', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page')
    await page.getByRole('button', { name: 'Conversations', exact: true }).click()
    const drawer = page.getByRole('dialog', { name: 'Conversations' })
    const recent = drawer.getByRole('list', { name: 'Recent' })
    await expect(recent.getByRole('listitem')).toHaveCount(2)
    await expect(recent.getByRole('listitem').first()).toContainText('Octy')
    await drawer.getByRole('searchbox', { name: 'Search conversations' }).fill('launch')
    await expect(recent.getByRole('listitem')).toHaveCount(1)
    await drawer.getByRole('searchbox', { name: 'Search conversations' }).fill('')
    await drawer.getByRole('button', { name: 'Pin Launch plan' }).click()
    await expect(drawer.getByRole('list', { name: 'Pinned' })).toContainText('Launch plan')

    await recent.getByRole('link', { name: 'Octy' }).click()
    await expect(drawer).toBeHidden()
    await expect(page.getByRole('heading', { name: 'Octy' })).toBeVisible()
    await expect(tabs.getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page')
    // A browser the main machine has not approved is sent to ask, rather than shown sealed text.
    // It is a toast, so the conversation keeps its layout.
    const notifications = page.getByRole('region', { name: /^Notifications/ })
    await expect(notifications.getByText('Approve this browser to read and send')).toBeVisible()
    await expect(notifications.getByRole('link', { name: 'Ask your devices' })).toHaveAttribute(
      'href',
      '/approvals'
    )
    // A draft and its conversation outlast a visit to another destination.
    const composer = page.getByRole('region', { name: 'Message composer' }).getByRole('textbox')
    await composer.fill('Half a thought')
    await composer.blur()
    await tabs.getByRole('link', { name: 'Tasks' }).click()
    await expect(page.getByRole('heading', { name: 'Tasks', level: 1, exact: true })).toBeVisible()
    await tabs.getByRole('link', { name: 'Agents' }).click()
    await expect(composer).toHaveValue('Half a thought')
  })
})
