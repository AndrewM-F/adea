// #443: an imported agent setup becomes an inactive draft on this machine. It is listed, survives a
// restart as a draft, takes no conversation until the person enables it, and can be discarded;
// the agent it came from and every other agent stay as they were.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import {
  exportAgentSetup,
  parseAgentSetup,
  planAgentSetupImport,
  agentSetupComponents,
} from '@adea-ai/types/agent-setup'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { standInEngine } from './support/engine-stand-in'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`
const OCTY = {
  profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
  profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  label: 'Octy',
}

function open(dataDir: string) {
  const local = createDeviceLocalAgent({
    dataDir,
    credentialStore: createInMemoryVaultKeyStore(),
    host: () => undefined,
    roamTurns: standInEngine(),
  })
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => {
    const answer = await local.request({
      method,
      path: `${base}${path}`,
      ...(headers ? { headers } : {}),
      ...(body === undefined ? {} : { body }),
    })
    if (!answer.handled) throw new Error(`unhandled ${method} ${path}`)
    return answer as { handled: true; status: number; body: any }
  }
  return { local, call }
}

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-agent-setup-'))
  dirs.push(dataDir)
  return { dataDir, ...open(dataDir) }
}

/** The draft request Import setup sends, built from a real export of `source`. */
function importRequest(source: { name: string; roleSummary?: string }) {
  const exported = exportAgentSetup(
    {
      name: source.name,
      instructions: source.roleSummary ?? null,
      profile: { id: OCTY.profileId, version: OCTY.profileVersion },
    },
    new Set(agentSetupComponents)
  )
  if (!exported.ok) throw new Error('export failed')
  const parsed = parseAgentSetup(exported.text)
  if (!parsed.ok) throw new Error('parse failed')
  const plan = planAgentSetupImport(parsed.bundle, new Set(agentSetupComponents), {
    profiles: [OCTY],
    fallbackProfile: OCTY,
    automations: false,
    notifications: false,
  })
  return {
    name: plan.name,
    ...(plan.roleSummary ? { roleSummary: plan.roleSummary } : {}),
    profileId: plan.profile.profileId,
    profileVersion: plan.profile.profileVersion,
    draft: true,
  }
}

describe('an imported setup on this machine', () => {
  test('arrives as a draft once, however often it is submitted, and leaves the source alone', async () => {
    const { call } = setup()
    const source = (
      await call('POST', '/agents', { name: 'Researcher', roleSummary: 'Finds sources.' })
    ).body.agent
    const before = (await call('GET', `/agents/${source.id}`)).body.agent
    const request = importRequest({ name: source.name, roleSummary: source.roleSummary })

    const first = await call('POST', '/agents', request, { 'Idempotency-Key': 'import-1' })
    const again = await call('POST', '/agents', request, { 'Idempotency-Key': 'import-1' })
    expect(first.status).toBe(201)
    expect(again.body.agent.id).toBe(first.body.agent.id)
    const draft = first.body.agent
    expect(draft).toMatchObject({
      name: 'Researcher',
      roleSummary: 'Finds sources.',
      lifecycleState: 'draft',
    })
    expect(draft.id).not.toBe(source.id)

    const roster = (await call('GET', '/agents')).body as any[]
    expect(roster.filter((agent) => agent.lifecycleState === 'draft').map((a) => a.id)).toEqual([
      draft.id,
    ])
    expect((await call('GET', `/agents/${source.id}`)).body.agent).toEqual({
      ...before,
      profile: { ...before.profile, checkedAt: expect.any(String) },
    })
  })

  test('a draft takes no conversation and joins no group until it is enabled', async () => {
    const { call } = setup()
    const draft = (
      await call('POST', '/agents', importRequest({ name: 'Helper' }), {
        'Idempotency-Key': 'import-2',
      })
    ).body.agent
    const direct = await call('POST', '/channels', {
      kind: 'direct_agent',
      agentId: draft.id,
      title: 'Hi',
    })
    expect(direct).toMatchObject({ status: 404, body: { code: 'agent_unknown' } })
    const lead = (await call('GET', '/agents/lead')).body.lead
    const group = await call(
      'POST',
      '/channels',
      {
        kind: 'group',
        selection: {
          humans: [],
          agents: [
            { agentId: lead.id, workspaceId: WORKSPACE },
            { agentId: draft.id, workspaceId: WORKSPACE },
          ],
        },
      },
      { 'Idempotency-Key': 'g' }
    )
    expect(group.status).toBe(400)
    expect((await call('GET', '/channels')).body).toEqual([])

    // A stale revision does not enable it; the reviewed one does, once.
    expect(
      await call('POST', `/agents/${draft.id}/enable`, { expectedRevision: 99 })
    ).toMatchObject({ status: 409 })
    const enabled = await call('POST', `/agents/${draft.id}/enable`, {
      expectedRevision: draft.revision,
    })
    expect(enabled).toMatchObject({ status: 200, body: { agent: { lifecycleState: 'active' } } })
    const repeat = await call('POST', `/agents/${draft.id}/enable`, {
      expectedRevision: draft.revision,
    })
    expect(repeat).toMatchObject({ status: 200, body: { agent: { lifecycleState: 'active' } } })
    const chat = await call('POST', '/channels', {
      kind: 'direct_agent',
      agentId: draft.id,
      title: 'Hi',
    })
    expect(chat.status).toBe(201)
  })

  test('stays a draft after the app restarts (offline roster reload)', async () => {
    const { dataDir, call } = setup()
    const draft = (
      await call('POST', '/agents', importRequest({ name: 'Planner' }), {
        'Idempotency-Key': 'import-3',
      })
    ).body.agent
    const reopened = open(dataDir)
    const roster = (await reopened.call('GET', '/agents')).body as any[]
    expect(roster.find((agent) => agent.id === draft.id)).toMatchObject({
      name: 'Planner',
      lifecycleState: 'draft',
    })
    // The same submit after the restart still answers the same draft.
    const again = await reopened.call('POST', '/agents', importRequest({ name: 'Planner' }), {
      'Idempotency-Key': 'import-3',
    })
    expect(again.body.agent.id).toBe(draft.id)
  })

  test('a draft can be discarded without touching any other agent', async () => {
    const { call } = setup()
    const other = (await call('POST', '/agents', { name: 'Keeper' })).body.agent
    const draft = (
      await call('POST', '/agents', importRequest({ name: 'Keeper' }), {
        'Idempotency-Key': 'import-4',
      })
    ).body.agent
    expect((await call('DELETE', `/agents/${draft.id}`)).status).toBe(200)
    const roster = (await call('GET', '/agents')).body as any[]
    expect(roster.map((agent) => agent.id)).not.toContain(draft.id)
    expect(roster.find((agent) => agent.id === other.id)).toMatchObject({
      name: 'Keeper',
      lifecycleState: 'active',
      revision: other.revision,
    })
    // A discarded draft cannot be enabled.
    expect(
      await call('POST', `/agents/${draft.id}/enable`, { expectedRevision: draft.revision + 1 })
    ).toMatchObject({ status: 409, body: { code: 'agent_not_draft' } })
  })

  test('refuses a malformed draft flag and only the device profile', async () => {
    const { call } = setup()
    expect(await call('POST', '/agents', { name: 'X', draft: 'yes' })).toMatchObject({
      status: 400,
    })
    expect(
      await call('POST', '/agents', { name: 'X', draft: true, profileId: 'prf_elsewhere' })
    ).toMatchObject({ status: 400 })
  })
})
