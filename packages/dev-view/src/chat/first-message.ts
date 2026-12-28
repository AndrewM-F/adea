/*
 * A new session's first message while it has nowhere to go yet: sent and waiting for its CLI, or
 * still being written. Apart from the chat it belongs to, so Dev view can ask whether anything waits
 * without loading chat.
 */
/**
 * First messages for sessions whose CLI is starting in a terminal, by runtime session id. A chat
 * launch of a CLI without a structured driver leaves its first message here instead of on the
 * launch, and chat types it in once the CLI is up, so the message and its reply are a chat turn.
 */
const pendingPrompts = new Map<string, string>()

export function queueTuiPrompt(runtimeSessionId: string, text: string): void {
  pendingPrompts.set(runtimeSessionId, text)
}

export function takeTuiPrompt(runtimeSessionId: string): string | undefined {
  const text = pendingPrompts.get(runtimeSessionId)
  pendingPrompts.delete(runtimeSessionId)
  return text
}

/**
 * What the person typed for a new session's first message and has not sent, by runtime session id.
 * The session's agent can start on its own while they type: the text then goes on in the chat's
 * composer, or in the agent's terminal where that takes the pane (`handTextToTerminal`).
 */
const launchTexts = new Map<string, string>()

export function launchText(runtimeSessionId: string): string {
  return launchTexts.get(runtimeSessionId) ?? ''
}

export function keepLaunchText(runtimeSessionId: string, text: string): void {
  if (text.trim() === '') launchTexts.delete(runtimeSessionId)
  else launchTexts.set(runtimeSessionId, text)
}

/** Whether a sent first message waits for the session's CLI. */
export function tuiPromptWaits(runtimeSessionId: string): boolean {
  return pendingPrompts.has(runtimeSessionId)
}

/** Whether any first text of the session waits, sent or not. */
export function firstMessageWaits(runtimeSessionId: string): boolean {
  return pendingPrompts.has(runtimeSessionId) || launchTexts.has(runtimeSessionId)
}

export function resetFirstMessages(): void {
  pendingPrompts.clear()
  launchTexts.clear()
}
