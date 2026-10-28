import type { RemoteRuntimeSession, Scope } from '../../../../../../packages/types/src/dev-runtime'

/** The shell calls the authenticated product endpoint itself; the renderer supplies only selectors. */
export function createRemoteChildReader(input: {
  cloudOrigin: string
  shellOrigin: string
  scope: Scope
  loadSession: () => Promise<{ credential: string; sessionId: string; expiresAt: string } | null>
  fetch?: typeof fetch
}) {
  return async (selector: { intentId: string; delegationId: string }) => {
    const session = await input.loadSession()
    if (
      !session ||
      !Number.isFinite(Date.parse(session.expiresAt)) ||
      Date.parse(session.expiresAt) <= Date.now()
    )
      throw new Error('REMOTE_CHILD_UNAVAILABLE')
    const url = new URL(
      `/api/v1/workspaces/${encodeURIComponent(input.scope.workspaceId)}/lead-turns/${encodeURIComponent(selector.intentId)}/children`,
      input.cloudOrigin
    )
    url.searchParams.set('targetDelegationId', selector.delegationId)
    const response = await (input.fetch ?? fetch)(url, {
      headers: {
        authorization: `Desktop ${session.credential}`,
        'x-adea-desktop-session': session.sessionId,
        'x-adea-client': 'desktop',
        origin: input.shellOrigin,
        accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error('REMOTE_CHILD_UNAVAILABLE')
    if (!response.body) throw new Error('REMOTE_CHILD_UNAVAILABLE')
    const stream = response.body.getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let body = ''
    let bytes = 0
    try {
      for (;;) {
        const chunk = await stream.read()
        if (chunk.done) break
        bytes += chunk.value.byteLength
        if (bytes > 65536) throw new Error('REMOTE_CHILD_UNAVAILABLE')
        body += decoder.decode(chunk.value, { stream: true })
      }
      body += decoder.decode()
    } finally {
      await stream.cancel().catch(() => {})
    }
    const value: unknown = JSON.parse(body)
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('REMOTE_CHILD_UNAVAILABLE')
    const data = value as Record<string, unknown>
    const lead = data.leadTurn as Record<string, unknown> | undefined
    const owner = data.childRemoteOwner as Record<string, unknown> | undefined
    if (
      !lead ||
      lead.schemaVersion !== 'adea-lead-turn/v1' ||
      lead.intentId !== selector.intentId ||
      lead.availability !== 'available' ||
      !owner ||
      typeof owner !== 'object' ||
      Array.isArray(owner) ||
      Object.keys(owner).some(
        (key) =>
          ![
            'delegationId',
            'childExecutionId',
            'childAttemptId',
            'runtimeConnectionId',
            'nativeSessionId',
            'ownerInstanceId',
            'permission',
          ].includes(key)
      ) ||
      owner.delegationId !== selector.delegationId ||
      owner.permission !== 'none' ||
      [
        'childExecutionId',
        'childAttemptId',
        'runtimeConnectionId',
        'nativeSessionId',
        'ownerInstanceId',
      ].some((key) => typeof owner[key] !== 'string')
    )
      throw new Error('REMOTE_CHILD_UNAVAILABLE')
    return {
      workspaceId: input.scope.workspaceId,
      remote: {
        intentId: selector.intentId,
        delegationId: selector.delegationId,
        childExecutionId: owner.childExecutionId,
        childAttemptId: owner.childAttemptId,
        runtimeConnectionId: owner.runtimeConnectionId,
        nativeSessionId: owner.nativeSessionId,
        ownerInstanceId: owner.ownerInstanceId,
      } as RemoteRuntimeSession['remote'],
    }
  }
}
