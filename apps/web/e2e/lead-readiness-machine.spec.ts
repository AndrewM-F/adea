import { expect, type Page } from '@playwright/test'

import { test } from './helpers/app-harness-test'

import {
  LEAD_READINESS_MACHINE_HARNESS_PATH,
  leadReadinessMachineHarnessHtml,
  leadReadinessMachineHarnessModuleSource,
} from './helpers/lead-readiness-machine-harness'

// Before-key readiness (#1214, #1211) and key-revoke no-fallback (#1211), automated on the
// machine-relay path with a fake provider. The real Providers and Agent models sections, and
// the lead status inside Agent models, run over the real API client; model connections go through
// the production relay client to a fake machine that holds the keys and checks them with a fake
// provider. These are the automated halves of live-run runbook steps 2-4 and 11; the live run on
// the first v0.112.0-dev build still shows them with a real key.

type Envelope = { operation: string; path: string; parameters?: unknown; payload?: unknown }
type MachineState = {
  approved: boolean
  keys: { credentialId: string; provider: string; status: string }[]
  connections: { connectionRef: string; provider: string; status: string }[]
  defaults: {
    revision: number
    lead?: { connectionRef: string; providerModel: string }
    child?: { connectionRef: string; providerModel: string }
  }
  envelopes: Envelope[]
  adeaBodies: string[]
  answers: string[]
  providerAccountChecks: number
  conversations: number
}

const READ_AND_SETUP_OPERATIONS = new Set([
  'model-connections.list',
  'model-connections.create',
  'model-connections.revoke',
  'model-defaults.get',
  'model-defaults.set',
])
const SECRET = 'sk-fixture-secret-never-leaves-the-machine'
const OTHER_SECRET = 'sk-fixture-other-provider-secret'

async function mount(page: Page, query = '') {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**' + LEAD_READINESS_MACHINE_HARNESS_PATH + '*', (route) =>
    route.fulfill({ contentType: 'text/html', body: leadReadinessMachineHarnessHtml() })
  )
  await page.goto(LEAD_READINESS_MACHINE_HARNESS_PATH + query)
  await page.addScriptTag({ type: 'module', content: leadReadinessMachineHarnessModuleSource() })
  await expect(page.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  return errors
}

const machine = (page: Page) =>
  page.evaluate(
    () => JSON.parse(JSON.stringify(window.leadReadinessMachine.state)) as unknown as MachineState
  )

const leadState = (page: Page) => page.getByTestId('lead-setup-state')

/**
 * The select trigger of one default-model row; its accessible name starts with the row label. The
 * trigger is a select-only combobox (the ui SDK's Select follows the ARIA pattern for it).
 */
const defaultTrigger = (page: Page, label: string) =>
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  page.getByRole('combobox', { name: new RegExp(`^${label}\\b`) })

/**
 * Adds a key the way a person does: Add provider, API key, pick the provider from the list, paste
 * the key. Its model connection is registered on the spot; nobody types a URL or a name.
 */
async function addKey(page: Page, provider: string, secret: string, notice: string) {
  await page.getByRole('button', { name: 'Add provider' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Add an API key' }).click()
  const form = page.getByRole('form', { name: 'Add an API key' })
  await form.getByRole('button', { name: 'Show providers' }).click()
  await page.getByRole('option', { name: provider, exact: true }).click()
  await form.getByLabel('API key', { exact: true }).fill(secret)
  await form.getByRole('button', { name: 'Connect' }).click()
  await expect(
    page.locator('[data-slot="toast-list"]').getByText(notice, { exact: true })
  ).toBeVisible()
  await refreshModels(page)
}

async function refreshModels(page: Page) {
  await page.getByRole('button', { name: 'Refresh models' }).click()
  await expect(page.getByRole('button', { name: 'Refresh models' })).toBeEnabled({
    timeout: 15_000,
  })
}

/**
 * No envelope asked the machine for anything but model metadata and setup: no lead turn was
 * prepared or started, so no model ran. The fake machine refuses any other operation.
 */
function expectNoExecution(snapshot: MachineState) {
  expect(
    snapshot.envelopes.filter((envelope) => !READ_AND_SETUP_OPERATIONS.has(envelope.operation))
  ).toEqual([])
}

test('before any key the lead is blocked with its remedy, no model runs, and a direct session still starts', async ({
  page,
}) => {
  const errors = await mount(page)

  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  await expect(
    page.getByText('No provider yet. Add one to give your agents a model.')
  ).toBeVisible()
  await expect(page.getByText('No model connections yet', { exact: true })).toBeVisible()
  for (const label of ['Lead', 'Tasks', 'Direct sessions'])
    await expect(defaultTrigger(page, label)).toContainText('Choose a model')
  await defaultTrigger(page, 'Lead').click()
  await expect(page.getByRole('option')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // A blocked lead keeps a draft through a readiness refresh and does not block an independent
  // direct session.
  const draft = page.getByLabel('Your first message')
  await draft.fill('a draft written while the lead is blocked')
  await refreshModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  await expect(draft).toHaveValue('a draft written while the lead is blocked')
  await page.getByRole('button', { name: 'Start conversation' }).click()
  await expect.poll(async () => (await machine(page)).conversations).toBe(1)

  const snapshot = await machine(page)
  // The machine was asked only for model metadata, over the relay, and no provider was called.
  expect(snapshot.envelopes.length).toBeGreaterThan(0)
  expect(new Set(snapshot.envelopes.map((envelope) => envelope.path))).toEqual(
    new Set(['/v1/model-connections/list', '/v1/model-connections/defaults/get'])
  )
  expectNoExecution(snapshot)
  expect(snapshot.providerAccountChecks).toBe(0)
  await expect(leadState(page)).not.toHaveAttribute('data-state', 'setup_ready')
  expect(errors).toEqual([])
})

test('without an approved machine the lead stays blocked and nothing is asked of any host', async ({
  page,
}) => {
  const errors = await mount(page, '?machine=none')

  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  await expect(
    page.getByText('Couldn’t load model settings: this workspace’s machine isn’t connected yet.', {
      exact: true,
    })
  ).toBeVisible()
  const snapshot = await machine(page)
  // The client refuses before any request: no envelope, and Adea served no model-connections route.
  expect(snapshot.envelopes).toEqual([])
  expect(snapshot.answers.filter((answer) => answer.includes('model-connections'))).toEqual([])
  expect(errors).toEqual([])
})

test('a key on this machine makes the lead ready on its own provider; revoking that key blocks it again with no fallback', async ({
  page,
}) => {
  const errors = await mount(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })

  // Steps 3-4: the key goes to the machine's vault once, its model connection is registered, and
  // the first provider becomes the lead's model without a visit to Agent models.
  await addKey(page, 'OpenAI', SECRET, 'OpenAI connected. The lead now uses gpt-fixture.')
  await expect(defaultTrigger(page, 'Lead')).toContainText('Gpt Fixture')
  await expect(defaultTrigger(page, 'Lead')).toContainText('OpenAI')
  // The child selection is its own saved default, following the lead's first model.
  await expect(defaultTrigger(page, 'Tasks')).toContainText('Gpt Fixture')
  await expect(leadState(page)).toHaveAttribute('data-state', 'setup_ready')

  // A second provider's key and connection exist on the same machine, ready but never chosen.
  await addKey(page, 'Anthropic', OTHER_SECRET, 'Anthropic connected.')
  await expect
    .poll(async () =>
      (await machine(page)).connections.map((item) => `${item.provider}:${item.status}`)
    )
    .toEqual(['openai:active', 'anthropic:active'])
  await expect(leadState(page)).toHaveAttribute('data-state', 'setup_ready')

  let snapshot = await machine(page)
  const openai = snapshot.connections.find((connection) => connection.provider === 'openai')!
  expect(snapshot.defaults.lead).toEqual({
    connectionRef: openai.connectionRef,
    providerModel: 'gpt-fixture',
  })
  expect(snapshot.defaults.child).toEqual({
    connectionRef: openai.connectionRef,
    providerModel: 'gpt-fixture',
  })
  const defaultsRevision = snapshot.defaults.revision
  const setsBeforeRevoke = snapshot.envelopes.filter(
    (envelope) => envelope.operation === 'model-defaults.set'
  ).length

  // Step 11: remove OpenAI in Providers.
  await page.getByRole('button', { name: 'OpenAI key actions' }).click()
  await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(page.getByText('OpenAI removed from this computer.')).toBeVisible()
  await refreshModels(page)

  // The lead reads blocked again. It keeps the same saved model, now not ready, and does not move
  // to the other provider's ready model.
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  await expect(defaultTrigger(page, 'Lead')).toContainText('Gpt Fixture')
  await expect(defaultTrigger(page, 'Lead')).not.toContainText('Anthropic')

  snapshot = await machine(page)
  expect(snapshot.defaults.revision).toBe(defaultsRevision)
  expect(snapshot.defaults.lead?.connectionRef).toBe(openai.connectionRef)
  expect(
    snapshot.envelopes.filter((envelope) => envelope.operation === 'model-defaults.set')
  ).toHaveLength(setsBeforeRevoke)
  expectNoExecution(snapshot)
  // Readiness came from the machine checking each key with its provider, not from key presence.
  expect(snapshot.providerAccountChecks).toBeGreaterThan(0)

  // The secrets reached only the vault call; no relay envelope and no answer carried them.
  for (const secret of [SECRET, OTHER_SECRET]) {
    expect(snapshot.adeaBodies.filter((body) => body.includes(secret))).toHaveLength(1)
    expect(JSON.stringify(snapshot.envelopes)).not.toContain(secret)
    expect(snapshot.answers.filter((answer) => answer.includes(secret))).toEqual([])
  }
  expect(errors).toEqual([])
})
