// Closes the Roam session behind a conversation that other people write in: a chat app's (Telegram,
// Slack, Discord) and a signed-in group's. Its agent gets no tools, files, memory or MCP servers, and
// no other session's agent can read it or write to it.
//
// The session takes nothing from the places above it but the one provider its model uses. So what
// is added to the workspace later does not reach it either.
import { createHash } from 'node:crypto'

/** The Pi host keeps conversations with this start apart from every private one. */
const OUTSIDE = 'conv_e4087e10609a4c22'
export const isOutsideConversation = (ref: string): boolean => ref.startsWith(OUTSIDE)
/** The closed conversation of one person's part in a group. Each asker has their own. */
export const closedConversation = (ref: string, askerPrincipalId: string): string =>
  OUTSIDE +
  createHash('sha256')
    .update(JSON.stringify([ref, askerPrincipalId]))
    .digest('hex')
    .slice(0, 48)

/** The agent itself, and the network for agent messages, which only its own switch hides. A private
 * session takes no first message from it, and its tools need the code tool, which is off. */
const HARMLESS: ReadonlySet<unknown> = new Set(['pi.sessions.agent', 'pi.agent-to-agent.messages'])

type Row = Readonly<Record<string, unknown>>
export type RoamModel = Readonly<{ provider: string; model: string; thinking: string }>

export type ClosedSessionPort = Readonly<{
  call: (op: string, input: unknown) => Promise<unknown>
  /** The first value of a watch that `take` accepts, or null when none came in time. */
  read: <T>(op: string, input: unknown, take: (value: Row) => T | undefined) => Promise<T | null>
}>

const rowsOf = (settings: Row): Row[] => (Array.isArray(settings.settings) ? settings.settings : [])
const applying = (settings: Row) => rowsOf(settings).filter(({ state }) => state === 'applies')
const placeOf = (settings: Row) => (settings.place ?? {}) as Row

/** What still has to go for the session to be closed. */
const open = (settings: Row, provider: string) =>
  applying(settings).filter(({ kind, thing }) => !HARMLESS.has(kind) && thing !== provider)
const closed = (settings: Row, provider: string): boolean =>
  placeOf(settings).inherits === false &&
  placeOf(settings).private === true &&
  applying(settings).some(({ thing }) => thing === provider) &&
  open(settings, provider).length === 0

/**
 * Closes the session and gives it the workspace's model. Run it before each message: what is
 * already right is only read. False when something still applies that must not, and then nothing
 * may be sent there.
 */
export async function closeRoamSession(
  roam: ClosedSessionPort,
  { session, conversation }: RoamModelPlace,
  model: RoamModel
): Promise<boolean> {
  const at = { place: session }
  const settings = (fit: (value: Row) => boolean) =>
    roam.read('places.settings', at, (value) =>
      value.kind === 'settings' && fit(value) ? value : undefined
    )
  const now = await settings(() => true)
  if (!now) return false
  if (!closed(now, model.provider)) {
    await roam.call('places.setInherits', { ...at, inherits: false })
    await roam.call('people.limitAccess', at)
    await roam.call('places.switchSetting', { ...at, thing: model.provider, on: true })
    // The provider of an earlier model, or what somebody turned on in this session alone.
    const left = await settings((value) => placeOf(value).inherits === false)
    for (const { thing, source } of left ? open(left, model.provider) : [])
      if (source === 'above') await roam.call('places.switchSetting', { ...at, thing, on: false })
    if (!(await settings((value) => closed(value, model.provider)))) return false
  }
  await keepRoamModel(roam, { session, conversation }, model)
  return true
}

type RoamModelPlace = Readonly<{ session: string; conversation: string }>

/** Nobody sees this session to choose a model in it, so ADEA sets it before each message. A
 * conversation that was answered keeps its model whatever the session's is, and Roam then tells the
 * session's, so what it tells is not asked. Set on the main conversation, it is the session's too. */
export async function keepRoamModel(
  roam: Pick<ClosedSessionPort, 'call'>,
  place: RoamModelPlace,
  model: RoamModel
): Promise<void> {
  const { session, conversation } = place
  await roam.call('sessions.setModel', { session, conversation, model })
}
