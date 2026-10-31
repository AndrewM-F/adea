import { expect, test, type Page } from '@playwright/test'

import {
  LEAD_READINESS_MACHINE_HARNESS_PATH,
  leadReadinessMachineHarnessHtml,
  leadReadinessMachineHarnessModuleSource,
} from './helpers/lead-readiness-machine-harness'

// Before-key readiness (#1214, #1211) and key-revoke no-fallback (#1211), automated on the
// machine-relay path with a fake provider. The real Provider keys and Agent models sections, and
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

const leadState = (page: Page) =>
  page.getByRole('region', { name: 'Workspace lead' }).getByTestId('lead-setup-state')

const defaultTrigger = (page: Page, label: string) =>
  page.getByRole('button', { name: new RegExp(`^${label}\\b`) })

async function addKey(page: Page, provider: string, secret: string) {
  await page.getByRole('button', { name: 'Add provider key…' }).click()
  const form = page.getByRole('form', { name: 'Add a provider key' })
  await form.getByRole('textbox', { name: 'Provider', exact: true }).fill(provider)
  await form.getByLabel('Secret', { exact: true }).fill(secret)
  await form.getByRole('button', { name: 'Add key' }).click()
  await expect(page.getByText(`${provider} key added.`)).toBeVisible()
}

async function refreshModels(page: Page) {
  await page.getByRole('button', { name: 'Refresh models' }).click()
  await expect(page.getByText('Checking model connections…')).toHaveCount(0, { timeout: 15_000 })
}

/** Registers the n-th offered key (in the order the keys were added) as a model connection. */
async function registerConnection(page: Page, index: number) {
  await page.getByRole('button', { name: 'Register model connection' }).nth(index).click()
  await expect(
    page.getByText(
      'Model connection registered. Refresh model readiness before choosing a default.'
    )
  ).toBeVisible()
  await refreshModels(page)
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
  await expect(leadState(page)).toHaveText(
    'Choose a ready model for the workspace lead in agent models before it can run.'
  )
  await expect(
    page.getByText('No provider keys on this machine yet. Add one to register a model connection.')
  ).toBeVisible()
  await expect(
    page.getByText(
      'No model connections are available. Add a provider key in Connections, then refresh.'
    )
  ).toBeVisible()
  for (const label of ['Workspace Lead', 'Workspace Threads', 'Direct Sessions'])
    await expect(defaultTrigger(page, label)).toContainText('No model selected')
  await defaultTrigger(page, 'Workspace Lead').click()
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
    page.getByText(
      'Model setup is unavailable. Your lead customization, drafts and independent direct sessions are preserved.'
    )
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

  // Step 3: the key goes to the machine's vault once.
  await addKey(page, 'openai', SECRET)
  await expect(page.getByText('openai', { exact: true }).first()).toBeVisible()

  // Step 4: register the model connection, refresh, and choose the lead default.
  await registerConnection(page, 0)
  await expect(page.getByText('gpt-fixture', { exact: true })).toBeVisible()
  await defaultTrigger(page, 'Workspace Lead').click()
  await page.getByRole('option', { name: 'openai · gpt-fixture', exact: true }).click()
  await expect(
    page.getByText(
      'Model default saved. Readiness and payer authorization are checked for each turn.'
    )
  ).toBeVisible()
  await expect(defaultTrigger(page, 'Workspace Lead')).toContainText('openai · gpt-fixture')
  // The child selection is its own saved default, following the lead's first model.
  await expect(defaultTrigger(page, 'Workspace Threads')).toContainText('openai · gpt-fixture')
  await expect(leadState(page)).toHaveAttribute('data-state', 'setup_ready')

  // A second provider's key and connection exist on the same machine, ready but never chosen.
  await addKey(page, 'anthropic', OTHER_SECRET)
  await registerConnection(page, 1)
  await expect(page.getByText('claude-fixture', { exact: true })).toBeVisible()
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

  // Step 11: revoke the openai key in Provider keys.
  await page.getByRole('button', { name: 'Revoke the openai key' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect(page.getByText('openai key revoked.')).toBeVisible()
  await refreshModels(page)

  // The lead reads blocked again. It names the same saved model, now not ready, and does not move
  // to the other provider's ready model.
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  await expect(leadState(page)).toHaveText(
    'Choose a ready model for the workspace lead in agent models before it can run.'
  )
  await expect(page.getByText('gpt-fixture · Setup required', { exact: true })).toBeVisible()
  await expect(defaultTrigger(page, 'Workspace Lead')).toContainText('openai · gpt-fixture')
  await expect(defaultTrigger(page, 'Workspace Lead')).not.toContainText('anthropic')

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
