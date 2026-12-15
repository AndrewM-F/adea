// A dispatched lead run and a re-pin of the workspace lead (adea-ai/adea#260), through the route a
// session records the run's later status on: POST /v1/workspaces/:id/lead-turns/:intentId/relay/status.
// The lead is re-pinned while the run is in flight. The run must still record its status and publish
// its answer under the pin it was admitted with, while its intent is never handed to a machine
// again and a new turn takes the new pin.
//
// Two seams are injected: the signed-in member (`resolveWorkspacePrincipal`) and the attestation of
// the machine's signed answers (`attestedLeadAnswers`, covered by lead-turn-relay.test.ts). The
// database, authorization, the lead runtime, the SDK response schemas and the publication path are
// the production code. Runs only with an isolated DATABASE_URL:
//
//   DATABASE_URL=... bun test --conditions=react-server \
//     apps/web/test/integration/lead-turn-relay-repin-route.test.ts
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {
  changeAgentProfile,
  createDatabase,
  createDirectAgentTopic,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  markLeadTurnDispatchPending,
  messages,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import * as relay from '../../src/server/lead-turn-relay'
import { sealedMessage } from '../fixtures/sealed-body'

const url = process.env.DATABASE_URL
let signedIn: string | null = null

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
// The session relays the machine's answers as `{ operation, status, body }`; the signature check is
// its own suite's, so here every answer is the machine's.
mock.module(
  '../../src/server/lead-turn-relay',
  withNativeAuthorityPorts(() => ({
    ...relay,
    attestedLeadAnswers: async (input: { answers: unknown }) => ({
      deviceId: `rnr_${'2'.repeat(26)}`,
      answers: new Map(
        (input.answers as { operation: string; status: number; body: unknown }[]).map((answer) => [
          answer.operation,
          { status: answer.status, body: answer.body },
        ])
      ),
      evidence: new Map(
        (input.answers as { operation: string }[]).map((answer) => [
          answer.operation,
          { result: { fixtureAttested: true }, plaintext: 'fixture' },
        ])
      ),
    }),
  }))
)

const { handleLeadTurnRelay, handlePiDeviceRelayLeadIntent } =
  await import('../../src/server/pi-device-relay-routes')
const { withRequestScope } = await import('../../src/server/request-scope')

// The relay object answers no keyring; the attestation seam does not read it.
const namespace = {
  idFromName: (name: string) => name,
  get: () => ({ fetch: async () => new Response('', { status: 404 }) }),
}
const envelope = (data: unknown) => ({
  contractVersion: { major: 1, minor: 0 },
  requestId: `req_${'0'.repeat(26)}`,
  correlation: { traceId: 'trc_01JABCDEF0123456789ABCDEFH' },
  data,
})
const sealed = { ckv: 1, nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'YW5zd2Vy' }
const digest = `sha256:${createHash('sha256')
  .update(JSON.stringify({ ciphertext: sealed.ciphertext, ckv: sealed.ckv, nonce: sealed.nonce }))
  .digest('hex')}`

describe.skipIf(!url)(
  'a dispatched run after the lead is re-pinned, through the relay route',
  () => {
    let connection: DatabaseConnection
    beforeAll(() => {
      connection = createDatabase(url!)
    })
    afterAll(() => connection.close())

    async function fixture() {
      const owner = await createTemporaryUserSession(connection.db, {
        credentialDigest: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      const { workspace } = await createWorkspaceWithOwner(connection.db, {
        name: 'Re-pin during a run',
        owner: owner.principal,
        idempotencyKey: crypto.randomUUID(),
      })
      const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
      const topic = await createDirectAgentTopic(
        connection.db,
        workspace.id,
        lead.id,
        owner.principal,
        { title: 'Lead DM', idempotencyKey: crypto.randomUUID() }
      )
      const admit = () =>
        createLeadTurn(connection.db, workspace.id, topic.id, owner.principal, {
          ...sealedMessage('Question', 'prompt'),
          idempotencyKey: crypto.randomUUID(),
        })
      const admitted = await admit()
      const [canonical] = await connection.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspace.id))
      const token = crypto
        .randomUUID()
        .replaceAll('-', '')
        .slice(0, 26)
        .toUpperCase()
        .replace(/[ILOU]/g, '0')
      const pin = {
        workspaceId: canonical!.controlPlaneWorkspaceId,
        intentId: admitted.leadTurn.intentId,
        executionId: `exe_${token}`,
        attemptId: `att_${token}`,
        selectionRef: `msel_${'a'.repeat(32)}`,
        selectionRevision: 1,
        preparationRef: `prep_${'b'.repeat(32)}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
      const binding = {
        schemaVersion: 'pi-lead-dispatch/v1' as const,
        intentId: pin.intentId,
        dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
        executionId: pin.executionId,
        attemptId: pin.attemptId,
        runtimeSessionId: `ses_${token}`,
      }
      // The run is prepared, dispatched and running on the machine under the admitted pin.
      await prepareLeadTurnRuntime(
        connection.db,
        workspace.id,
        pin.intentId,
        owner.principal,
        pin,
        `rnr_${'2'.repeat(26)}`
      )
      await markLeadTurnDispatchPending(
        connection.db,
        workspace.id,
        pin.intentId,
        owner.principal,
        pin
      )
      await observeLeadTurnRuntime(connection.db, workspace.id, pin.intentId, owner.principal, {
        ...binding,
        state: 'running',
        observedAt: new Date().toISOString(),
      })
      const status = (state: 'running' | 'completed') => ({
        operation: 'pi-durable.lead.status',
        status: 200,
        body: envelope({
          ...binding,
          state,
          status: {
            handle: {
              handleId: 'handle',
              attemptId: pin.attemptId,
              startedAt: new Date().toISOString(),
            },
            state,
            observedAt: new Date().toISOString(),
            ...(state === 'completed'
              ? {
                  result: {
                    outcome: 'completed',
                    usage: { inputTokens: 1, outputTokens: 1, durationMs: 1 },
                    artifacts: [],
                    output: { sealed },
                  },
                }
              : {}),
          },
        }),
      })
      const publication = {
        operation: 'pi-durable.lead.publication.current',
        status: 200,
        body: envelope({
          publication: {
            schemaVersion: 'pi-lead-publication/v1',
            workspaceId: pin.workspaceId,
            intentId: pin.intentId,
            dispatchId: binding.dispatchId,
            preparationRef: pin.preparationRef,
            executionId: pin.executionId,
            attemptId: pin.attemptId,
            runtimeSessionId: binding.runtimeSessionId,
            selectionRef: pin.selectionRef,
            selectionRevision: pin.selectionRevision,
            canonicalActorPrincipalId: `user:${owner.principal.userId}`,
            authorityRevision: 1,
            resultContentDigest: digest,
            expiresAt: pin.expiresAt,
          },
        }),
      }
      const record = async (intentId: string, step: string, answers: unknown[]) => {
        signedIn = owner.principal.userId
        const response = await withRequestScope(() =>
          handleLeadTurnRelay(
            new Request(
              `https://adea.test/api/v1/workspaces/${workspace.id}/lead-turns/${intentId}/relay/${step}`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ answers }),
              }
            ),
            { workspaceId: workspace.id, intentId, step },
            { namespace }
          )
        )
        return { status: response.status, body: (await response.json()) as Record<string, any> }
      }
      const handover = async (intentId: string) => {
        signedIn = owner.principal.userId
        const response = await withRequestScope(() =>
          handlePiDeviceRelayLeadIntent(
            new Request(
              `https://adea.test/api/v1/workspaces/${workspace.id}/lead-turns/${intentId}/relay-intent`
            ),
            { workspaceId: workspace.id, intentId },
            { namespace }
          )
        )
        return { status: response.status }
      }
      const repin = () =>
        changeAgentProfile(connection.db, workspace.id, lead.id, owner.principal, {
          expectedRevision: lead.profile.revision,
          profileId: lead.profile.id,
          profileVersion: lead.profile.version,
        })
      return { lead, pin, binding, admit, status, publication, record, handover, repin }
    }

    test('the run records its status and publishes under its admitted pin; new starts take the new pin', async () => {
      const f = await fixture()
      expect((await f.handover(f.pin.intentId)).status).toBe(200)
      const repinned = await f.repin()
      expect(repinned.profile.revision).toBe(f.lead.profile.revision + 1)

      // The running attempt's intent is never handed to a machine again (refused as unavailable,
      // never a server error), and it cannot start anew.
      expect(await f.handover(f.pin.intentId)).toEqual({ status: 404 })
      const restarted = await f.record(f.pin.intentId, 'dispatch', [])
      expect(restarted.status).not.toBe(200)

      // Its later status is still recorded...
      const running = await f.record(f.pin.intentId, 'status', [f.status('running')])
      expect(running.status).toBe(200)
      expect(running.body.leadTurn).toMatchObject({
        state: 'running',
        dispatchId: f.binding.dispatchId,
        availability: 'available',
      })

      // ...and its answer publishes once it completes.
      const completed = await f.record(f.pin.intentId, 'status', [
        f.status('completed'),
        f.publication,
      ])
      expect(completed.status).toBe(200)
      expect(completed.body.leadTurn.state).toBe('completed')
      expect(completed.body.leadTurn.reasonCode).toBeUndefined()
      const publishedId = completed.body.leadTurn.publishedMessageId as string
      expect(publishedId).toBeString()
      const [published] = await connection.db
        .select()
        .from(messages)
        .where(eq(messages.id, publishedId))
      expect(published?.bodySealed).toMatchObject({ field: 'answer', ...sealed })

      // A new turn takes the new pin, and its intent is handed out.
      const next = await f.admit()
      expect((await f.handover(next.leadTurn.intentId)).status).toBe(200)
    })

    test('a turn the re-pin caught before dispatch is refused, not run under the old pin', async () => {
      const f = await fixture()
      const waiting = await f.admit()
      await f.repin()
      expect((await f.handover(waiting.leadTurn.intentId)).status).toBe(404)
      const started = await f.record(waiting.leadTurn.intentId, 'dispatch', [])
      expect(started.status).not.toBe(200)
    })

    test('an attested final refusal survives a status retry without publishing an answer', async () => {
      const f = await fixture()
      const query = {
        schemaVersion: 'pi-publication-refusal-query/v1',
        kind: 'lead',
        workspaceId: f.pin.workspaceId,
        principalId: 'svc_pi-relay',
        dispatchId: f.binding.dispatchId,
        preparationRef: f.pin.preparationRef,
        delegationId: null,
      }
      const canonical = `{${Object.keys(query)
        .toSorted()
        .map((key) => `${JSON.stringify(key)}:${JSON.stringify(query[key as keyof typeof query])}`)
        .join(',')}}`
      const refusalId = `sha256:${createHash('sha256').update(canonical).digest('hex')}`
      const refusal = {
        operation: 'pi-durable.lead.publication.current',
        status: 409,
        body: {
          error: {
            code: 'PI_LEAD_PUBLICATION_REFUSED',
            class: 'conflict',
            retryable: false,
            details: { reasonCode: 'RESULT_NOT_PUBLISHABLE', diagnostics: { refusalId } },
          },
        },
      }
      const first = await f.record(f.pin.intentId, 'status', [f.status('completed'), refusal])
      expect(first.status).toBe(200)
      expect(first.body.leadTurn).toMatchObject({
        reasonCode: 'PUBLICATION_WITHHELD',
        publicationRefusal: { refusalId },
      })
      expect(first.body.leadTurn.publishedMessageId).toBeUndefined()
      const retry = await f.record(f.pin.intentId, 'status', [f.status('completed')])
      expect(retry.status).toBe(200)
      expect(retry.body.leadTurn).toMatchObject({ publicationRefusal: { refusalId } })
    })
  }
)
