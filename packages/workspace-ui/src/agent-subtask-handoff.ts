import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * What the lead asked one child job to do, read from the lead's own events: the lead's
 * `subagent.observed` call for the child (`subagent:<delegationId>`) names the call that gave it its
 * work, and that call's input carries the words: the objective of the Pi host's `delegate_child`,
 * the task of Pi Roam's `spawn` or the message of its `send`. Undefined until both have arrived, or
 * when the input was not sent inline.
 */
export function childHandoff(
  events: readonly RuntimeEvent[],
  delegationId: string
): string | undefined {
  const linkId = `subagent:${delegationId}`
  let parentCallId: string | undefined
  for (const event of events) {
    if (event.kind !== 'subagent.observed' || !isRecord(event.payload)) continue
    if (event.payload.callId !== linkId) continue
    if (typeof event.payload.parentCallId === 'string') parentCallId = event.payload.parentCallId
  }
  if (!parentCallId) return undefined
  for (const event of events) {
    if (!event.kind.startsWith('tool.') || !isRecord(event.payload)) continue
    if (event.payload.callId !== parentCallId) continue
    const input = event.payload.input
    if (!isRecord(input) || input.type !== 'inline' || !isRecord(input.value)) continue
    const { objective = input.value.task ?? input.value.message } = input.value
    if (typeof objective === 'string' && objective.trim()) return objective.trim()
  }
  return undefined
}

/**
 * How many child observations the lead's progress carries: each `subagent.observed` event is a
 * child the lead started or that ended. A change is a reason to read the turn's child jobs again.
 */
export function subagentProgress(events: readonly RuntimeEvent[]): string {
  let observed = 0
  for (const event of events) if (event.kind === 'subagent.observed') observed += 1
  return String(observed)
}
