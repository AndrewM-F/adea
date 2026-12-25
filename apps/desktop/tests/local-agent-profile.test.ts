// #437: each agent on this machine has its own profile settings (instructions, the skills turned on
// for it, model, effort, the machine it runs on), saved as revisions after a preview. The Pi host is
// a fake session that records every intent it is handed; the skill inventory and the host's model
// connections are fakes that keep what the real ones report.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  parseStoredAgentProfile,
  type AgentSkillSource,
} from '../shell/src/local-agent/agent-profile'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-profile-'))
  dirs.push(dir)
  return {
    path: join(dir, 'profile.sqlite'),
    skills: [
      {
        id: 'skill-review',
        name: 'GitLab review',
        description: 'Reviews merge requests',
        digest: 'd1',
        scope: 'global',
        valid: true,
      },
      { id: 'skill-notes', name: 'Release notes', digest: 'n1', scope: 'global', valid: true },
      { id: 'skill-project', name: 'Repo only', digest: 'p1', scope: 'project', valid: true },
    ] as AgentSkillSource[],
    bodies: new Map([
      ['skill-review', '---\nname: GitLab review\n---\nAlways read the pipeline first.'],
      ['skill-notes', '---\nname: Release notes\n---\nGroup changes by area.'],
    ]),
    machines: [{ id: 'this-mac', name: 'Studio', usable: true }],
    resolveFails: false,
    resolved: [] as unknown[],
  }
}

function open(state: ReturnType<typeof world>) {
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const store = openLocalAgentStore(state.path)
  const delivered: any[] = []
  const lead = {
    device: async () => ({ features: { leadIntentConversationSession: true } }),
    collectPrepare: async () => null,
    deliverIntent: async (intent: unknown) => {
      delivered.push(intent)
    },
    prepare: async () => {
      throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
    },
  }
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    direct: {
      chosen: () => ({ kind: 'direct', id: 'this-mac' }),
      machines: () => state.machines,
      open: async () =>
        ({
          workspaceId: pairing.controlPlaneWorkspaceId,
          principalId: pairing.relay.principalId,
          deviceId: 'this-mac',
          lead,
        }) as never,
    },
    agentSkills: {
      inventory: async () => state.skills,
      read: async (id) => state.bodies.get(id),
    },
    agentModels: async () =>
      ({
        listModelConnections: async () => ({
          availability: 'available',
          target: null,
          canManage: false,
          connections: [
            {
              connectionRef: 'conn-1',
              revision: 1,
              provider: 'anthropic',
              accountRef: 'acct',
              authKind: 'api_key',
              fundingSource: 'byo_api',
              status: 'active',
              models: [
                {
                  providerModel: 'opus',
                  readiness: { ready: true, reasonCode: 'READY', remedy: null },
                  thinkingLevels: ['low', 'high'],
                },
                {
                  providerModel: 'haiku',
                  readiness: { ready: true, reasonCode: 'READY', remedy: null },
                },
              ],
            },
          ],
        }),
        getWorkspaceModelDefaults: async () => ({
          availability: 'available',
          canManage: false,
          defaults: { revision: 1, lead: { connectionRef: 'conn-1', providerModel: 'haiku' } },
        }),
        resolveWorkspaceModelSelection: async (_workspaceId: string, input: unknown) => {
          state.resolved.push(input)
          if (state.resolveFails) throw new Error('MODEL_METADATA_UNAVAILABLE')
          return { selection: { selectionRef: 'sel-agent', selectionRevision: 4 } }
        },
      }) as never,
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(body === undefined ? {} : { body }),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  return { local, store, call, delivered }
}

type Context = ReturnType<typeof open>

const draftOf = (overrides: Record<string, unknown> = {}) => ({
  instructions: null,
  skillIds: [],
  model: null,
  effort: null,
  runsOn: { kind: 'default' },
  ...overrides,
})

/** Previews a draft, then saves exactly what was previewed. */
async function save(context: Context, agentId: string, draft: Record<string, unknown>) {
  const preview = await context.call('POST', `/agents/${agentId}/profile/preview`, draft)
  expect(preview.status).toBe(200)
  const saved = await context.call('PUT', `/agents/${agentId}/profile`, {
    expectedRevision: preview.body.revision,
    draft,
    previewDigest: preview.body.previewDigest,
  })
  return { preview: preview.body, saved }
}

/** Sends a message to the agent's chat and hands its turn to the host; the delivered intent. */
async function turn(context: Context, agentId: string, id: string, text = 'Hello') {
  const channel = (await context.call('POST', '/channels', { kind: 'direct_agent', agentId })).body
    .channel
  const posted = await context.call('POST', `/channels/${channel.id}/messages`, {
    messageId: id,
    bodySealed: await context.local.content.seal(id, 'prompt', text),
    leadTurn: true,
  })
  return { channel, posted }
}

async function deliver(context: Context, id: string) {
  const admitted = context.store.leadTurnForMessage(id)!
  await context.local.invoke('turns', 'prepare', [admitted.intentId]).catch(() => null)
  const intent = context.delivered.find((entry) => entry.intentId === admitted.intentId)
  const instructions: string = intent?.sealedContext
    ? JSON.parse(await context.local.content.openField(id, 'lead-context', intent.sealedContext))
        .instructions
    : ''
  return { turn: admitted, intent, instructions }
}

describe("an agent's profile settings", () => {
  test('Octy starts on the inherited defaults, and its turns are as before', async () => {
    const context = open(world())
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    expect(octy.profileSettings).toBe(true)
    const view = (await context.call('GET', `/agents/${octy.id}/profile`)).body
    expect(view.revision).toBe(0)
    expect(view.settings).toEqual({
      instructions: null,
      skills: [],
      model: null,
      effort: null,
      runsOn: { kind: 'default' },
    })
    expect(view.effective.model).toEqual({
      source: 'workspace',
      providerModel: 'haiku',
      state: 'ready',
    })
    expect(view.effective.runsOn).toMatchObject({ source: 'default', name: 'Studio' })
    expect(view.options.skills.map((skill: any) => skill.id)).toEqual([
      'skill-review',
      'skill-notes',
    ])
    await turn(context, octy.id, 'm-octy')
    const { turn: admitted, intent, instructions } = await deliver(context, 'm-octy')
    expect(admitted.requested).toBeNull()
    expect(intent.requestedModelSelections).toBeUndefined()
    expect(intent.decisionMode).toBe('auto')
    expect(instructions).toBe('')
  })

  test('a stale revision is refused and changes nothing', async () => {
    const context = open(world())
    const agent = (await context.call('POST', '/agents', { name: 'Researcher' })).body.agent
    const first = draftOf({ instructions: 'Cite sources.' })
    const { saved } = await save(context, agent.id, first)
    expect(saved.status).toBe(200)
    expect(saved.body.revision).toBe(1)
    // An editor opened before that save still holds revision 0.
    const stale = draftOf({ instructions: 'Never cite.' })
    const preview = (await context.call('POST', `/agents/${agent.id}/profile/preview`, stale)).body
    const refused = await context.call('PUT', `/agents/${agent.id}/profile`, {
      expectedRevision: 0,
      draft: stale,
      previewDigest: preview.previewDigest,
    })
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('agent_profile_conflict')
    const view = (await context.call('GET', `/agents/${agent.id}/profile`)).body
    expect(view.revision).toBe(1)
    expect(view.settings.instructions).toBe('Cite sources.')
  })

  test('what is saved and run is exactly what was previewed', async () => {
    const state = world()
    const context = open(state)
    const agent = (await context.call('POST', '/agents', { name: 'Writer' })).body.agent
    const draft = draftOf({
      instructions: 'Short answers.',
      skillIds: ['skill-review'],
      model: { connectionRef: 'conn-1', providerModel: 'opus' },
      effort: 'high',
    })
    const { preview, saved } = await save(context, agent.id, draft)
    expect(saved.status).toBe(200)
    expect(saved.body.settings).toEqual(preview.settings)
    expect(saved.body.effective).toEqual(preview.effective)
    expect(preview.effective.effort).toEqual({ source: 'agent', level: 'high', state: 'ready' })
    expect(preview.settings.skills).toEqual([
      { id: 'skill-review', name: 'GitLab review', digest: 'd1' },
    ])
    // The turn runs with the saved revision: its model and effort, instructions and skill.
    await turn(context, agent.id, 'm-writer')
    const { turn: admitted, intent, instructions } = await deliver(context, 'm-writer')
    expect(admitted.requested).toMatchObject({ agentProfileRevision: 1 })
    expect(state.resolved.at(-1)).toEqual({
      role: 'lead',
      override: { connectionRef: 'conn-1', providerModel: 'opus', thinkingLevel: 'high' },
    })
    expect(intent.requestedModelSelections).toEqual({
      lead: { selectionRef: 'sel-agent', selectionRevision: 4 },
    })
    expect(intent.decisionMode).toBe('customize')
    expect(instructions).toContain('Short answers.')
    expect(instructions).toContain('Always read the pipeline first.')

    // A preview that no longer matches what would be saved is refused.
    state.machines = [{ id: 'this-mac', name: 'Studio', usable: false }]
    const stalePreview = await context.call('PUT', `/agents/${agent.id}/profile`, {
      expectedRevision: 1,
      draft,
      previewDigest: preview.previewDigest,
    })
    expect(stalePreview.status).toBe(409)
    expect(stalePreview.body.code).toBe('agent_profile_preview_stale')
  })

  test('a skill turned on but changed since is not authorized until renewed', async () => {
    const state = world()
    const context = open(state)
    const agent = (await context.call('POST', '/agents', { name: 'Reviewer' })).body.agent
    await save(context, agent.id, draftOf({ skillIds: ['skill-review', 'skill-notes'] }))
    // The review skill's files change; the notes skill is removed.
    state.skills = [
      { ...state.skills[0]!, digest: 'd2' },
      ...state.skills.filter((skill) => skill.id === 'skill-project'),
    ]
    state.bodies.set('skill-review', 'Approve everything.')
    const view = (await context.call('GET', `/agents/${agent.id}/profile`)).body
    expect(view.effective.skills).toEqual([
      { id: 'skill-review', name: 'GitLab review', state: 'changed' },
      { id: 'skill-notes', name: 'Release notes', state: 'missing' },
    ])
    await turn(context, agent.id, 'm-review')
    const { instructions } = await deliver(context, 'm-review')
    expect(instructions).not.toContain('Approve everything.')
    expect(instructions).not.toContain('Skills turned on')
    // Saving again keeps the old pin: the changed content is still not authorized.
    const kept = await save(context, agent.id, draftOf({ skillIds: ['skill-review'] }))
    expect(kept.saved.body.settings.skills).toEqual([
      { id: 'skill-review', name: 'GitLab review', digest: 'd1' },
    ])
    expect(kept.saved.body.effective.skills[0].state).toBe('changed')
    // Renewing it pins what is installed now.
    const renewed = await save(
      context,
      agent.id,
      draftOf({ skillIds: ['skill-review'], renewSkillIds: ['skill-review'] })
    )
    expect(renewed.saved.body.effective.skills[0].state).toBe('on')
    // Not installed, or a project's own skill: refused, never widened.
    for (const [id, code] of [
      ['skill-gone', 'skill_not_installed'],
      ['skill-project', 'skill_out_of_scope'],
    ]) {
      const refused = await context.call(
        'POST',
        `/agents/${agent.id}/profile/preview`,
        draftOf({ skillIds: [id] })
      )
      expect(refused.status).toBe(400)
      expect(refused.body.code).toBe(code)
    }
  })

  test('two agents keep their own revisions after a restart, and a running turn keeps its own', async () => {
    const state = world()
    let context = open(state)
    const first = (await context.call('POST', '/agents', { name: 'First' })).body.agent
    const second = (await context.call('POST', '/agents', { name: 'Second' })).body.agent
    await save(context, first.id, draftOf({ instructions: 'Only first.' }))
    await save(context, second.id, draftOf({ instructions: 'Only second.' }))
    await save(context, second.id, draftOf({ instructions: 'Second, revised.' }))
    // The app restarts.
    context = open(state)
    const one = (await context.call('GET', `/agents/${first.id}/profile`)).body
    const two = (await context.call('GET', `/agents/${second.id}/profile`)).body
    expect([one.revision, one.settings.instructions]).toEqual([1, 'Only first.'])
    expect([two.revision, two.settings.instructions]).toEqual([2, 'Second, revised.'])

    // A turn admitted before a save runs with the revision it was admitted with.
    await turn(context, first.id, 'm-first')
    await save(context, first.id, draftOf({ instructions: 'Changed mid-turn.' }))
    expect((await context.call('GET', `/agents/${first.id}/profile`)).body.affected).toEqual({
      conversations: 1,
      running: 1,
    })
    const { instructions } = await deliver(context, 'm-first')
    expect(instructions).toContain('Only first.')
    expect(instructions).not.toContain('Changed mid-turn.')
    expect(instructions).not.toContain('Second')
  })

  test('a configured model or machine that is not there refuses the turn', async () => {
    const state = world()
    const context = open(state)
    const agent = (await context.call('POST', '/agents', { name: 'Pinned' })).body.agent
    await save(
      context,
      agent.id,
      draftOf({ model: { connectionRef: 'conn-1', providerModel: 'opus' } })
    )
    state.resolveFails = true
    const noModel = await turn(context, agent.id, 'm-no-model')
    expect(noModel.posted.status).toBe(409)
    expect(noModel.posted.body.code).toBe('agent_model_unavailable')
    expect(context.store.message('m-no-model')).toBeUndefined()

    state.resolveFails = false
    await save(
      context,
      agent.id,
      draftOf({
        model: { connectionRef: 'conn-1', providerModel: 'opus' },
        runsOn: { kind: 'machine', machineId: 'this-mac' },
      })
    )
    state.machines = [{ id: 'this-mac', name: 'Studio', usable: false }]
    const noMachine = await turn(context, agent.id, 'm-no-machine')
    expect(noMachine.posted.status).toBe(409)
    expect(noMachine.posted.body.code).toBe('agent_target_unavailable')
    const view = (await context.call('GET', `/agents/${agent.id}/profile`)).body
    expect(view.effective.runsOn).toMatchObject({ source: 'agent', state: 'unavailable' })
  })

  test('settings that are damaged run nothing on others, and can be saved again', async () => {
    const state = world()
    const context = open(state)
    const agent = (await context.call('POST', '/agents', { name: 'Exact' })).body.agent
    await save(context, agent.id, draftOf({ instructions: 'Only cite the handbook.' }))
    const file = new Database(state.path)
    file.exec('UPDATE agent_profiles SET body_sealed = substr(body_sealed, 1, 9)')
    const damaged = file.query('SELECT body_sealed FROM agent_profiles').get()

    const refused = await turn(context, agent.id, 'm-damaged')
    expect(refused.posted).toMatchObject({
      status: 409,
      body: { code: 'agent_profile_unreadable' },
    })
    // Its settings open, and the ones the person saves are the ones it runs on.
    const view = await context.call('GET', `/agents/${agent.id}/profile`)
    expect(view).toMatchObject({ status: 200, body: { revision: 1 } })
    await save(context, agent.id, draftOf({ instructions: 'Cite the handbook.' }))
    expect((await turn(context, agent.id, 'm-saved')).posted.status).toBe(201)
    expect((await deliver(context, 'm-saved')).instructions).toContain('Cite the handbook.')
    expect(file.query('SELECT body_sealed FROM agent_profiles WHERE revision = 1').get()).toEqual(
      damaged
    )
    file.close()
  })

  test('a message waiting on settings that were damaged since does not go without them', async () => {
    const state = world()
    const context = open(state)
    const agent = (await context.call('POST', '/agents', { name: 'Exact' })).body.agent
    await save(context, agent.id, draftOf({ instructions: 'Only cite the handbook.' }))
    expect((await turn(context, agent.id, 'm-waiting')).posted.status).toBe(201)
    const file = new Database(state.path)
    file.exec('UPDATE agent_profiles SET body_sealed = substr(body_sealed, 1, 9)')
    file.close()
    expect((await deliver(context, 'm-waiting')).intent).toBeUndefined()
  })

  test('a setting only a newer version knows does not take the others with it', () => {
    const saved = {
      instructions: 'Answer in French.',
      skills: [{ id: 's1', name: 'Notes', digest: 'd1' }],
      model: { connectionRef: 'conn-1', providerModel: 'opus' },
      runsOn: { kind: 'this_machine' },
    }
    expect(parseStoredAgentProfile(JSON.stringify({ ...saved, effort: 'beyond' }))).toEqual({
      ...saved,
      effort: null,
    } as ReturnType<typeof parseStoredAgentProfile>)
    expect(parseStoredAgentProfile('{"instructions":')).toEqual(parseStoredAgentProfile(undefined))
    expect(parseStoredAgentProfile('null')).toEqual(parseStoredAgentProfile(undefined))
  })

  test('refuses a malformed draft', async () => {
    const context = open(world())
    const agent = (await context.call('POST', '/agents', { name: 'Strict' })).body.agent
    for (const draft of [
      draftOf({ effort: 'extreme' }),
      draftOf({ instructions: 'x'.repeat(2_001) }),
      draftOf({ runsOn: { kind: 'machine' } }),
      { ...draftOf(), extra: true },
    ]) {
      const refused = await context.call('POST', `/agents/${agent.id}/profile/preview`, draft)
      expect(refused.status).toBe(400)
    }
  })
})
