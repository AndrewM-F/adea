import { Cause, Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'
import type { AgentHqDatabase, LeadTurnPushFact } from '@adea-ai/db'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import {
  readLeadPublicationRefusals,
  readLeadTurnStatusRecord,
  readRecentLeadTurnRecords,
  getLatestLeadTurnForTarget,
  resolveLeadTurnAuthority,
  readLeadTurnRuntime,
  prepareLeadTurnRuntime,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  recoverLeadTurnRuntimeBinding,
  requestLeadTurnCancellation,
  publishLeadTurnResult,
  publishLeadChildTerminal,
  leadJobSealedNames,
  recordLeadJobTasks,
} from '@adea-ai/db'
import {
  createLeadTurnRuntimeEffect,
  type LeadRuntimeAdapter,
  type LeadRuntimeAuthority,
  type LeadPreparedSelection,
} from './lead-turn-runtime'
/** The lead runtime's adapter over the relay, and its confirmed-start check. */
export type LeadTurnProductDependencies = Readonly<{
  adapter?: LeadRuntimeAdapter | null
  authorizeConfirmedStart?: (
    authority: LeadRuntimeAuthority,
    prepared: LeadPreparedSelection
  ) => Promise<LeadPreparedSelection>
  /** The machine whose signed answers this request carries; a turn it prepares is bound to it. */
  runtimeNodeRefId?: string
  /** Told what the machine reported, for the person's phones and browsers (adea#431). */
  notify?: (workspaceId: string, intentId: string, facts: readonly LeadTurnPushFact[]) => void
}>
/** The turn states a person is told about. A finished turn is told by its reply instead. */
const NOTIFIED_STATES = {
  awaiting_input: 'awaiting_input',
  failed: 'failed',
  timed_out: 'failed',
} as const
/** The same for a job the turn spun off, whose finish has no reply of its own to announce it. */
const NOTIFIED_JOB_STATES = { ...NOTIFIED_STATES, completed: 'ready_for_review' } as const
const notified = <States extends object>(states: States, state: string) =>
  Object.hasOwn(states, state) ? states[state as keyof States] : undefined
const principal = (
  scope: Readonly<{
    userId: string
  }>
) => ({
  kind: 'user' as const,
  userId: scope.userId,
})
/** What the session sealed one job's title as, when it did for this job. */
function sealedNamesOf(workspaceId: string, delegationId: string, titles: unknown) {
  if (typeof titles !== 'object' || titles === null || !Object.hasOwn(titles, delegationId))
    return {}
  const sealed = leadJobSealedNames(
    workspaceId,
    delegationId,
    (titles as Record<string, unknown>)[delegationId]
  )
  return sealed ? { sealed } : {}
}
export function createLeadTurnProductEffect(
  database: AgentHqDatabase,
  dependencies: LeadTurnProductDependencies = {}
) {
  const service = createLeadTurnRuntimeEffect({
    ...dependencies,
    store: {
      authorize: (scope, purpose) =>
        resolveLeadTurnAuthority(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          purpose
        ),
      read: (scope, purpose) =>
        readLeadTurnRuntime(database, scope.workspaceId, scope.intentId, principal(scope), purpose),
      prepare: (scope, pin) =>
        prepareLeadTurnRuntime(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          pin,
          dependencies.runtimeNodeRefId ?? null
        ),
      pending: (scope, pin) =>
        markLeadTurnDispatchPending(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          pin
        ),
      observe: async (scope, value, prior) => {
        const stored = await observeLeadTurnRuntime(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          value
        )
        const kind = notified(NOTIFIED_STATES, stored.state)
        if (kind) {
          const eventKey = `lead:${scope.intentId}:${stored.attemptId}:${kind}`
          dependencies.notify?.(scope.workspaceId, scope.intentId, [
            {
              kind,
              eventKey,
              // It ran since it last waited, so it asks something new.
              ...(kind === 'awaiting_input' &&
              (prior?.state === 'running' || prior?.state === 'starting')
                ? { again: `${eventKey}:${prior.observedAt ?? ''}` }
                : {}),
            },
          ])
        }
        return stored
      },
      recover: (scope, bound) =>
        recoverLeadTurnRuntimeBinding(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          bound
        ),
      cancelRequested: (scope) =>
        requestLeadTurnCancellation(database, scope.workspaceId, scope.intentId, principal(scope)),
      publish: async (scope, bound, body, check) => {
        const messageId = await publishLeadTurnResult(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          bound,
          body,
          check
        )
        dependencies.notify?.(scope.workspaceId, scope.intentId, [
          { kind: 'reply', eventKey: `reply:${messageId}` },
        ])
        return messageId
      },
    },
  })
  // Control-plane-reported execution observation, attached fail-soft to
  // display reads only. The adapter lookup runs against the exact retained
  // intent; anything unexpected (no adapter, no lookup transport, throw,
  // missing receipt, intent mismatch, malformed observation) omits the
  // fields and the canonical snapshot stands alone. This never authorizes,
  // binds, or coordinates: it reports what the control plane returned so
  // owners can compare it against the retained claim themselves.
  const readObservedTarget = (
    workspaceId: string,
    intentId: string,
    userId: string,
    proven?: LeadRuntimeAuthority
  ): Effect.Effect<
    | {
        sessionId: string
        taskId: string
      }
    | undefined
  > =>
    Effect.gen(function* () {
      const adapter = dependencies.adapter
      if (!adapter?.lookup) return undefined
      return yield* Effect.gen(function* () {
        // A list read already proved this reader's authority for the turn in its own transaction.
        const authority =
          proven ??
          (yield* settledStep(() =>
            resolveLeadTurnAuthority(database, workspaceId, intentId, principal({ userId }), 'read')
          ))
        const value = (yield* settledStep(() => adapter.lookup!(authority))) as
          | {
              schemaVersion?: unknown
              workspaceId?: unknown
              intentId?: unknown
              receipt?: unknown
            }
          | null
          | undefined
        if (
          !value ||
          typeof value !== 'object' ||
          value.schemaVersion !== 'pi-lead-lookup/v1' ||
          value.workspaceId !== authority.controlPlaneWorkspaceId ||
          value.intentId !== intentId
        )
          return undefined
        const receipt = value.receipt as
          | {
              observedTarget?: {
                sessionId?: unknown
                taskId?: unknown
              } | null
            }
          | null
          | undefined
        const observed = receipt?.observedTarget
        if (
          !observed ||
          typeof observed !== 'object' ||
          typeof observed.sessionId !== 'string' ||
          !observed.sessionId.trim() ||
          typeof observed.taskId !== 'string' ||
          !observed.taskId.trim()
        )
          return undefined
        return { sessionId: observed.sessionId, taskId: observed.taskId }
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
          return Effect.succeed(undefined)
        })
      )
    })
  type RefusalRows = Awaited<ReturnType<typeof readLeadPublicationRefusals>>
  const withRefusals = (
    snapshot: ApiLeadTurnStatus | null,
    scope: {
      workspaceId: string
      intentId: string
      userId: string
    }
  ): Effect.Effect<ApiLeadTurnStatus | null> =>
    Effect.gen(function* () {
      if (!snapshot) return snapshot
      return withRefusalRows(
        snapshot,
        yield* settledStep(() =>
          readLeadPublicationRefusals(database, scope.workspaceId, scope.intentId, principal(scope))
        )
      )
    })
  const withRefusalRows = (snapshot: ApiLeadTurnStatus, rows: RefusalRows): ApiLeadTurnStatus => {
    const lead = rows.find(
      (row) => row.subject === 'lead' && row.code === 'PI_LEAD_PUBLICATION_REFUSED'
    )
    const children = rows.filter(
      (row) => row.subject !== 'lead' && row.code === 'PI_CHILD_PUBLICATION_REFUSED'
    )
    return {
      ...snapshot,
      ...(lead
        ? {
            reasonCode: 'PUBLICATION_WITHHELD' as const,
            publicationRefusal: {
              code: 'PI_LEAD_PUBLICATION_REFUSED' as const,
              reasonCode: lead.reasonCode,
              refusalId: lead.refusalId,
              ...(lead.refusedAt ? { refusedAt: lead.refusedAt } : {}),
            },
          }
        : {}),
      ...(children.length
        ? {
            childPublicationRefusals: children.map((row) => ({
              delegationId: row.subject,
              code: 'PI_CHILD_PUBLICATION_REFUSED' as const,
              reasonCode: row.reasonCode,
              refusalId: row.refusalId,
              ...(row.refusedAt ? { refusedAt: row.refusedAt } : {}),
            })),
          }
        : {}),
    }
  }
  const withObservedTarget = (
    snapshot: ApiLeadTurnStatus | null,
    workspaceId: string,
    intentId: string,
    userId: string
  ): Effect.Effect<ApiLeadTurnStatus | null> =>
    Effect.gen(function* () {
      const retained = yield* withRefusals(snapshot, { workspaceId, intentId, userId })
      if (!retained) return retained
      const observedTarget = yield* readObservedTarget(workspaceId, intentId, userId)
      if (!observedTarget) return retained
      return { ...retained, observedTarget }
    })
  /**
   * A channel's most recent turns, each as `status` reads it for display: one proven transaction
   * reads every turn's authority, stored runtime and refusals (`readRecentLeadTurnRecords`), and
   * each is projected from that. It used to prove each turn three more times, in a transaction
   * apiece, which made a 20-turn list cost hundreds of statements per poll.
   */
  const recentTurns = (
    workspaceId: string,
    channelId: string,
    userId: string,
    limit: number,
    allowOwnDirectWithoutLead: boolean
  ) =>
    Effect.gen(function* () {
      const records = yield* settledStep(() =>
        readRecentLeadTurnRecords(database, workspaceId, channelId, principal({ userId }), limit, {
          allowOwnDirectWithoutLead,
        })
      )
      return yield* Effect.all(
        records.map((record) =>
          Effect.gen(function* () {
            const snapshot = withRefusalRows(
              service.project(record.authority, record.runtime),
              record.refusals
            )
            const observedTarget = yield* readObservedTarget(
              workspaceId,
              record.authority.intentId,
              userId,
              record.authority
            )
            return observedTarget ? { ...snapshot, observedTarget } : snapshot
          })
        ),
        { concurrency: 'unbounded' }
      )
    })
  /**
   * One turn as status and snapshot reads see it: its authority, its stored runtime row and its
   * retained refusals, read in one transaction (`readLeadTurnStatusRecord`) and projected once.
   */
  const readRecord = (scope: { workspaceId: string; intentId: string; userId: string }) =>
    settledStep(() =>
      readLeadTurnStatusRecord(database, scope.workspaceId, scope.intentId, principal(scope))
    )
  /** What `readRecord` reads; a caller that read it in this request after the machine answered hands it on. */
  type TurnRecord = Awaited<ReturnType<typeof readLeadTurnStatusRecord>>
  const seedOf = (record: TurnRecord | undefined) =>
    record && { authority: record.authority, stored: record.runtime }
  const readTurn = (scope: { workspaceId: string; intentId: string; userId: string }) =>
    Effect.gen(function* () {
      const record = yield* readRecord(scope)
      return withRefusalRows(service.project(record.authority, record.runtime), record.refusals)
    })
  /**
   * The turn's children, as the runtime reports them, with every job recorded as a Task on the
   * conversation that asked for it (and moved along the board as it runs). Recording is fail-soft:
   * the observation stands whether or not the Task write lands, and the next read retries it.
   */
  const children = (
    scope: { workspaceId: string; intentId: string; userId: string },
    query?: Parameters<typeof service.children>[1],
    record?: TurnRecord,
    /** The jobs' titles as the session sealed them, by delegation; see `leadJobSealedNames`. */
    titles?: unknown
  ) =>
    Effect.gen(function* () {
      const observed = yield* service.children(scope, query, seedOf(record))
      const page = observed.childObservations
      if (page.availability === 'available' && page.children.length > 0)
        yield* Effect.catchCause(
          settledStep(async () => {
            const { changed, waiting } = await recordLeadJobTasks(
              database,
              scope.workspaceId,
              principal(scope),
              scope.intentId,
              page.children.map((child) => ({
                delegationId: child.delegationId,
                childExecutionId: child.childExecutionId,
                role: child.role,
                state: child.state,
                ...(child.title ? { title: child.title } : {}),
                ...sealedNamesOf(scope.workspaceId, child.delegationId, titles),
              }))
            )
            if (!changed) return
            dependencies.notify?.(
              scope.workspaceId,
              scope.intentId,
              page.children.flatMap(
                ({ delegationId, childExecutionId, revision, state }): LeadTurnPushFact[] => {
                  const kind = notified(NOTIFIED_JOB_STATES, state)
                  if (!kind) return []
                  const eventKey = `job:${childExecutionId}:${kind}`
                  if (kind !== 'awaiting_input') return [{ kind, delegationId, eventKey }]
                  // Each wait is a fact of its own, named by the job's own count: the Task's
                  // version also moves when an older answer lands late.
                  return waiting.has(delegationId)
                    ? [{ kind, delegationId, eventKey: `${eventKey}:${revision}` }]
                    : []
                }
              )
            )
          }),
          (cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void)
        )
      return observed
    })
  return {
    ...service,
    children,
    progress: (
      scope: { workspaceId: string; intentId: string; userId: string },
      afterSequence?: number,
      record?: TurnRecord
    ) => service.progress(scope, afterSequence, seedOf(record)),
    /**
     * The turn as a poll reads it now: one transaction reads the turn, and the runtime starts from
     * that read (its seed) instead of reading it again. Without an adapter, or with nothing to
     * record, that read is the status, inside the 20-statement budget. With an adapter the runtime
     * asks its machine and records the answer, which costs that write; only a publication attempt
     * or a failure reads the turn (and its refusals) again.
     */
    status: (scope: { workspaceId: string; intentId: string; userId: string }, held?: TurnRecord) =>
      Effect.gen(function* () {
        const record = held ?? (yield* readRecord(scope))
        const turn = withRefusalRows(
          service.project(record.authority, record.runtime),
          record.refusals
        )
        if (turn.publicationRefusal || !dependencies.adapter) return turn
        const read = yield* service.statusFromSeed(scope, {
          authority: record.authority,
          stored: record.runtime,
        })
        return read.fresh
          ? withRefusalRows(read.status, record.refusals)
          : yield* withRefusals(read.status, scope)
      }),
    snapshot: (scope: { workspaceId: string; intentId: string; userId: string }) =>
      Effect.gen(function* () {
        return yield* readTurn(scope)
      }),
    /** Explicit reconciler: retained CP terminal evidence is independently delivered to Adea. */
    publishChildren(
      scope: { workspaceId: string; intentId: string; userId: string },
      titles?: unknown
    ) {
      return Effect.gen(function* () {
        const adapter = dependencies.adapter
        if (!adapter?.children || !adapter.childPublicationCurrent)
          throw new Error('CHILD_PUBLICATION_UNAVAILABLE')
        const childPublicationCurrent = adapter.childPublicationCurrent
        let after:
          | {
              acceptedAt: string
              delegationId: string
            }
          | undefined
        let published = 0
        const refusals = yield* settledStep(() =>
          readLeadPublicationRefusals(database, scope.workspaceId, scope.intentId, principal(scope))
        )
        const refusedChildren = new Set(
          refusals.filter((row) => row.subject !== 'lead').map((row) => row.subject)
        )
        let totalChildren: number | undefined
        const seen = new Set<string>()
        for (;;) {
          const observed = yield* children(
            scope,
            { limit: 256, ...(after ? { after } : {}) },
            undefined,
            titles
          )
          const page = observed.childObservations
          const parent = observed.leadTurn
          if (
            page.availability !== 'available' ||
            !parent.dispatchId ||
            !parent.executionId ||
            !parent.attemptId ||
            !parent.runtimeSessionId ||
            !parent.preparationRef
          )
            throw new Error('CHILD_PUBLICATION_UNAVAILABLE')
          if (totalChildren === undefined) totalChildren = page.totalChildren
          if (
            page.totalChildren !== totalChildren ||
            seen.size + page.children.length > totalChildren
          )
            throw new Error('CHILD_PUBLICATION_CHANGED')
          const binding = {
            schemaVersion: 'pi-lead-dispatch/v1' as const,
            intentId: scope.intentId,
            dispatchId: parent.dispatchId,
            executionId: parent.executionId,
            attemptId: parent.attemptId,
            runtimeSessionId: parent.runtimeSessionId,
          }
          for (const child of page.children) {
            if (seen.has(child.delegationId)) throw new Error('CHILD_PUBLICATION_CHANGED')
            seen.add(child.delegationId)
            if (
              refusedChildren.has(child.delegationId) ||
              !child.outcome ||
              child.outcome.publication.status !== 'published'
            )
              continue
            const authority = yield* settledStep(() =>
              resolveLeadTurnAuthority(
                database,
                scope.workspaceId,
                scope.intentId,
                principal(scope),
                'read'
              )
            )
            const evidence = yield* settledStep(() =>
              childPublicationCurrent(
                authority,
                binding,
                parent.preparationRef!,
                child.delegationId
              )
            )
            if (
              evidence.childExecutionId !== child.childExecutionId ||
              evidence.childAttemptId !== child.childAttemptId ||
              evidence.role !== child.role ||
              evidence.state !== child.outcome.state ||
              evidence.resultRef !== child.outcome.resultRef ||
              evidence.failureCode !== child.outcome.failureCode
            )
              throw new Error('CHILD_PUBLICATION_CHANGED')
            yield* settledStep(() =>
              publishLeadChildTerminal(
                database,
                scope.workspaceId,
                scope.intentId,
                principal(scope),
                binding,
                evidence,
                () =>
                  runEffectPromise(
                    Effect.gen(function* () {
                      const current = yield* settledStep(() =>
                        childPublicationCurrent(
                          authority,
                          binding,
                          parent.preparationRef!,
                          child.delegationId
                        )
                      )
                      if (JSON.stringify(current) !== JSON.stringify(evidence))
                        throw new Error('CHILD_PUBLICATION_CHANGED')
                    })
                  )
              )
            )
            published++
          }
          if (page.complete) {
            if (seen.size !== totalChildren) throw new Error('CHILD_PUBLICATION_CHANGED')
            // `published` counts the children this delivery committed, including a
            // child whose receipt already existed and was replayed. It is not a
            // count of newly created timeline messages.
            return { published }
          }
          if (
            !page.next ||
            (after &&
              page.next.acceptedAt === after.acceptedAt &&
              page.next.delegationId === after.delegationId)
          )
            throw new Error('CHILD_PUBLICATION_CHANGED')
          after = page.next
        }
      })
    },
    latest(workspaceId: string, channelId: string, userId: string) {
      return Effect.gen(function* () {
        const [turn] = yield* recentTurns(workspaceId, channelId, userId, 1, false)
        return turn ?? null
      })
    },
    /** A channel's most recent turns, newest first, each as `latest` reads it. */
    recent(workspaceId: string, channelId: string, userId: string, limit: number) {
      return Effect.gen(function* () {
        return yield* recentTurns(workspaceId, channelId, userId, limit, true)
      })
    },
    latestForTarget(
      workspaceId: string,
      channelId: string,
      targetSessionId: string,
      userId: string
    ) {
      return Effect.gen(function* () {
        const receipt = yield* settledStep(() =>
          getLatestLeadTurnForTarget(database, workspaceId, channelId, targetSessionId, {
            kind: 'user',
            userId,
          })
        )
        if (!receipt) return null
        const scope = { workspaceId, intentId: receipt.intentId, userId }
        return yield* withObservedTarget(
          yield* service.snapshot(scope),
          workspaceId,
          receipt.intentId,
          userId
        )
      })
    },
  }
}

/** Compatibility facade for SDK and native Promise callers. */
export function createLeadTurnProduct(
  ...parameters: Parameters<typeof createLeadTurnProductEffect>
) {
  const service = createLeadTurnProductEffect(...parameters)
  return {
    project: service.project,
    snapshot: (...args: Parameters<typeof service.snapshot>) =>
      runEffectPromise(service.snapshot(...args)),
    prepare: (...args: Parameters<typeof service.prepare>) =>
      runEffectPromise(service.prepare(...args)),
    dispatch: (...args: Parameters<typeof service.dispatch>) =>
      runEffectPromise(service.dispatch(...args)),
    status: (...args: Parameters<typeof service.status>) =>
      runEffectPromise(service.status(...args)),
    statusFromSeed: (...args: Parameters<typeof service.statusFromSeed>) =>
      runEffectPromise(service.statusFromSeed(...args)),
    cancel: (...args: Parameters<typeof service.cancel>) =>
      runEffectPromise(service.cancel(...args)),
    children: (...args: Parameters<typeof service.children>) =>
      runEffectPromise(service.children(...args)),
    childCancel: (...args: Parameters<typeof service.childCancel>) =>
      runEffectPromise(service.childCancel(...args)),
    childTarget: (...args: Parameters<typeof service.childTarget>) =>
      runEffectPromise(service.childTarget(...args)),
    progress: (...args: Parameters<typeof service.progress>) =>
      runEffectPromise(service.progress(...args)),
    publishChildren: (...args: Parameters<typeof service.publishChildren>) =>
      runEffectPromise(service.publishChildren(...args)),
    latest: (...args: Parameters<typeof service.latest>) =>
      runEffectPromise(service.latest(...args)),
    recent: (...args: Parameters<typeof service.recent>) =>
      runEffectPromise(service.recent(...args)),
    latestForTarget: (...args: Parameters<typeof service.latestForTarget>) =>
      runEffectPromise(service.latestForTarget(...args)),
  }
}
