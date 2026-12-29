// How a conversation reads, as device preferences kept in `localStorage`: whether each message of
// yours shows the time you sent it, and how much of an agent's work each view shows (its output
// detail). The chat reads the choice when it draws and follows a change live, so flipping a switch
// in Settings takes effect in an open conversation.
//
// The choice reaches the page from more than one bundle (the chat and the Settings panel), so the
// state is one shared copy under a global symbol.

import { deviceTimeZone } from '@adea-ai/state/device-time-zone'
import { zonedDateFormat } from '@adea-ai/workspace-nav/model'
import { createDevicePreference } from '@adea-ai/state/persisted-storage'

/**
 * How much of an agent's work a conversation shows. Both views draw the same transcript; only this
 * changes what is in it.
 *
 * - `minimal`: the answer. The work before it folds into one "Worked for 2m · 14 steps" line that
 *   opens on demand; plans, test results, file changes and approvals still show, because they are
 *   results the reader acts on. The Agent view's default.
 * - `standard`: everything the agent wrote, with each run of steps between it as one closed line;
 *   reasoning folds away. The Dev chat's default.
 * - `detailed`: every step on its own line; a failed step and the command still running open by
 *   themselves, and reasoning shows.
 */
export type OutputDetail = 'minimal' | 'standard' | 'detailed'

export const OUTPUT_DETAILS: readonly OutputDetail[] = ['minimal', 'standard', 'detailed']

/** Which conversation a detail choice is for. */
export type OutputDetailView = 'agent' | 'chat'

export type ChatPreferences = Readonly<{
  showTimes: boolean
  /** Output detail in the Agent view's conversations. */
  agentDetail: OutputDetail
  /** Output detail in a Dev session's chat. */
  chatDetail: OutputDetail
}>

export const CHAT_PREFERENCES_KEY = 'adea:chat-view:v1'

export const DEFAULT_CHAT_PREFERENCES: ChatPreferences = {
  showTimes: false,
  agentDetail: 'minimal',
  chatDetail: 'standard',
}

const isOutputDetail = (value: unknown): value is OutputDetail =>
  OUTPUT_DETAILS.includes(value as OutputDetail)

/** The output detail a view draws with. */
export function outputDetail(view: OutputDetailView): OutputDetail {
  const preferences = chatPreferences()
  return view === 'agent' ? preferences.agentDetail : preferences.chatDetail
}

/** Reads a saved value, keeping what is valid and defaulting the rest. */
export function parseChatPreferences(raw: string | null | undefined): ChatPreferences {
  if (!raw) return DEFAULT_CHAT_PREFERENCES
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof ChatPreferences, unknown>> | null
    return {
      showTimes: parsed?.showTimes === true,
      agentDetail: isOutputDetail(parsed?.agentDetail)
        ? parsed.agentDetail
        : DEFAULT_CHAT_PREFERENCES.agentDetail,
      chatDetail: isOutputDetail(parsed?.chatDetail)
        ? parsed.chatDetail
        : DEFAULT_CHAT_PREFERENCES.chatDetail,
    }
  } catch {
    return DEFAULT_CHAT_PREFERENCES
  }
}

const preference = createDevicePreference<ChatPreferences>({
  key: CHAT_PREFERENCES_KEY,
  shared: Symbol.for('adea.dev-view.chat-preferences'),
  parse: parseChatPreferences,
  serialize: (value) => {
    // The default is the absence of a choice, so a person who goes back to it keeps nothing.
    const changed = (Object.keys(DEFAULT_CHAT_PREFERENCES) as (keyof ChatPreferences)[]).filter(
      (key) => value[key] !== DEFAULT_CHAT_PREFERENCES[key]
    )
    return changed.length === 0
      ? undefined
      : JSON.stringify(Object.fromEntries(changed.map((key) => [key, value[key]])))
  },
})

export const chatPreferences = preference.get
export const subscribeChatPreferences = preference.subscribe

export function setChatPreferences(patch: Partial<ChatPreferences>): void {
  preference.set({ ...chatPreferences(), ...patch })
}

/** The time of a message in the viewer's own zone, as `HH:MM`; empty for a missing or bad stamp. */
export function messageTimeLabel(occurredAt: string | undefined): string {
  if (!occurredAt) return ''
  const at = new Date(occurredAt)
  if (Number.isNaN(at.getTime())) return ''
  deviceTimeZone()
  return zonedDateFormat('message-time', undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(at)
}

/** The full date and time, for a message's tooltip; empty for a missing or bad stamp. */
export function messageDateTimeLabel(occurredAt: string | undefined): string {
  if (!occurredAt) return ''
  const at = new Date(occurredAt)
  if (Number.isNaN(at.getTime())) return ''
  deviceTimeZone()
  return zonedDateFormat('message-date-time', undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(at)
}
