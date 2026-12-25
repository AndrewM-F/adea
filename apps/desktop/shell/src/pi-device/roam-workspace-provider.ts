// The Roam model provider for chats the workspace pays for. It points Roam at Control Plane's
// metered model endpoint, which admits and settles every request; the provider key stays there.
// Roam starts requests by itself (subagents, retries, a resend after a crash), so nothing here is
// the spending limit. This file only gives Roam an address and a short-lived ticket.
//
// roam-workspace-launch.ts uses it, behind the `roamTurns` setting.
import { rmSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { writeFileDurably } from '../durable-file'

/** The entry's name in Roam's `models.json`. Every other entry is the person's own. */
export const ROAM_WORKSPACE_PROVIDER = 'adea-workspace'

export type RoamWorkspaceModel = Readonly<{
  /** The alias the endpoint knows. It must match the alias the ticket names. */
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning?: boolean
  images?: boolean
}>

export type RoamWorkspaceProvider = Readonly<{
  /** The endpoint's base address, without `/chat/completions`. */
  baseUrl: string
  /** The file `createRoamWorkspaceTicket` keeps current. */
  ticketPath: string
  model: RoamWorkspaceModel
}>

const LOOPBACK = new Set(['127.0.0.1', '[::1]'])

function checkedBaseUrl(value: string): string {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
  )
    throw new Error('ROAM_WORKSPACE_ENDPOINT_INVALID')
  return url.href.replace(/\/$/, '')
}

/**
 * Roam runs the key command for every request, so a renewed ticket is picked up at once and a
 * removed one stops the next request. The ticket itself is never written into Roam's own files.
 */
function keyCommand(ticketPath: string, platform: NodeJS.Platform): string {
  // Roam's shell and quoting on Windows have not been checked, and Roam does not launch there yet.
  if (platform === 'win32') throw new Error('ROAM_WORKSPACE_PLATFORM_UNSUPPORTED')
  if (!isAbsolute(ticketPath) || /[\0\r\n]/.test(ticketPath))
    throw new Error('ROAM_WORKSPACE_TICKET_PATH_INVALID')
  return `!/bin/cat '${ticketPath.replaceAll("'", `'\\''`)}'`
}

function providerEntry(provider: RoamWorkspaceProvider, platform: NodeJS.Platform) {
  const { model } = provider
  return {
    baseUrl: checkedBaseUrl(provider.baseUrl),
    api: 'openai-completions',
    apiKey: keyCommand(provider.ticketPath, platform),
    models: [
      {
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning ?? false,
        input: model.images === true ? ['text', 'image'] : ['text'],
      },
    ],
    // Sends the conversation's id, so the same words in two conversations are two messages.
    compat: { sendSessionAffinityHeaders: true, supportsUsageInStreaming: true },
  }
}

/**
 * Roam's `models.json` with the workspace provider set, or taken out for `undefined`. Everything
 * else in the file is kept. A file that cannot be read as plain JSON is left for the person to fix.
 */
export function withRoamWorkspaceProvider(
  current: string | undefined,
  provider: RoamWorkspaceProvider | undefined,
  platform: NodeJS.Platform = process.platform
): string {
  const file = readObject(current ?? '{}')
  const others = Object.fromEntries(
    Object.entries(file['providers'] === undefined ? {} : asObject(file['providers'])).filter(
      ([name]) => name !== ROAM_WORKSPACE_PROVIDER
    )
  )
  const providers =
    provider === undefined
      ? others
      : { ...others, [ROAM_WORKSPACE_PROVIDER]: providerEntry(provider, platform) }
  return `${JSON.stringify({ ...file, providers }, null, 2)}\n`
}

/**
 * The two device policy files that leave the workspace provider as the only one. An administrator
 * installs them in the system's policy folder. They bind only people who can change neither that
 * folder nor Roam's program files, so they are a rule about models and not a spending limit.
 *
 * @public For the managed-device guide and the launch owner.
 */
export function roamWorkspaceDevicePolicy(
  provider: RoamWorkspaceProvider,
  platform: NodeJS.Platform = process.platform
): Readonly<{ 'pi.json': string; 'models.json': string }> {
  return {
    'pi.json': `${JSON.stringify(
      {
        plugins: { ownFolder: false, allowSources: [] },
        kinds: { 'pi.providers.model-provider': { make: 'listed' } },
      },
      null,
      2
    )}\n`,
    'models.json': withRoamWorkspaceProvider(undefined, provider, platform),
  }
}

export type RoamWorkspaceTicket = Readonly<{
  ticket: string
  expiresAt: string
  /** Ends this ticket at the server, before it runs out. */
  end?: () => Promise<void>
}>

/** A clear no, unlike a server that could not be reached: asking again now can't help. */
export class RoamWorkspaceRefused extends Error {
  constructor() {
    super('ROAM_WORKSPACE_REFUSED')
  }
}

/** Never fails: a ticket that can't be ended runs out by itself. */
const end = async (ticket: RoamWorkspaceTicket) => {
  await ticket.end?.().catch(() => undefined)
}

const TICKET = /^[\x21-\x7e]{1,4096}$/
const RETRY_MS = 15_000
const MINIMUM_REFRESH_MS = 1_000

/**
 * Keeps the ticket file current: a new ticket at half of each lifetime, and no file once stopped or
 * once the current ticket has run out. `issue` asks Control Plane as the signed-in person. Stopping
 * also ends every ticket that was given out and is still valid; one that can't be ended runs out.
 */
export function createRoamWorkspaceTicket(
  options: Readonly<{
    path: string
    issue: () => Promise<RoamWorkspaceTicket>
    /** `issue` threw `RoamWorkspaceRefused`. No other try is scheduled. */
    refused?: () => void
    now?: () => number
  }>
): Readonly<{ refresh: () => Promise<boolean>; stop: () => Promise<void> }> {
  const now = options.now ?? Date.now
  let timer: ReturnType<typeof setTimeout> | undefined
  let expiresAt = 0
  let generation = 0
  // Roam may have read an earlier ticket just before it was renewed, so that one is kept until it
  // has run out or this stops.
  let held: { until: number; end: () => Promise<void> }[] = []

  const remove = () => rmSync(options.path, { force: true })
  const schedule = (delayMs: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), Math.max(MINIMUM_REFRESH_MS, delayMs))
    timer.unref?.()
  }
  /** Whether a usable ticket is in place. Never throws: the next try is already scheduled. */
  async function refresh(): Promise<boolean> {
    const mine = ++generation
    try {
      const next = await options.issue()
      const until = Date.parse(next.expiresAt)
      if (!TICKET.test(next.ticket) || !(until > now())) throw new Error('ticket')
      // Stopped, or a newer refresh began, while Control Plane was answering.
      if (mine !== generation) {
        await end(next)
        return false
      }
      held = held.filter(({ until: at }) => at > now())
      held.push({ until, end: () => end(next) })
      writeFileDurably(options.path, next.ticket, { mode: 0o600 })
      expiresAt = until
      schedule((until - now()) / 2)
      return true
    } catch (error) {
      if (mine !== generation) return false
      if (error instanceof RoamWorkspaceRefused && options.refused) {
        options.refused()
        return false
      }
      const usable = expiresAt > now()
      if (!usable) remove()
      schedule(usable ? Math.min(RETRY_MS, expiresAt - now()) : RETRY_MS)
      return usable
    }
  }
  return {
    refresh,
    async stop() {
      generation += 1
      expiresAt = 0
      clearTimeout(timer)
      remove()
      const ending = held.filter(({ until }) => until > now())
      held = []
      await Promise.all(ending.map((ticket) => ticket.end()))
    },
  }
}

function readObject(text: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('ROAM_MODELS_FILE_UNREADABLE')
  }
  return asObject(value)
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('ROAM_MODELS_FILE_UNREADABLE')
  return value as Record<string, unknown>
}
