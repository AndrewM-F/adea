/** Messages between the agents of one workspace. Implemented by the Roam bridge's `ops/agent-messages.ts`. */

export type RoamAgentMessages = Readonly<{
  on: boolean
  /** Agents may read each other's final answers. */
  read: boolean
  /** Agents may stop each other's runs. */
  stop: boolean
  /** False until Adea has set this workspace; Roam's own default is on. */
  chosen: boolean
}>

export type RoamSessionInbox = Readonly<{
  /** `replies`: only sessions this one wrote to may write back, once for each message. */
  inbox: 'open' | 'replies'
  set: boolean
  private: boolean
}>

export type RoamAgentMessage = Readonly<{
  entry: number
  from: Readonly<{ session: string; name: string }>
  text: string
}>

type Nothing = Readonly<Record<string, never>>

export interface RoamAgentMessagesOps {
  'agentMessages.status': { mode: 'call'; input: Nothing; output: RoamAgentMessages }
  /** Turns Roam's own default off where nobody chose yet. Must run before a workspace's first agent. */
  'agentMessages.prepare': { mode: 'call'; input: Nothing; output: RoamAgentMessages }
  'agentMessages.turnOff': { mode: 'call'; input: Nothing; output: RoamAgentMessages }
  'agentMessages.turnOn': {
    mode: 'call'
    input: Readonly<{ read: boolean; stop: boolean }>
    output: RoamAgentMessages
  }
  'agentMessages.inbox': {
    mode: 'call'
    input: Readonly<{ session: string }>
    output: RoamSessionInbox
  }
  'agentMessages.setInbox': {
    mode: 'call'
    input: Readonly<{ session: string; inbox: 'open' | 'replies' }>
    output: RoamSessionInbox
  }
  /** Newest first; `next` goes in as `before` for the page after. */
  'agentMessages.received': {
    mode: 'call'
    input: Readonly<{ session: string; limit: number; before?: number }>
    output: Readonly<{ messages: readonly RoamAgentMessage[]; next?: number }>
  }
}
