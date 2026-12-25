/*
 * Background work across the workspace's computers (adea#442). Each computer's agent host keeps
 * its own hold and admits its own schedules by it, while queued tasks are the workspace's and any
 * computer may start them. So a pause is kept once for the workspace, by Adea's relay, and every
 * window follows it: reading the hold brings this computer's host in line with the newest shared
 * change, and work starts only while neither of them is paused.
 */
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import {
  parsePiDeviceBackgroundHold,
  type PiDeviceBackgroundHold,
} from '@adea-ai/types/pi-device-relay'
import type { AutomationsService, BackgroundWorkHold } from '@adea-ai/workspace-ui/platform'

type Agent = Readonly<{ id: string; lead: boolean }>
type Applied = Readonly<{
  get(key: string): string | null
  set(key: string, value: string): void
}>

/** The newest shared change this computer's host was given, per workspace and agent. */
const APPLIED_KEY = 'adea.background-work-applied.v1'
const storedApplied: Applied = {
  get: (key) => globalThis.localStorage?.getItem(`${APPLIED_KEY}:${key}`) ?? null,
  set: (key, value) => globalThis.localStorage?.setItem(`${APPLIED_KEY}:${key}`, value),
}

/**
 * Statuses that mean this workspace has no shared hold for this person: signed out or a workspace
 * kept on this computer, or an older server. The computer's own hold is then the only one.
 */
const NOT_SHARED = new Set([401, 403, 404, 405])
const notShared = (error: unknown) =>
  error instanceof ApiClientError && NOT_SHARED.has(error.status)

const path = (workspaceId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/background`
const parsed = (value: unknown): PiDeviceBackgroundHold => {
  const hold = parsePiDeviceBackgroundHold(value)
  if (!hold) throw new Error('corrupt_state')
  return hold
}

/** What this computer may start: paused while either the workspace or its own host is. */
const both = (
  agent: Agent,
  shared: PiDeviceBackgroundHold,
  own: BackgroundWorkHold | undefined
): BackgroundWorkHold => {
  const { pausedAt: _pausedAt, ...rest } = own ?? {
    state: shared.state,
    revision: shared.revision,
    lead: agent.lead,
    finishing: 0,
  }
  const pausedAt =
    shared.state === 'paused' ? (shared.changedAt ?? undefined) : (own?.pausedAt ?? undefined)
  const state = shared.state === 'paused' || own?.state === 'paused' ? 'paused' : 'running'
  return {
    ...rest,
    state,
    revision: shared.revision,
    ...(state === 'paused' && pausedAt ? { pausedAt } : {}),
  }
}

export function sharedBackgroundWork(
  service: AutomationsService,
  client: Pick<AgentHqApiClient, 'relayJson'> | undefined,
  applied: Applied = storedApplied,
  /**
   * Whether the open workspace is kept on this computer. No relay knows it, so its own hold is the
   * only one: asking would leave queued tasks waiting for as long as Adea cannot be reached.
   */
  keptHere: () => boolean = () => false
): AutomationsService {
  const { background, setBackground } = service
  if (!client || !background || !setBackground) return service
  /** The shared hold, or undefined where there is none (or nobody changed it yet). */
  const readShared = async (workspaceId: string, agent: Agent) => {
    try {
      const hold = parsed(
        await client.relayJson<unknown>(
          `${path(workspaceId)}?agent=${encodeURIComponent(agent.id)}`,
          { method: 'GET' }
        )
      )
      return hold.revision > 0 ? hold : undefined
    } catch (error) {
      if (notShared(error)) return undefined
      throw error
    }
  }

  /**
   * Gives this computer's host the shared change it has not had yet. One made on this computer
   * alone since then stays: it can only hold more work, never less.
   */
  const follow = async (
    workspaceId: string,
    agent: Agent,
    shared: PiDeviceBackgroundHold,
    own: BackgroundWorkHold
  ): Promise<BackgroundWorkHold> => {
    const key = `${workspaceId}:${agent.id}`
    if (applied.get(key) === String(shared.revision)) return own
    const next =
      own.state === shared.state
        ? own
        : await setBackground(workspaceId, agent, shared.state, own.revision)
    applied.set(key, String(shared.revision))
    return next
  }

  const read = async (workspaceId: string, agent: Agent): Promise<BackgroundWorkHold> => {
    if (keptHere()) return background(workspaceId, agent)
    const [asked, host] = await Promise.allSettled([
      readShared(workspaceId, agent),
      background(workspaceId, agent),
    ])
    const own = host.status === 'fulfilled' ? host.value : undefined
    if (asked.status === 'rejected') {
      // Unreadable now. This computer's own pause still holds; anything else is unknown.
      if (own?.state === 'paused') return own
      throw asked.reason
    }
    const shared = asked.value
    if (!own) {
      // A pause holds queued tasks here whatever this computer's host can say.
      if (shared?.state === 'paused') return both(agent, shared, undefined)
      throw (host as PromiseRejectedResult).reason
    }
    if (!shared) return own
    // A host that did not take the change is asked again on the next read.
    return both(agent, shared, await follow(workspaceId, agent, shared, own).catch(() => own))
  }

  return Object.freeze({
    ...service,
    background: read,
    setBackground: async (workspaceId, agent, state, expectedRevision) => {
      if (keptHere()) return setBackground(workspaceId, agent, state, expectedRevision)
      try {
        await client.relayJson<unknown>(path(workspaceId), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: agent.id, state, expectedRevision }),
        })
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 409)
          throw new Error('AUTOMATION_BACKGROUND_REVISION_CONFLICT', { cause: error })
        if (!notShared(error)) throw error
        // Not shared, or not this member's to change for everyone: this computer's own hold.
        if (!(await readShared(workspaceId, agent)))
          return setBackground(workspaceId, agent, state, expectedRevision)
        const own = await background(workspaceId, agent)
        await setBackground(workspaceId, agent, state, own.revision)
      }
      const hold = await read(workspaceId, agent)
      if (hold.state !== state) throw new Error('background_not_changed')
      return hold
    },
  } satisfies AutomationsService)
}
