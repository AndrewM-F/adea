// Stands a test's fake host in for Pi Roam, so a test of the local agent scripts what a turn answers
// without a Roam. What the agent asks of Roam itself is tested in roam-turns.test.ts.
import type { LocalHostSession, LocalHostTarget } from '../../shell/src/local-agent/host-session'
import type { LocalAgentOptions } from '../../shell/src/local-agent/service'
import { openLocalHostSession } from './host-session'

type Host = LocalHostTarget & Readonly<{ ready?(): boolean }>
type Engine = LocalAgentOptions['roamTurns']
type Fetch = Readonly<{ fetchImpl?: typeof fetch }>

/** One paired machine's session, or this machine's, opened when first asked and again if it failed. */
function lazy(
  open: () => Promise<LocalHostSession>,
  ids: Pick<LocalHostSession, 'workspaceId' | 'principalId' | 'deviceId'>
) {
  let opened: Promise<LocalHostSession> | undefined
  const session = () => {
    opened ??= open().catch((error) => {
      opened = undefined
      throw error
    })
    return opened
  }
  const client = (name: 'lead' | 'approvals') =>
    new Proxy({} as LocalHostSession['lead'], {
      get: (_target, method: string) =>
        method === 'then'
          ? undefined
          : async (...args: unknown[]) => {
              const found = (await session())[name] as unknown as Record<
                string,
                (...given: unknown[]) => unknown
              >
              return found[method]!(...args)
            },
    })
  return {
    ...ids,
    keyring: undefined as never,
    call: async (input) => (await session()).call(input),
    lead: client('lead'),
    approvals: client('approvals'),
  } satisfies LocalHostSession
}

/** Turns that run in the fake host `host` gives, while it gives one. */
export function standInEngine(
  host: () => Host | undefined = () => undefined,
  options: Fetch = {}
): Engine {
  return {
    answersChatApps: () => false,
    available: () => {
      const running = host()
      return Boolean(running) && (running!.ready?.() ?? true)
    },
    open: (scope: Parameters<Engine['open']>[0]) =>
      lazy(async () => {
        const target = host()
        if (!target) throw new Error('LOCAL_HOST_DOWN')
        return openLocalHostSession(target, { ...options, content: scope.content })
      }, scope),
  } as unknown as Engine
}

/** Turns answered by the lead client a test scripts itself, here and on a paired machine. */
export function scriptedEngine(
  session: (machineId?: string) => object,
  available: () => boolean = () => true
): Engine {
  const at = (machineId?: string) => ({
    open: (scope: object) => ({ ...scope, ...session(machineId) }),
  })
  return { available, answersChatApps: available, ...at(), paired: { at } } as unknown as Engine
}
