// Route-level cancellation for group lead admissions (#1244 with canonical #1232 group authority).
//
// The cancel route handler runs with a real Request, a real temporary-session cookie resolved from a database
// row, and the real application database. Only the TanStack router wrappers are stubbed (their module scope
// cannot initialize under bun), and the external CP runtime adapter is a stub that counts calls. No model is
// called, and every fixture is a synthetic workspace, agent and session. Nothing changes production code,
// permissions, grants or deployments.

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { eq } from 'drizzle-orm'

mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  getCookie: () => undefined,
  setCookie: () => undefined,
  deleteCookie: () => undefined,
  setResponseStatus: () => undefined,
  getHeader: () => undefined,
}))

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  createRootRoute: () => (options: unknown) => ({ options }),
  createRouter: () => ({}),
  RouterProvider: () => null,
  Link: () => null,
  Outlet: () => null,
  useNavigate: () => () => undefined,
  useParams: () => ({}),
}))

// The external runtime adapter is the only fake. It records cancels/target reads and echoes the stored binding.
// Child-target cases qualify real product route/DB authority only, not native/provider execution.
let childTargetReads = 0
let childReadHook: (() => Promise<void>) | undefined
const adapterCalls: string[] = []
const bound = { current: null as null | Record<string, string> }
const adapter = {
  async childTarget(_input: unknown, dispatchId: string, delegationId: string) {
    childTargetReads++
    await childReadHook?.()
    return {
      ...bound.current,
      schemaVersion: 'pi-lead-dispatch/v1',
      dispatchId,
      child: {
        delegationId,
        childExecutionId: `exe_${'1'.repeat(26)}`,
        childAttemptId: `att_${'1'.repeat(26)}`,
      },
      target: {
        source: 'control_plane_reported',
        runtimeConnectionId: `rtc_${'1'.repeat(26)}`,
        nativeSessionId: `ses_${'1'.repeat(26)}`,
        nativeTaskId: `tsk_${'1'.repeat(26)}`,
        nativeState: 'running',
        observedAt: '2026-10-25T00:00:00Z',
      },
    }
  },
  async cancel(_input: unknown, dispatchId: string) {
    adapterCalls.push('cancel')
    const b = bound.current!
    return {
      attemptId: b.attemptId,
      dispatchId,
      executionId: b.executionId,
      intentId: b.intentId,
      runtimeSessionId: b.runtimeSessionId,
      schemaVersion: 'pi-lead-dispatch/v1',
      state: 'cancelling',
      status: { observedAt: new Date().toISOString() },
    }
  },
  async childCancel(_input: unknown, dispatchId: string, delegationId: string) {
    adapterCalls.push('child-cancel')
    return {
      ...bound.current,
      schemaVersion: 'pi-lead-dispatch/v1',
      dispatchId,
      child: {
        delegationId,
        childExecutionId: `exe_${'1'.repeat(26)}`,
        childAttemptId: `att_${'1'.repeat(26)}`,
        role: 'researcher',
        state: 'running',
        awaitingInput: false,
        stopRequested: true,
        acceptedAt: '2026-10-25T00:00:00Z',
        updatedAt: '2026-10-25T00:01:00Z',
        revision: 2,
      },
      attributed: true,
    }
  },
  async status() {
    adapterCalls.push('status')
    throw new Error('status is not part of this cancellation route test')
  },
  async progress() {
    adapterCalls.push('progress')
    throw new Error('progress is not part of this cancellation route test')
  },
  async dispatch() {
    adapterCalls.push('dispatch')
    throw new Error('dispatch must not run in a cancellation route test')
  },
  async prepare() {
    adapterCalls.push('prepare')
    throw new Error('prepare must not run in a cancellation route test')
  },
}

mock.module('../../src/server/lead-turn-composition', () => ({
  createConfiguredLeadTurnDependencies: async () => ({ adapter }),
}))

const databaseUrl = process.env.DATABASE_URL

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>
type RouteModule = {
  Route: { options: { server: { handlers: { POST?: Handler; GET?: Handler } } } }
}
type Who = { cookie: string; principal: { kind: 'user'; userId: string } }

const hex32 = () => crypto.randomUUID().replaceAll('-', '')
const crockford = () => hex32().slice(0, 26).toUpperCase()

// Each case issues dozens of sequential round-trips, so it gets an explicit 30s ceiling instead of the
// 5s file-direct default (same convention as group-channels). Assertions are unchanged.
function T(name: string, fn: () => Promise<void>) {
  test(name, fn, 30_000)
}

describe.skipIf(!databaseUrl)('group lead cancellation through the real route handler', () => {
  let db: any
  let closeConnection: () => Promise<void>
  let schema: any
  let temporary: any
  let cancelRoute: RouteModule
  let childrenRoute: RouteModule
  let childCancelRoute: RouteModule

  beforeAll(async () => {
    schema = await import('@adea-ai/db')
    temporary = await import('../../src/server/temporary-session')
    const connection = schema.createDatabase(databaseUrl!)
    db = connection.db
    closeConnection = connection.close
    cancelRoute =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/lead-turns/$intentId/cancel')) as RouteModule
    childrenRoute =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/lead-turns/$intentId/children')) as RouteModule
    childCancelRoute =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/lead-turns/$intentId/child-cancel')) as RouteModule
  })
  afterAll(async () => closeConnection())

  async function session(): Promise<Who> {
    const credential = temporary.createTemporaryCredential()
    const digest = await temporary.digestTemporaryCredential(credential)
    const created = await schema.createTemporaryUserSession(db, {
      credentialDigest: digest,
      expiresAt: new Date(Date.now() + 600_000),
    })
    return {
      cookie: `${temporary.TEMPORARY_SESSION_COOKIE}=${credential}`,
      principal: created.principal,
    }
  }

  async function cancel(who: Who, workspaceId: string, intentId: string) {
    const request = new Request(
      `https://adea.invalid/api/v1/workspaces/${workspaceId}/lead-turns/${intentId}/cancel`,
      {
        method: 'POST',
        headers: { cookie: who.cookie, 'content-type': 'application/json' },
        body: '{}',
      }
    )
    const response = await cancelRoute.Route.options.server.handlers.POST!({
      request,
      params: { intentId, workspaceId },
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  /** Owner-owned workspace W with a real lead agent, a group with owner and admin audience, and an admitted lead. */
  async function groupAdmission(options: { archive?: boolean } = {}) {
    const owner = await session()
    const admin = await session()
    const { workspace } = await schema.createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Cancel route workspace',
      owner: owner.principal,
    })
    await schema.addWorkspaceMembership(db, workspace.id, admin.principal, 'admin')
    const lead = await schema.ensureWorkspaceLead(db, workspace.id, owner.principal)
    const channelId = crypto.randomUUID()
    const issuedAt = new Date(Date.now() - 60_000).toISOString()
    const person = (participant: { kind: 'user'; userId: string }, index: number) => ({
      expiresAt: null,
      grantId: `gra_person_${index}`,
      groupId: channelId,
      issuedAt,
      participant,
      revision: 1,
      revokedAt: null,
    })
    await schema.createGroupChannelWithGrants(db, workspace.id, owner.principal, {
      candidates: schema.groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [person(owner.principal, 0), person(admin.principal, 1)],
        enlistmentGrants: [
          {
            agent: { agentId: lead.id, workspaceId: workspace.id },
            expiresAt: null,
            grantId: 'gra_lead',
            groupId: channelId,
            issuedAt,
            revision: 1,
            revokedAt: null,
          },
        ],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: issuedAt,
      title: 'Group',
    })
    const posted = await schema.postGroupChannelMessage(
      db,
      workspace.id,
      channelId,
      owner.principal,
      owner.principal,
      {
        lead: { bodyText: 'run it', idempotencyKey: crypto.randomUUID(), mentions: [] },
        mode: 'lead',
      },
      { now: issuedAt }
    )
    const intentId = posted.leadTurn.intentId as string
    const [canonical] = await db
      .select({ controlPlaneWorkspaceId: schema.workspaces.controlPlaneWorkspaceId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspace.id))
    const selection = {
      attemptId: `att_${crockford()}`,
      executionId: `exe_${crockford()}`,
      expiresAt: '2027-01-01T00:00:00.000Z',
      intentId,
      preparationRef: `prep_${'d'.repeat(32)}`,
      selectionRef: `msel_${'d'.repeat(32)}`,
      selectionRevision: 1,
      workspaceId: canonical!.controlPlaneWorkspaceId,
    }
    const dispatchId = `dispatch_${hex32()}`
    const runtimeSessionId = `ses_${crockford()}`
    await schema.prepareLeadTurnRuntime(db, workspace.id, intentId, owner.principal, selection)
    await schema.markLeadTurnDispatchPending(db, workspace.id, intentId, owner.principal, selection)
    await schema.observeLeadTurnRuntime(db, workspace.id, intentId, owner.principal, {
      attemptId: selection.attemptId,
      dispatchId,
      executionId: selection.executionId,
      intentId,
      observedAt: issuedAt,
      runtimeSessionId,
      state: 'running',
    })
    bound.current = {
      attemptId: selection.attemptId,
      executionId: selection.executionId,
      intentId,
      runtimeSessionId,
    }
    if (options.archive) await archiveGroup({ channelId, owner, workspace })
    const outsider = await session()
    await schema.createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Foreign workspace',
      owner: outsider.principal,
    })
    return { admin, channelId, intentId, outsider, owner, workspace }
  }

  async function directAdmission() {
    const owner = await session()
    const { workspace } = await schema.createWorkspaceWithOwner(db, {
      owner: owner.principal,
      name: 'Direct lead target read',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await schema.ensureWorkspaceLead(db, workspace.id, owner.principal)
    const topic = await schema.createDirectAgentTopic(db, workspace.id, lead.id, owner.principal, {
      title: 'Direct native target',
      idempotencyKey: crypto.randomUUID(),
    })
    const posted = await schema.createLeadTurn(db, workspace.id, topic.id, owner.principal, {
      bodyText: 'Inspect one child target',
      idempotencyKey: crypto.randomUUID(),
    })
    const intentId = posted.leadTurn.intentId as string
    const [canonical] = await db
      .select({ controlPlaneWorkspaceId: schema.workspaces.controlPlaneWorkspaceId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspace.id))
    const selection = {
      attemptId: `att_${crockford()}`,
      executionId: `exe_${crockford()}`,
      expiresAt: '2027-01-01T00:00:00.000Z',
      intentId,
      preparationRef: `prep_${'d'.repeat(32)}`,
      selectionRef: `msel_${'d'.repeat(32)}`,
      selectionRevision: 1,
      workspaceId: canonical!.controlPlaneWorkspaceId,
    }
    await schema.prepareLeadTurnRuntime(db, workspace.id, intentId, owner.principal, selection)
    await schema.markLeadTurnDispatchPending(db, workspace.id, intentId, owner.principal, selection)
    const runtimeSessionId = `ses_${crockford()}`
    await schema.observeLeadTurnRuntime(db, workspace.id, intentId, owner.principal, {
      attemptId: selection.attemptId,
      dispatchId: `dispatch_${hex32()}`,
      executionId: selection.executionId,
      intentId,
      observedAt: new Date().toISOString(),
      runtimeSessionId,
      state: 'running',
    })
    bound.current = {
      attemptId: selection.attemptId,
      executionId: selection.executionId,
      intentId,
      runtimeSessionId,
    }
    const outsider = await session()
    return {
      owner,
      outsider,
      workspace,
      channelId: topic.id,
      intentId,
      messageId: posted.message.id as string,
    }
  }

  async function childTarget(who: Who, workspaceId: string, intentId: string, suffix?: string) {
    const query = suffix ?? `targetDelegationId=dlg_${'1'.repeat(26)}`
    const request = new Request(
      `https://adea.invalid/api/v1/workspaces/${workspaceId}/lead-turns/${intentId}/children?${query}`,
      {
        headers: { cookie: who.cookie },
      }
    )
    const response = await childrenRoute.Route.options.server.handlers.GET!({
      request,
      params: { workspaceId, intentId },
    })
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Record<string, any>,
    }
  }

  async function cancelChild(who: Who, workspaceId: string, intentId: string, body: string) {
    const request = new Request(
      `https://adea.invalid/api/v1/workspaces/${workspaceId}/lead-turns/${intentId}/child-cancel`,
      {
        method: 'POST',
        headers: { cookie: who.cookie, 'content-type': 'application/json' },
        body,
      }
    )
    const response = await childCancelRoute.Route.options.server.handlers.POST!({
      request,
      params: { intentId, workspaceId },
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  async function cancelRequestedAt(intentId: string) {
    const [row] = await db
      .select({ at: schema.leadTurnRuntime.cancelRequestedAt })
      .from(schema.leadTurnRuntime)
      .where(eq(schema.leadTurnRuntime.intentId, intentId))
    return row?.at ?? null
  }

  async function archiveGroup(group: { channelId: string; owner: Who; workspace: { id: string } }) {
    const [channel] = await db
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, group.channelId))
    await schema.archiveChannel(
      db,
      group.workspace.id,
      group.channelId,
      group.owner.principal,
      channel!.version
    )
  }

  T(
    'the claim holder cancels through the route, a repeat converges, and other principals are refused without an adapter call',
    async () => {
      const f = await groupAdmission()
      const callsBefore = adapterCalls.length

      const first = await cancel(f.owner, f.workspace.id, f.intentId)
      expect(first.status).toBe(200)
      expect(first.body.leadTurn?.state).toBe('cancelling')
      expect(adapterCalls.length).toBe(callsBefore + 1)
      const recorded = await cancelRequestedAt(f.intentId)
      expect(recorded).not.toBeNull()

      const repeat = await cancel(f.owner, f.workspace.id, f.intentId)
      expect(repeat.status).toBe(200)
      expect(await cancelRequestedAt(f.intentId)).toEqual(recorded)

      const callsAfterOwner = adapterCalls.length
      const admin = await cancel(f.admin, f.workspace.id, f.intentId)
      expect(admin.status).toBe(404)
      expect(admin.body.code).toBe('workspace_unavailable')
      const outsider = await cancel(f.outsider, f.workspace.id, f.intentId)
      expect(outsider.status).toBe(404)
      expect(adapterCalls.length).toBe(callsAfterOwner)
    }
  )

  T(
    'the claim holder cancels one child job; the lead stays running and other principals are refused',
    async () => {
      const f = await groupAdmission()
      const delegationId = `dlg_${'2'.repeat(26)}`
      const body = JSON.stringify({ delegationId })
      const callsBefore = adapterCalls.length

      const owner = await cancelChild(f.owner, f.workspace.id, f.intentId, body)
      expect(owner.status).toBe(200)
      expect(owner.body.childCancel).toMatchObject({
        availability: 'available',
        attributed: true,
        child: { delegationId, stopRequested: true },
      })
      expect(owner.body.leadTurn?.state).toBe('running')
      expect(adapterCalls.slice(callsBefore)).toEqual(['child-cancel'])
      // The lead turn's own cancellation was never requested.
      expect(await cancelRequestedAt(f.intentId)).toBeNull()

      const callsAfterOwner = adapterCalls.length
      for (const who of [f.admin, f.outsider]) {
        const refused = await cancelChild(who, f.workspace.id, f.intentId, body)
        expect(refused.status).toBe(404)
      }
      for (const invalid of [
        '{}',
        '{"delegationId":"dlg_bad"}',
        `{"delegationId":"${delegationId}","x":1}`,
      ]) {
        const rejected = await cancelChild(f.owner, f.workspace.id, f.intentId, invalid)
        expect(rejected.status).toBe(400)
      }
      await archiveGroup({ channelId: f.channelId, owner: f.owner, workspace: f.workspace })
      expect((await cancelChild(f.owner, f.workspace.id, f.intentId, body)).status).toBe(404)
      expect(adapterCalls.length).toBe(callsAfterOwner)
    }
  )

  T(
    'an archived group admission is refused at the route, and the adapter is not called',
    async () => {
      const f = await groupAdmission({ archive: true })
      const callsBefore = adapterCalls.length
      const refused = await cancel(f.owner, f.workspace.id, f.intentId)
      expect(refused.status).toBe(404)
      expect(refused.body.code).toBe('workspace_unavailable')
      expect(adapterCalls.length).toBe(callsBefore)
      expect(await cancelRequestedAt(f.intentId)).toBeNull()
    }
  )

  T(
    'an archived group refuses a repeat cancel after an earlier active cancel, and the adapter is not called again',
    async () => {
      const f = await groupAdmission()
      const first = await cancel(f.owner, f.workspace.id, f.intentId)
      expect(first.status).toBe(200)
      const recorded = await cancelRequestedAt(f.intentId)
      expect(recorded).not.toBeNull()
      await archiveGroup({ channelId: f.channelId, owner: f.owner, workspace: f.workspace })
      const callsBefore = adapterCalls.length
      const refused = await cancel(f.owner, f.workspace.id, f.intentId)
      expect(refused.status).toBe(404)
      expect(refused.body.code).toBe('workspace_unavailable')
      expect(adapterCalls.length).toBe(callsBefore)
      expect(await cancelRequestedAt(f.intentId)).toEqual(recorded)
    }
  )

  T(
    'selected-child read uses real route authority and never changes the canonical runtime receipt',
    async () => {
      const f = await directAdmission()
      const before = await db
        .select()
        .from(schema.leadTurnRuntime)
        .where(eq(schema.leadTurnRuntime.intentId, f.intentId))
      const callsBefore = adapterCalls.length
      const readsBefore = childTargetReads
      const result = await childTarget(f.owner, f.workspace.id, f.intentId)
      expect(result.status).toBe(200)
      expect(result.headers.get('cache-control')).toBe('private, no-store')
      expect(result.body.childTarget).toMatchObject({
        availability: 'available',
        delegationId: `dlg_${'1'.repeat(26)}`,
        target: { source: 'control_plane_reported', nativeState: 'running' },
      })
      expect(result.body.childTarget.target).not.toHaveProperty('observedGeneration')
      expect(childTargetReads).toBe(readsBefore + 1)
      expect(adapterCalls).toHaveLength(callsBefore)
      expect(
        await db
          .select()
          .from(schema.leadTurnRuntime)
          .where(eq(schema.leadTurnRuntime.intentId, f.intentId))
      ).toEqual(before)
      const duplicate = await childTarget(
        f.owner,
        f.workspace.id,
        f.intentId,
        `targetDelegationId=dlg_${'1'.repeat(26)}&targetDelegationId=dlg_${'1'.repeat(26)}`
      )
      expect(duplicate.status).toBe(400)
      expect((await childTarget(f.outsider, f.workspace.id, f.intentId)).status).toBe(404)
      expect(childTargetReads).toBe(readsBefore + 1)
    }
  )

  T(
    'canonical message removal during the awaited child read returns no native metadata',
    async () => {
      const f = await directAdmission()
      const callsBefore = adapterCalls.length
      const readsBefore = childTargetReads
      childReadHook = async () => {
        const [message] = await db
          .select({ version: schema.messages.version })
          .from(schema.messages)
          .where(eq(schema.messages.id, f.messageId))
        await schema.deleteMessage(
          db,
          f.workspace.id,
          f.messageId,
          f.owner.principal,
          message!.version
        )
      }
      try {
        const result = await childTarget(f.owner, f.workspace.id, f.intentId)
        expect(result.status).toBe(404)
        expect(result.body.code).toBe('workspace_unavailable')
        expect(result.body).not.toHaveProperty('childTarget')
        expect(childTargetReads).toBe(readsBefore + 1)
        expect(adapterCalls).toHaveLength(callsBefore)
        expect(await cancelRequestedAt(f.intentId)).toBeNull()
      } finally {
        childReadHook = undefined
      }
    }
  )
  T('group cancellation authority does not broaden direct-only child read authority', async () => {
    const f = await groupAdmission()
    const readsBefore = childTargetReads
    expect((await childTarget(f.owner, f.workspace.id, f.intentId)).status).toBe(404)
    expect(childTargetReads).toBe(readsBefore)
    expect(await cancelRequestedAt(f.intentId)).toBeNull()
  })
})
