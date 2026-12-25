// The person's phones and browsers as a background-update destination (adea#431). ADEA only tells
// Adea that something happened: its kind, and a hash that names the event so a repeat sends nothing
// twice. No title, name, path or id of this machine's work leaves it, and Adea sends to the devices
// that turned notifications on in Octy, each by its own choices.
import { createHash, randomUUID } from 'node:crypto'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'

import type { ActivityDestination } from './activity-delivery'

type Post = (path: string, body: unknown) => Promise<{ status: number }>

/** Waits between tries: a computer that just woke often has no network yet. */
const RETRY_MS = [5_000, 60_000, 10 * 60_000]

/** A finished turn of Octy or an agent is its answer, which Octy's Replies switch is about. */
const kindOnPhones = ({ source, kind }: ActivityEvent) =>
  source === 'agent' && kind === 'completed' ? 'reply' : kind

export function createPhoneActivityDestination(input: {
  /** The signed-in transport to Adea; nothing while signed out. */
  cloud: () => Post | undefined
  /** Names the sign-in; it stays when the credential is renewed. */
  session: () => string | undefined
  wait?: (ms: number) => Promise<void>
}): ActivityDestination {
  const wait =
    input.wait ??
    ((ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms).unref?.()
      }))

  async function post(body: Readonly<{ kind: string; eventKey: string }>) {
    const session = input.session()
    for (const pause of [0, ...RETRY_MS]) {
      if (pause) await wait(pause)
      // Read again each time: the person may have signed out, or in as someone else, whose
      // phones this is not for.
      const send = input.cloud()
      if (!send || input.session() !== session) return
      const status = await send('/api/v1/account/push/activity', body).then(
        (answer) => answer.status,
        () => 0
      )
      if (status !== 0 && status !== 429 && status < 500) return
    }
  }

  return {
    id: 'phones',
    ownChoices: true,
    state: () => (input.cloud() ? 'ready' : 'muted'),
    send({ event }) {
      if (!input.cloud()) return false
      const name = event ? JSON.stringify([event.scopeKey, event.id]) : randomUUID()
      void post({
        kind: event ? kindOnPhones(event) : 'summary',
        eventKey: createHash('sha256').update(name).digest('base64url'),
      })
      return true
    },
  }
}
