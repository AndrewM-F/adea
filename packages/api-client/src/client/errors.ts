import type { ApiGroupGrantRejection } from './types'

export class ApiClientError extends Error {
  readonly status: number
  readonly code?: string
  /** Names why a `409 turn_conflict` was refused; only present on addressed-turn conflicts. */
  readonly reason?: string
  /** Every refused participant of a `group_grant_rejected` answer; absent on other failures. */
  readonly rejections?: readonly ApiGroupGrantRejection[]

  constructor(
    message: string,
    status: number,
    code?: string,
    reason?: string,
    rejections?: readonly ApiGroupGrantRejection[]
  ) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = code
    this.reason = reason
    this.rejections = rejections
  }
}

export function groupGrantRejections(
  value: unknown
): readonly ApiGroupGrantRejection[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: ApiGroupGrantRejection[] = []
  for (const entry of value.slice(0, 100)) {
    if (!entry || typeof entry !== 'object' || typeof entry.reason !== 'string') continue
    const participant = entry.participant as Record<string, unknown> | undefined
    if (participant?.kind === 'user' && typeof participant.userId === 'string')
      parsed.push({
        participant: { kind: 'user', userId: participant.userId },
        reason: entry.reason,
      })
    else if (participant?.kind === 'agent' && typeof participant.agentId === 'string')
      parsed.push({
        participant: { agentId: participant.agentId, kind: 'agent' },
        reason: entry.reason,
      })
    else parsed.push({ reason: entry.reason })
  }
  return parsed
}

/**
 * The workspace's machine is not connected to this session: its relay is not approved yet, or no
 * main machine serves the workspace. Lead turns and model connections run only there, and a chat
 * body is written only sealed under the content key the machine shares.
 */
export class MachineNotConnectedError extends Error {
  readonly code = 'MACHINE_NOT_CONNECTED'
  constructor() {
    super('MACHINE_NOT_CONNECTED')
    this.name = 'MachineNotConnectedError'
  }
}
