import type { AgentHqDatabase } from '@adea-ai/db'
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
} from '@adea-ai/db'
import {
  createLeadTurnRuntime,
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
}>
const principal = (scope: Readonly<{ userId: string }>) => ({
  kind: 'user' as const,
  userId: scope.userId,
})
export function createLeadTurnProduct(
  database: AgentHqDatabase,
  dependencies: LeadTurnProductDependencies = {}
) {
  const service = createLeadTurnRuntime({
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
      observe: (scope, value) =>
        observeLeadTurnRuntime(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          value
        ),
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
      publish: (scope, bound, body, check) =>
        publishLeadTurnResult(
          database,
          scope.workspaceId,
          scope.intentId,
          principal(scope),
          bound,
          body,
          check
        ),
    },
  })
  // Control-plane-reported execution observation, attached fail-soft to
  // display reads only. The adapter lookup runs against the exact retained
  // intent; anything unexpected (no adapter, no lookup transport, throw,
  // missing receipt, intent mismatch, malformed observation) omits the
  // fields and the canonical snapshot stands alone. This never authorizes,
  // binds, or coordinates: it reports what the control plane returned so
  // owners can compare it against the retained claim themselves.
  const readObservedTarget = async (
    workspaceId: string,
    intentId: string,
    userId: string,
    proven?: LeadRuntimeAuthority
  ): Promise<{ sessionId: string; taskId: string } | undefined> => {
    const adapter = dependencies.adapter
    if (!adapter?.lookup) return undefined
    try {
      // A list read already proved this reader's authority for the turn in its own transaction.
      const authority =
        proven ??
        (await resolveLeadTurnAuthority(
          database,
          workspaceId,
          intentId,
          principal({ userId }),
          'read'
        ))
      const value = (await adapter.lookup(authority)) as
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
        | { observedTarget?: { sessionId?: unknown; taskId?: unknown } | null }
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
    } catch {
      return undefined
    }
  }
  type RefusalRows = Awaited<ReturnType<typeof readLeadPublicationRefusals>>
  const withRefusals = async (
    snapshot: ApiLeadTurnStatus | null,
    scope: { workspaceId: string; intentId: string; userId: string }
  ): Promise<ApiLeadTurnStatus | null> => {
    if (!snapshot) return snapshot
    return withRefusalRows(
      snapshot,
      await readLeadPublicationRefusals(
        database,
        scope.workspaceId,
        scope.intentId,
        principal(scope)
      )
    )
  }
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
  const withObservedTarget = async (
    snapshot: ApiLeadTurnStatus | null,
    workspaceId: string,
    intentId: string,
    userId: string
  ): Promise<ApiLeadTurnStatus | null> => {
    snapshot = await withRefusals(snapshot, { workspaceId, intentId, userId })
    if (!snapshot) return snapshot
    const observedTarget = await readObservedTarget(workspaceId, intentId, userId)
    if (!observedTarget) return snapshot
    return { ...snapshot, observedTarget }
  }
  /**
   * A channel's most recent turns, each as `status` reads it for display: one proven transaction
   * reads every turn's authority, stored runtime and refusals (`readRecentLeadTurnRecords`), and
   * each is projected from that. It used to prove each turn three more times, in a transaction
   * apiece, which made a 20-turn list cost hundreds of statements per poll.
   */
  const recentTurns = async (
    workspaceId: string,
    channelId: string,
    userId: string,
    limit: number,
    allowOwnDirectWithoutLead: boolean
  ) => {
    const records = await readRecentLeadTurnRecords(
      database,
      workspaceId,
      channelId,
      principal({ userId }),
      limit,
      { allowOwnDirectWithoutLead }
    )
    return Promise.all(
      records.map(async (record) => {
        const snapshot = withRefusalRows(
          service.project(record.authority, record.runtime),
          record.refusals
        )
        const observedTarget = await readObservedTarget(
          workspaceId,
          record.authority.intentId,
          userId,
          record.authority
        )
        return observedTarget ? { ...snapshot, observedTarget } : snapshot
      })
    )
  }
  /**
   * One turn as status and snapshot reads see it: its authority, its stored runtime row and its
   * retained refusals, read in one transaction (`readLeadTurnStatusRecord`) and projected once.
   */
  const readRecord = (scope: { workspaceId: string; intentId: string; userId: string }) =>
    readLeadTurnStatusRecord(database, scope.workspaceId, scope.intentId, principal(scope))
  const readTurn = async (scope: { workspaceId: string; intentId: string; userId: string }) => {
    const record = await readRecord(scope)
    return withRefusalRows(service.project(record.authority, record.runtime), record.refusals)
  }
  return {
    ...service,
    /**
     * The turn as a poll reads it now: one transaction reads the turn, and the runtime starts from
     * that read (its seed) instead of reading it again. Without an adapter, or with nothing to
     * record, that read is the status, inside the 20-statement budget. With an adapter the runtime
     * asks its machine and records the answer, which costs that write; only a publication attempt
     * or a failure reads the turn (and its refusals) again.
     */
    status: async (scope: { workspaceId: string; intentId: string; userId: string }) => {
      const record = await readRecord(scope)
      const turn = withRefusalRows(
        service.project(record.authority, record.runtime),
        record.refusals
      )
      if (turn.publicationRefusal || !dependencies.adapter) return turn
      const read = await service.statusFromSeed(scope, {
        authority: record.authority,
        stored: record.runtime,
      })
      return read.fresh
        ? withRefusalRows(read.status, record.refusals)
        : withRefusals(read.status, scope)
    },
    snapshot: async (scope: { workspaceId: string; intentId: string; userId: string }) =>
      readTurn(scope),
    /** Explicit reconciler: retained CP terminal evidence is independently delivered to Adea. */
    async publishChildren(scope: { workspaceId: string; intentId: string; userId: string }) {
      const adapter = dependencies.adapter
      if (!adapter?.children || !adapter.childPublicationCurrent)
        throw new Error('CHILD_PUBLICATION_UNAVAILABLE')
      const childPublicationCurrent = adapter.childPublicationCurrent
      let after: { acceptedAt: string; delegationId: string } | undefined
      let published = 0
      const refusals = await readLeadPublicationRefusals(
        database,
        scope.workspaceId,
        scope.intentId,
        principal(scope)
      )
      const refusedChildren = new Set(
        refusals.filter((row) => row.subject !== 'lead').map((row) => row.subject)
      )
      let totalChildren: number | undefined
      const seen = new Set<string>()
      for (;;) {
        const observed = await service.children(scope, { limit: 256, ...(after ? { after } : {}) })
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
          const authority = await resolveLeadTurnAuthority(
            database,
            scope.workspaceId,
            scope.intentId,
            principal(scope),
            'read'
          )
          const evidence = await childPublicationCurrent(
            authority,
            binding,
            parent.preparationRef,
            child.delegationId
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
          await publishLeadChildTerminal(
            database,
            scope.workspaceId,
            scope.intentId,
            principal(scope),
            binding,
            evidence,
            async () => {
              const current = await childPublicationCurrent(
                authority,
                binding,
                parent.preparationRef!,
                child.delegationId
              )
              if (JSON.stringify(current) !== JSON.stringify(evidence))
                throw new Error('CHILD_PUBLICATION_CHANGED')
            }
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
    },
    async latest(workspaceId: string, channelId: string, userId: string) {
      const [turn] = await recentTurns(workspaceId, channelId, userId, 1, false)
      return turn ?? null
    },
    /** A channel's most recent turns, newest first, each as `latest` reads it. */
    async recent(workspaceId: string, channelId: string, userId: string, limit: number) {
      return recentTurns(workspaceId, channelId, userId, limit, true)
    },
    async latestForTarget(
      workspaceId: string,
      channelId: string,
      targetSessionId: string,
      userId: string
    ) {
      const receipt = await getLatestLeadTurnForTarget(
        database,
        workspaceId,
        channelId,
        targetSessionId,
        { kind: 'user', userId }
      )
      if (!receipt) return null
      const scope = { workspaceId, intentId: receipt.intentId, userId }
      return withObservedTarget(
        await service.snapshot(scope),
        workspaceId,
        receipt.intentId,
        userId
      )
    },
  }
}
