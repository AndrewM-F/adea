// A new chat that the workspace pays for has a receipt at Control Plane before Roam makes it, and the
// receipt then names the chat. Asked again with the same request, after an answer that was lost, it
// gives the same chat and never makes a second one.
//
// Roam's own `turns.create` also knows its request. So it is always asked, which tells when somebody
// removed the chat, and it gets no model: the workspace's may be another by then, and Roam would take
// that for another request. ADEA's turns set the model before each message (roam-turns.ts).
import { randomUUID } from 'node:crypto'

import type { RoamAnswer, RoamSession } from '../local-agent/roam-routes'
import { workspaceModel } from '../local-agent/roam-workspace-model'
import type { RoamPaidChat, RoamWorkspaceLaunch } from './roam-workspace-launch'
import { RoamWorkspaceRefused } from './roam-workspace-provider'

const MAKES: ReadonlySet<string> = new Set(['sessions.create', 'turns.create'])
const TRIES = 3

const refused: RoamAnswer = {
  error: { code: 'forbidden', reason: 'workspace_spend_unavailable' },
}
const unavailable: RoamAnswer = { error: { code: 'unavailable', reason: 'workspace_receipt' } }

const chatIn = (answer: RoamAnswer): RoamPaidChat | undefined => {
  const made = 'ok' in answer ? (answer.ok as Partial<RoamPaidChat> | null) : undefined
  return typeof made?.session === 'string' && typeof made.conversation === 'string'
    ? { session: made.session, conversation: made.conversation }
    : undefined
}

/** `call` with the receipts around whatever makes a chat. */
export function createPaidChat(
  paid: Pick<RoamWorkspaceLaunch, 'openChat' | 'bindChat'>,
  call: RoamSession['call']
): RoamSession['call'] {
  return async (op, input, signal) => {
    if (!MAKES.has(op)) return call(op, input, signal)
    const asked = (input as { requestId?: unknown } | null)?.requestId
    const requestId = typeof asked === 'string' && asked ? asked : randomUUID()
    let before: RoamPaidChat | undefined
    try {
      before = await paid.openChat(requestId)
    } catch (error) {
      return error instanceof RoamWorkspaceRefused ? refused : unavailable
    }
    let answer: RoamAnswer
    if (op === 'turns.create') answer = await call(op, input, signal)
    else {
      if (before) return { ok: before }
      // A new Roam has no default model, and a chat without one never answers.
      const chosen = (input as { model?: unknown } | null)?.model
      const offered = chosen ? undefined : await call('sessions.models', {}, signal)
      const model = chosen ?? (offered && 'ok' in offered && workspaceModel(offered.ok))
      if (!model) return unavailable
      answer = await call(op, { ...(input as object | null), model }, signal)
    }
    const chat = chatIn(answer)
    if (!chat) return answer
    if (before) return before.session === chat.session ? answer : { ok: before }
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      try {
        const first = await paid.bindChat(requestId, chat)
        return first && first.session !== chat.session ? { ok: first } : answer
      } catch {
        // The chat exists. The receipt gets its name with the next try, or when this is asked again.
      }
    }
    return answer
  }
}
