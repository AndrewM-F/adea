import { expect, type Page } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import {
  LEAD_MODEL_PANE_HARNESS_PATH,
  leadModelPaneHarnessHtml,
  leadModelPaneHarnessModuleSource,
} from './helpers/lead-model-pane-harness'

// Mounted acceptance for the Agent models section in a fresh install: no model connection and no
// selected default exist yet. The pane's own copy and actions are asserted here. The route that
// opens the section is covered by workspace-lead-entry.spec.ts.

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CONNECTION_REF = 'conn_fixture_0001'
const READY = { ready: true, reasonCode: 'READY', remedy: null }
const CREDENTIAL_REVOKED = { ready: false, reasonCode: 'CREDENTIAL_REVOKED', remedy: null }

type Scenario = {
  client: boolean
  holdReads: boolean
  inventory: unknown
  defaults: unknown
  lead: unknown
  providerKeys?: unknown[]
}

type Call = { op: string; input: Record<string, unknown> }

const lead = {
  createdAt: '2026-10-01T00:00:00.000Z',
  id: 'agent-lead-fixture',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Workspace lead',
  presentationMetadata: {},
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available',
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  },
  projectId: null,
  revision: 0,
  roleSummary: 'Coordinates work in this workspace',
  updatedAt: '2026-10-01T00:00:00.000Z',
  workspaceId: WORKSPACE_ID,
}

function inventory(connections: unknown[] = []) {
  return { availability: 'available', canManage: true, target: null, connections }
}

function connection(models: unknown[] = [{ providerModel: 'fixture-model', readiness: READY }]) {
  return {
    connectionRef: CONNECTION_REF,
    revision: 1,
    provider: 'fixture-provider',
    accountRef: 'fixture-account',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status: 'active',
    models,
  }
}

function scenario(parts: Partial<Scenario> = {}): Scenario {
  return {
    client: true,
    holdReads: false,
    inventory: inventory(),
    defaults: { availability: 'available', canManage: true, defaults: { revision: 0 } },
    lead,
    ...parts,
  }
}

async function mount(page: Page, value: Scenario) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**' + LEAD_MODEL_PANE_HARNESS_PATH, (route) =>
    route.fulfill({ contentType: 'text/html', body: leadModelPaneHarnessHtml() })
  )
  await page.goto(LEAD_MODEL_PANE_HARNESS_PATH)
  await page.evaluate((next) => {
    ;(window as unknown as { adeaLeadModelPaneScenario?: unknown }).adeaLeadModelPaneScenario = next
  }, value)
  await page.addScriptTag({ type: 'module', content: leadModelPaneHarnessModuleSource() })
  await page.waitForFunction(() =>
    Boolean((window as unknown as { leadModelPaneHarness?: unknown }).leadModelPaneHarness)
  )
  return errors
}

const callsOf = (page: Page, op: string) =>
  page.evaluate(
    (name) =>
      (
        window as unknown as {
          leadModelPaneHarness: { state: { calls: Call[] } }
        }
      ).leadModelPaneHarness.state.calls.filter((call) => call.op === name),
    op
  )

/**
 * The select trigger of one default-model row; its accessible name starts with the row label. The
 * trigger is a select-only combobox (the ui SDK's Select follows the ARIA pattern for it).
 */
const defaultTrigger = (page: Page, label: string) =>
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  page.getByRole('combobox', { name: new RegExp(`^${label}\\b`) })

const ROLE_LABELS = ['Lead', 'Threads', 'Direct sessions'] as const

const noConnectionsCopy = 'No model connections yet'

test('a fresh install shows no model connections, no selected defaults and no model actions', async ({
  page,
}) => {
  const errors = await mount(page, scenario())

  await expect(page.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByText('Which model each kind of chat uses.')).toBeVisible()
  await expect(page.getByText(noConnectionsCopy)).toBeVisible()
  await expect(page.getByText('Choose a model')).toHaveCount(3)
  for (const label of ROLE_LABELS)
    await expect(defaultTrigger(page, label)).toContainText('Choose a model')
  // No model is offered for any role.
  await defaultTrigger(page, 'Lead').click()
  await expect(page.getByRole('option')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Refresh models' })).toBeEnabled()
  expect(errors).toEqual([])
})

test('while the model reads are in flight the pane says it is checking, then reports the settled result', async ({
  page,
}) => {
  const errors = await mount(page, scenario({ holdReads: true }))

  await expect(page.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.locator('[aria-busy="true"]').first()).toBeVisible()
  await expect(page.getByText('Choose a model')).toHaveCount(0)
  await expect(defaultTrigger(page, 'Lead')).toBeDisabled()

  await page.evaluate(() =>
    (
      window as unknown as { leadModelPaneHarness: { releaseReads(): void } }
    ).leadModelPaneHarness.releaseReads()
  )

  await expect(page.getByText(noConnectionsCopy)).toBeVisible()
  await expect(page.getByText('Choose a model')).toHaveCount(3)
  expect(errors).toEqual([])
})

test('an unreadable model inventory reads as unavailable, and a refresh recovers it', async ({
  page,
}) => {
  const errors = await mount(page, scenario())
  const unavailable = 'Couldn’t load model settings.'
  await expect(page.getByText(noConnectionsCopy)).toBeVisible({ timeout: 30_000 })

  await page.evaluate(() =>
    (
      window as unknown as { leadModelPaneHarness: { setListFailing(failing: boolean): void } }
    ).leadModelPaneHarness.setListFailing(true)
  )
  await page.getByRole('button', { name: 'Refresh models' }).click()
  await expect(page.getByText(unavailable)).toBeVisible()
  await expect(page.getByText(noConnectionsCopy)).toHaveCount(0)

  await page.evaluate(() =>
    (
      window as unknown as { leadModelPaneHarness: { setListFailing(failing: boolean): void } }
    ).leadModelPaneHarness.setListFailing(false)
  )
  // The notice's own Retry recovers it.
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText(noConnectionsCopy)).toBeVisible()
  await expect(page.getByText(unavailable)).toHaveCount(0)
  expect(errors).toEqual([])
})

test('an eligible model can be chosen for a role, and the saved default names its provider and model', async ({
  page,
}) => {
  const errors = await mount(page, scenario({ inventory: inventory([connection()]) }))

  await defaultTrigger(page, 'Lead').click()
  await page.getByRole('option', { name: /^fixture-model/ }).click()

  await expect(
    page.getByText('Saved. Lead now uses fixture-model. Threads follow the lead.', { exact: true })
  ).toBeVisible()
  await expect(defaultTrigger(page, 'Lead')).toContainText('fixture-model')
  await expect(defaultTrigger(page, 'Lead')).toContainText('fixture-provider')
  // The lead's first model also becomes the child default, so the lead can delegate; Threads
  // follow the lead until a different Threads model is picked.
  await expect(defaultTrigger(page, 'Threads')).toContainText('Same as lead')
  await expect(defaultTrigger(page, 'Threads')).toContainText('fixture-model')
  await expect(page.getByText('Choose a model')).toHaveCount(1)
  const calls = await callsOf(page, 'setWorkspaceModelDefaults')
  expect(calls).toHaveLength(1)
  expect(calls[0]?.input).toMatchObject({
    workspaceId: WORKSPACE_ID,
    input: {
      expectedRevision: 0,
      lead: { connectionRef: CONNECTION_REF, providerModel: 'fixture-model' },
      child: { connectionRef: CONNECTION_REF, providerModel: 'fixture-model' },
    },
  })
  expect(errors).toEqual([])
})

test('choosing a lead model keeps a saved child default', async ({ page }) => {
  const child = { connectionRef: CONNECTION_REF, providerModel: 'fixture-child' }
  const errors = await mount(
    page,
    scenario({
      inventory: inventory([
        connection([
          { providerModel: 'fixture-model', readiness: READY },
          { providerModel: 'fixture-child', readiness: READY },
        ]),
      ]),
      defaults: { availability: 'available', canManage: true, defaults: { revision: 2, child } },
    })
  )

  await defaultTrigger(page, 'Lead').click()
  await page.getByRole('option', { name: /^fixture-model/ }).click()

  await expect(defaultTrigger(page, 'Lead')).toContainText('fixture-model')
  await expect(defaultTrigger(page, 'Threads')).toContainText('fixture-child')
  const calls = await callsOf(page, 'setWorkspaceModelDefaults')
  expect(calls).toHaveLength(1)
  expect(calls[0]?.input).toMatchObject({
    input: {
      expectedRevision: 2,
      lead: { connectionRef: CONNECTION_REF, providerModel: 'fixture-model' },
      child,
    },
  })
  expect(errors).toEqual([])
})

test('a model that is not ready is offered for no role', async ({ page }) => {
  const errors = await mount(
    page,
    scenario({
      inventory: inventory([
        connection([{ providerModel: 'fixture-model', readiness: CREDENTIAL_REVOKED }]),
      ]),
    })
  )

  await expect(page.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  // Neither the lead nor the direct-session default offers the model.
  for (const label of ['Lead', 'Direct sessions']) {
    await defaultTrigger(page, label).click()
    await expect(page.getByRole('option')).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
  expect(errors).toEqual([])
})

test('a saved default that names a connection no longer listed reads as unavailable', async ({
  page,
}) => {
  const errors = await mount(
    page,
    scenario({
      inventory: inventory([connection()]),
      defaults: {
        availability: 'available',
        canManage: true,
        defaults: {
          revision: 4,
          lead: { connectionRef: 'conn_fixture_removed', providerModel: 'fixture-model' },
        },
      },
    })
  )

  await expect(page.getByText('Saved model unavailable', { exact: true })).toBeVisible()
  await expect(defaultTrigger(page, 'Lead')).toContainText('Saved model unavailable')
  // Threads has no saved model of its own, so it follows the lead's (unavailable) model; only
  // Direct is still unset.
  await expect(defaultTrigger(page, 'Threads')).toContainText('Same as lead')
  await expect(page.getByText('Choose a model')).toHaveCount(1)
  expect(errors).toEqual([])
})

test('without a client the pane says model setup is unavailable in this view', async ({ page }) => {
  const errors = await mount(page, scenario({ client: false }))

  await expect(page.getByText('Model setup isn’t available here.', { exact: true })).toBeVisible({
    timeout: 30_000,
  })
  for (const label of ROLE_LABELS) await expect(defaultTrigger(page, label)).toBeDisabled()
  expect(errors).toEqual([])
})

const providerKey = {
  credentialId: 'crd_01JFIXTUREKEY0000000000000',
  provider: 'fixture-provider',
  connectorRef: 'fixture-provider',
  status: 'active',
  revision: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
}

test('a saved provider key without models says it was found, and Review leads to its setup', async ({
  page,
}) => {
  const errors = await mount(page, scenario({ providerKeys: [providerKey] }))
  const notice = page.getByText('fixture-provider key found. Review it to use its models.', {
    exact: true,
  })
  await expect(notice).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Set up fixture-provider models' })).toBeFocused()
  expect(errors).toEqual([])
})

test('a connected provider the machine lists without models asks for a refresh, which reads again', async ({
  page,
}) => {
  const errors = await mount(
    page,
    scenario({ providerKeys: [providerKey], inventory: inventory([connection([])]) })
  )
  await expect(
    page.getByText('fixture-provider connected. Refresh to pick its models.', { exact: true })
  ).toBeVisible({ timeout: 30_000 })
  const before = (await callsOf(page, 'listModelConnections')).length
  await page.evaluate(() => {
    const harness = (
      window as unknown as {
        leadModelPaneHarness: { state: { inventory: { connections: unknown[] } } }
      }
    ).leadModelPaneHarness
    harness.state.inventory.connections = [
      {
        connectionRef: 'conn_fixture_0001',
        revision: 1,
        provider: 'fixture-provider',
        accountRef: 'fixture-account',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: 'fixture-model',
            readiness: { ready: true, reasonCode: 'READY', remedy: null },
          },
        ],
      },
    ]
  })
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect
    .poll(async () => (await callsOf(page, 'listModelConnections')).length)
    .toBeGreaterThan(before)
  await expect(page.getByText(/Refresh to pick its models/)).toHaveCount(0)
  await defaultTrigger(page, 'Lead').click()
  await expect(page.getByRole('option', { name: /^fixture-model/ })).toBeVisible()
  expect(errors).toEqual([])
})

test('a provider whose models are set up raises no provider notice', async ({ page }) => {
  const errors = await mount(
    page,
    scenario({ providerKeys: [providerKey], inventory: inventory([connection()]) })
  )
  await expect(page.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  await expect(defaultTrigger(page, 'Lead')).toContainText('Choose a model')
  await expect(page.getByText(/key found|Refresh to pick/)).toHaveCount(0)
  expect(errors).toEqual([])
})
