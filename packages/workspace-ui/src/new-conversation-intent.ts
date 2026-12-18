import { createEffect, createSignal } from 'solid-js'

/**
 * A New conversation asked for from a view that does not draw the chat (Virtual view's sidebar). The
 * Agent view shell takes it once when it is showing, so the request survives the switch between views
 * and a stale one never reopens the empty chat later.
 */
const [requests, setRequests] = createSignal(0)
let pending: NewConversationRequest | undefined

/** A waiting New conversation: the Agent it starts with, or the default Agent when absent. */
export type NewConversationRequest = Readonly<{ agentId?: string }>

export function requestNewConversation(agentId?: string) {
  pending = agentId ? { agentId } : {}
  setRequests((count) => count + 1)
}

/** Tracks requests; reading it inside an effect re-runs the effect when a new one arrives. */
export const newConversationRequests = requests

/** The waiting request, if any, clearing it so only one surface answers it. */
export function takeNewConversationRequest(): NewConversationRequest | undefined {
  const waiting = pending
  pending = undefined
  return waiting
}

/**
 * Where the Agent view takes a waiting New conversation (Virtual view's, a prompt link's Open as
 * draft). A request is taken only once the shell has its workspace: a shell that mounts because of
 * the request (the person was in another view) reads its workspace a moment later, and that
 * arrival is not a switch, so it never closes the conversation just opened. A real switch from one
 * workspace to another still does (adea#398: Open as draft landed on the Agents page, and the
 * draft only showed after New conversation).
 */
export function createNewConversationIntake(
  input: Readonly<{
    workspaceId: () => string | null | undefined
    open: (agentId?: string) => void
    /** The workspace changed to another one: an open new conversation belongs to the old one. */
    onWorkspaceSwitch: () => void
  }>
): void {
  // The last workspace the shell had: from none to one is its arrival, from one to another a switch.
  let last: string | undefined
  createEffect(
    () => input.workspaceId() ?? undefined,
    (workspaceId) => {
      if (last !== undefined && workspaceId !== last) input.onWorkspaceSwitch()
      last = workspaceId
    }
  )
  createEffect(
    () => [requests(), input.workspaceId() ?? undefined] as const,
    ([, workspaceId]) => {
      if (workspaceId === undefined) return
      const request = takeNewConversationRequest()
      if (request) input.open(request.agentId)
    }
  )
}
