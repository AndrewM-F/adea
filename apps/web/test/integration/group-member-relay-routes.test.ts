// The group-scoped way onto the device relay (adea-ai/adea#388): a plain member admitted to a group
// carries on their own turn on their own machine. Only owners and admins may ask a group's agents
// today, so the member here asked as an admin and was made a member since. Through the production routes:
// the lead turn's handover (`relay-intent`), a recorded step (`relay/<step>`), the sealed-envelope
// relay to a machine, and the machine list and pairing challenge. The member reaches only their own
// group turn on their own machine; never another person's machine, a direct conversation, a group
// they are not admitted to, or anything once their admission is revoked. A machine a member paired
// serves only that member.
//
// Two seams are injected: the signed-in person (`resolveWorkspacePrincipal`) and the attestation of
// the machine's signed answers (`attestedLeadAnswers`, covered by lead-turn-relay.test.ts). The
// database, authorization, the group admission, the lead runtime and the routes are production
// code. Runs only with an isolated DATABASE_URL:
//
//   DATABASE_URL=... bun test --conditions=react-server \
//     apps/web/test/integration/group-member-relay-routes.test.ts
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import {
  addressGroupTurn,
  addWorkspaceMembership,
  createDatabase,
  createDirectAgentTopic,
  createGroupChannelWithGrants,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  groupCreationCandidatesFromGrants,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  postGroupChannelMessage,
  prepareLeadTurnRuntime,
  revokeGroupGrant,
  runtimeNodes,
  workspaceMemberships,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import * as relay from '../../src/server/lead-turn-relay'
import { sealedMessage } from '../fixtures/sealed-body'

const url = process.env.DATABASE_URL
let signedIn: string | null = null
/** The machine the injected attestation says signed the answers. */
let attestedDevice = ''

// The file-route factory has no Start runtime in Bun; the route's own handlers run unchanged.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async () =>
      signedIn
        ? {
            clearTemporaryCredential: false,
            principal: { kind: 'user', userId: signedIn },
            sessionRotated: false,
            temporary: false,
          }
        : null,
  }))
)
mock.module(
  '../../src/server/lead-turn-relay',
  withNativeAuthorityPorts(() => ({
    ...relay,
    attestedLeadAnswers: async (input: { answers: unknown }) => ({
      deviceId: attestedDevice,
      answers: new Map(
        (input.answers as { operation: string; status: number; body: unknown }[]).map((answer) => [
          answer.operation,
          { status: answer.status, body: answer.body },
        ])
      ),
      evidence: new Map(),
    }),
  }))
)

const { handleLeadTurnRelay, handlePiDeviceRelayEnvelope, handlePiDeviceRelayLeadIntent } =
  await import('../../src/server/pi-device-relay-routes')
const { withRequestScope } = await import('../../src/server/request-scope')
const runtimeNodesRoute = (
  await import('../../src/start/routes/api/v1/workspaces/$workspaceId/runtime-nodes/index')
).Route as unknown as {
  options: {
    server: {
      handlers: Record<
        'GET' | 'POST',
        (input: { request: Request; params: { workspaceId: string } }) => Promise<Response>
      >
    }
  }
}

/** The relay object: every envelope is kept for its offline machine, and the principal noted. */
const relayed: string[] = []
const namespace = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (input: Request | string, init?: RequestInit) => {
      const request = typeof input === 'string' ? new Request(input, init) : input
      if (new URL(request.url).pathname.endsWith('/envelope')) {
        relayed.push(request.headers.get('x-pi-relay-principal') ?? '')
        return Response.json(
          { expiresAt: new Date(Date.now() + 60_000).toISOString() },
          {
            status: 202,
          }
        )
      }
      return new Response('', { status: 404 })
    },
  }),
}

const ISSUED = '2026-10-01T00:00:00.000Z'
const token = () =>
  crypto
    .randomUUID()
    .replaceAll('-', '')
    .slice(0, 26)
    .toUpperCase()
    .replace(/[ILOU]/g, '0')
const envelope = (data: unknown) => ({
  contractVersion: { major: 1, minor: 0 },
  requestId: `req_${'0'.repeat(26)}`,
  correlation: { traceId: 'trc_01JABCDEF0123456789ABCDEFH' },
  data,
})

describe.skipIf(!url)('a group member’s turn on the device relay', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(url!)
  })
  afterAll(() => connection.close())

  const user = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).principal

  async function fixture() {
    const owner = await user()
    const member = await user()
    const outsider = await user()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Group relay',
      owner,
      idempotencyKey: crypto.randomUUID(),
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    await addWorkspaceMembership(connection.db, workspace.id, outsider, 'member')
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    const [canonical] = await connection.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspace.id))
    const channelId = crypto.randomUUID()
    const audience = (participant: UserPrincipalRef, grantId: string) => ({
      expiresAt: null,
      grantId,
      groupId: channelId,
      issuedAt: ISSUED,
      participant,
      revision: 1,
      revokedAt: null,
    })
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [audience(owner, 'gra_owner'), audience(member, 'gra_member')],
        enlistmentGrants: [
          {
            agent: { agentId: lead.id, workspaceId: workspace.id },
            expiresAt: null,
            grantId: 'gra_lead',
            groupId: channelId,
            issuedAt: ISSUED,
            revision: 1,
            revokedAt: null,
          },
        ],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: new Date().toISOString(),
      title: 'Group',
    })
    /** A machine of the workspace, paired by `owner`. */
    const machine = async (ownerUser: UserPrincipalRef) => {
      const [node] = await connection.db
        .insert(runtimeNodes)
        .values({
          controlPlaneRuntimeNodeRefId: `rnr_${token()}`,
          displayName: 'Machine',
          kind: 'local_device',
          ownerUserId: ownerUser.userId,
          platform: 'linux',
          softwareVersion: '1.0.0',
          workspaceId: workspace.id,
        })
        .returning()
      return node!
    }
    /** The person's own turn for the group's lead, from their own message; a member asked as an admin. */
    const ask = async (asker: UserPrincipalRef) => {
      if (asker === member) await setRole(member, 'admin')
      const posted = await postGroupChannelMessage(
        connection.db,
        workspace.id,
        channelId,
        asker,
        asker,
        {
          // A message that asks an agent carries its prompt sealed for the machine.
          message: {
            ...sealedMessage('lead, please answer', 'prompt'),
            idempotencyKey: crypto.randomUUID(),
          },
          mode: 'direct',
        }
      )
      const asked = await addressGroupTurn(connection.db, workspace.id, channelId, asker, {
        agentId: lead.id,
        dispatchRevision: 1,
        triggerMessageId: posted.id,
      })
      if (asker === member) await setRole(member, 'member')
      return asked.turn.leadTurnIntentId!
    }
    const revokeMember = () =>
      revokeGroupGrant(connection.db, workspace.id, channelId, owner, {
        grantId: 'gra_member',
        kind: 'audience',
        revokedAt: new Date().toISOString(),
      })
    const setRole = (person: UserPrincipalRef, role: 'admin' | 'member') =>
      connection.db
        .update(workspaceMemberships)
        .set({ role })
        .where(
          and(
            eq(workspaceMemberships.workspaceId, workspace.id),
            eq(workspaceMemberships.userId, person.userId)
          )
        )
    const handover = async (person: UserPrincipalRef, intentId: string) => {
      signedIn = person.userId
      const response = await withRequestScope(() =>
        handlePiDeviceRelayLeadIntent(
          new Request(
            `https://adea.test/api/v1/workspaces/${workspace.id}/lead-turns/${intentId}/relay-intent`
          ),
          { workspaceId: workspace.id, intentId },
          { namespace }
        )
      )
      return response.status
    }
    const step = async (
      person: UserPrincipalRef,
      intentId: string,
      name: string,
      answers: unknown[],
      device: string
    ) => {
      signedIn = person.userId
      attestedDevice = device
      const response = await withRequestScope(() =>
        handleLeadTurnRelay(
          new Request(
            `https://adea.test/api/v1/workspaces/${workspace.id}/lead-turns/${intentId}/relay/${name}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ answers }),
            }
          ),
          { workspaceId: workspace.id, intentId, step: name },
          { namespace }
        )
      )
      return { status: response.status, body: (await response.json()) as Record<string, any> }
    }
    const send = async (
      person: UserPrincipalRef,
      node: { id: string; controlPlaneRuntimeNodeRefId: string }
    ) => {
      signedIn = person.userId
      relayed.length = 0
      const response = await withRequestScope(() =>
        handlePiDeviceRelayEnvelope(
          new Request(
            `https://adea.test/api/v1/workspaces/${workspace.id}/runtime-nodes/${node.id}/relay`,
            {
              method: 'POST',
              body: JSON.stringify({
                workspaceId: canonical!.controlPlaneWorkspaceId,
                targetDeviceId: node.controlPlaneRuntimeNodeRefId,
                frame: 'sealed',
              }),
            }
          ),
          { workspaceId: workspace.id, runtimeNodeId: node.id },
          { namespace }
        )
      )
      return { status: response.status, relayed: [...relayed] }
    }
    /** Prepares, dispatches and starts the turn on `device`, as `actor`. */
    const running = async (actor: UserPrincipalRef, intentId: string, device: string) => {
      const id = token()
      const pin = {
        workspaceId: canonical!.controlPlaneWorkspaceId,
        intentId,
        executionId: `exe_${id}`,
        attemptId: `att_${id}`,
        selectionRef: `msel_${'a'.repeat(32)}`,
        selectionRevision: 1,
        preparationRef: `prep_${'b'.repeat(32)}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
      const binding = {
        schemaVersion: 'pi-lead-dispatch/v1' as const,
        intentId,
        dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
        executionId: pin.executionId,
        attemptId: pin.attemptId,
        runtimeSessionId: `ses_${id}`,
      }
      await prepareLeadTurnRuntime(connection.db, workspace.id, intentId, actor, pin, device)
      await markLeadTurnDispatchPending(connection.db, workspace.id, intentId, actor, pin)
      await observeLeadTurnRuntime(connection.db, workspace.id, intentId, actor, {
        ...binding,
        state: 'running',
        observedAt: new Date().toISOString(),
      })
      return {
        operation: 'pi-durable.lead.status',
        status: 200,
        body: envelope({
          ...binding,
          state: 'running',
          status: {
            handle: {
              handleId: 'handle',
              attemptId: pin.attemptId,
              startedAt: new Date().toISOString(),
            },
            state: 'running',
            observedAt: new Date().toISOString(),
          },
        }),
      }
    }
    const listMachines = async (person: UserPrincipalRef) => {
      signedIn = person.userId
      const response = await withRequestScope(() =>
        runtimeNodesRoute.options.server.handlers.GET({
          request: new Request(`https://adea.test/api/v1/workspaces/${workspace.id}/runtime-nodes`),
          params: { workspaceId: workspace.id },
        })
      )
      if (response.status !== 200) return { status: response.status, ids: [] as string[] }
      const { nodes } = (await response.json()) as { nodes: { id: string }[] }
      return { status: 200, ids: nodes.map((node) => node.id) }
    }
    const pairingChallenge = async (person: UserPrincipalRef) => {
      signedIn = person.userId
      const response = await withRequestScope(() =>
        runtimeNodesRoute.options.server.handlers.POST({
          request: new Request(
            `https://adea.test/api/v1/workspaces/${workspace.id}/runtime-nodes`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ kind: 'local_device' }),
            }
          ),
          params: { workspaceId: workspace.id },
        })
      )
      return response.status
    }
    return {
      workspace,
      owner,
      member,
      outsider,
      lead,
      ask,
      machine,
      revokeMember,
      setRole,
      handover,
      step,
      send,
      running,
      listMachines,
      pairingChallenge,
    }
  }

  test('a member’s own group turn is handed to them and recorded from their own machine', async () => {
    const f = await fixture()
    const mine = await f.machine(f.member)
    const intentId = await f.ask(f.member)
    expect(await f.handover(f.member, intentId)).toBe(200)
    // Somebody else, even the workspace's owner, is never handed the member's turn.
    expect(await f.handover(f.outsider, intentId)).toBe(404)
    const status = await f.running(f.member, intentId, mine.controlPlaneRuntimeNodeRefId)
    const recorded = await f.step(
      f.member,
      intentId,
      'status',
      [status],
      mine.controlPlaneRuntimeNodeRefId
    )
    expect(recorded.status).toBe(200)
    expect(recorded.body.leadTurn).toBeDefined()
    // The member's sealed command reaches their own machine, sent as them.
    expect(await f.send(f.member, mine)).toEqual({
      status: 202,
      relayed: [`user:${f.member.userId}`],
    })
  }, 60_000)

  test('a member never reaches another person’s machine', async () => {
    const f = await fixture()
    await f.machine(f.member)
    const owners = await f.machine(f.owner)
    const intentId = await f.ask(f.member)
    // A step a machine of somebody else signed is refused, typed, and nothing is recorded.
    const prepared = await f.step(
      f.member,
      intentId,
      'prepare',
      [],
      owners.controlPlaneRuntimeNodeRefId
    )
    expect(prepared).toEqual({ status: 409, body: { code: 'LEAD_TURN_MACHINE_NOT_PERMITTED' } })
    // A sealed command to the owner's machine never reaches the relay.
    expect(await f.send(f.member, owners)).toEqual({ status: 404, relayed: [] })
  }, 60_000)

  test('a machine a member paired serves only that member', async () => {
    const f = await fixture()
    const members = await f.machine(f.member)
    const owners = await f.machine(f.owner)
    // The owner reaches their own machine as before, never the member's.
    expect(await f.send(f.owner, owners)).toEqual({
      status: 202,
      relayed: [`user:${f.owner.userId}`],
    })
    expect(await f.send(f.owner, members)).toEqual({ status: 404, relayed: [] })
    // The member's machine list holds only their own machine; the owner's holds both.
    expect(await f.listMachines(f.member)).toEqual({ status: 200, ids: [members.id] })
    expect((await f.listMachines(f.owner)).ids.toSorted()).toEqual(
      [members.id, owners.id].toSorted()
    )
    // The owner's turn is never recorded from the member's machine.
    const intentId = await f.ask(f.owner)
    expect(
      await f.step(f.owner, intentId, 'prepare', [], members.controlPlaneRuntimeNodeRefId)
    ).toEqual({ status: 409, body: { code: 'LEAD_TURN_MACHINE_NOT_PERMITTED' } })
  }, 60_000)

  test('a member not admitted to any group gets nothing of the relay or the machines', async () => {
    const f = await fixture()
    const theirs = await f.machine(f.outsider)
    expect(await f.send(f.outsider, theirs)).toEqual({ status: 404, relayed: [] })
    expect(await f.listMachines(f.outsider)).toEqual({ status: 404, ids: [] })
    expect(await f.pairingChallenge(f.outsider)).toBe(404)
    // An admitted member may open a pairing challenge for a machine of their own.
    expect(await f.pairingChallenge(f.member)).toBe(200)
  }, 60_000)

  test('a revoked member is refused the turn, the steps and their machine', async () => {
    const f = await fixture()
    const mine = await f.machine(f.member)
    const intentId = await f.ask(f.member)
    await f.revokeMember()
    expect(await f.handover(f.member, intentId)).toBe(404)
    expect(
      (await f.step(f.member, intentId, 'prepare', [], mine.controlPlaneRuntimeNodeRefId)).status
    ).toBe(404)
    expect(await f.send(f.member, mine)).toEqual({ status: 404, relayed: [] })
    expect(await f.listMachines(f.member)).toEqual({ status: 404, ids: [] })
  }, 60_000)

  test('the group gate never opens a direct conversation', async () => {
    const f = await fixture()
    // The member could run turns as an admin; their direct turn stays theirs after demotion, but
    // the group-scoped gate does not reach it.
    await f.setRole(f.member, 'admin')
    const topic = await createDirectAgentTopic(connection.db, f.workspace.id, f.lead.id, f.member, {
      title: 'Lead DM',
      idempotencyKey: crypto.randomUUID(),
    })
    const direct = await createLeadTurn(connection.db, f.workspace.id, topic.id, f.member, {
      ...sealedMessage('Question', 'prompt'),
      idempotencyKey: crypto.randomUUID(),
    })
    const mine = await f.machine(f.member)
    expect(await f.handover(f.member, direct.leadTurn.intentId)).toBe(200)
    await f.setRole(f.member, 'member')
    expect(await f.handover(f.member, direct.leadTurn.intentId)).toBe(404)
    expect(
      (
        await f.step(
          f.member,
          direct.leadTurn.intentId,
          'prepare',
          [],
          mine.controlPlaneRuntimeNodeRefId
        )
      ).status
    ).toBe(404)
  }, 60_000)
})
