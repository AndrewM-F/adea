// A new chat that the workspace pays for has a receipt at Control Plane before Roam makes it, and the
// receipt then names the chat. Asked again with the same request, after an answer that was lost, it
// gives the same chat and never makes a second one.
import { randomUUID } from 'node:crypto'

import type { RoamAnswer, RoamSession } from '../local-agent/roam-routes'
import type { RoamModels } from '../../../../../packages/types/src/roam/sessions'
import type { RoamPaidChat, RoamWorkspaceLaunch } from './roam-workspace-launch'
import { RoamWorkspaceRefused, ROAM_WORKSPACE_PROVIDER } from './roam-workspace-provider'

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

/** The workspace's model in Roam. A new Roam has no default model, and a chat without one never answers. */
async function workspaceModel(call: RoamSession['call'], signal: AbortSignal) {
  const answer = await call('sessions.models', {}, signal)
  const { providers = [] } = ('ok' in answer ? answer.ok : {}) as Partial<RoamModels>
  const paying = providers.find(({ name }) => name === ROAM_WORKSPACE_PROVIDER)
  const model = paying?.models[0]
  return paying && model && { provider: paying.id, model: model.id, thinking: 'off' as const }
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
    try {
      const before = await paid.openChat(requestId)
      if (before) return { ok: before }
    } catch (error) {
      return error instanceof RoamWorkspaceRefused ? refused : unavailable
    }
    const chosen = (input as { model?: unknown } | null)?.model
    const model = chosen ?? (await workspaceModel(call, signal))
    if (!model) return unavailable
    const answer = await call(op, { ...(input as object | null), model }, signal)
    const chat = chatIn(answer)
    if (!chat) return answer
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
