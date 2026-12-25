import type { RoamError } from '@adea-ai/types/roam/core'
import type { RoamMcpServer, RoamMcpTransport } from '@adea-ai/types/roam/mcp'

/** What went wrong with a server, and what to do about it. */
export function mcpErrorCopy(error: unknown): string {
  const { code, reason } = (error ?? {}) as Partial<RoamError>
  switch (reason) {
    case 'address':
      return 'Type a web address that starts with https:// or http://.'
    case 'address_credentials':
      return 'Take the password out of the address. Sign in to the server instead.'
    case 'program_approval':
      return 'Allow the program first.'
    case 'sign_in_address':
      return 'The server’s sign-in page isn’t secure, so it was not opened.'
    case 'inherited':
      return 'This server is set outside this workspace. Change it there.'
    case 'lives_here':
      return 'This server is set in this workspace. Remove it instead.'
    case 'config_file':
      return 'This server comes from a settings file. Change it there.'
    case 'cancelled':
      return 'The sign-in was cancelled.'
    default:
  }
  if (code === 'forbidden') return 'Your role here doesn’t allow that.'
  if (code === 'not_found') return 'That server is no longer in this workspace.'
  if (code === 'stale') return 'That sign-in is over. Start it again.'
  if (code === 'unavailable') return 'Pi Roam isn’t running. Check the server again once it is.'
  return 'That didn’t work. Try again.'
}

type Shown = Readonly<{
  tone: 'success' | 'pending' | 'warning' | 'danger' | 'neutral'
  label: string
  detail?: string
}>

/** Why a server is not reached. An unknown code gets no guess. */
function problemCopy(code: string, params: readonly unknown[]): string {
  switch (code) {
    case 'httpStatus':
      return `The server answered with error ${String(params[0])}. Check the address.`
    case 'notMcp':
      return 'That address doesn’t answer as an MCP server.'
    case 'unreachable':
      return 'The address can’t be reached.'
    case 'timedOut':
      return 'The server didn’t answer in time.'
    case 'closed':
      return 'The server ended the connection.'
    case 'exited':
      return 'The program stopped.'
    case 'noProgram':
      return 'The program wasn’t found, or can’t be started.'
    default:
      return 'The server can’t be used now.'
  }
}

export function serverState({ blocked, connection, enabled }: RoamMcpServer): Shown {
  if (!enabled) return { tone: 'neutral', label: 'Off' }
  if (blocked) return { tone: 'neutral', label: 'Not allowed' }
  if (!connection) return { tone: 'neutral', label: 'Not available' }
  const { problem, status } = connection
  const detail = problem ? { detail: problemCopy(problem.code, problem.params) } : {}
  if (status === 'connected') return { tone: 'success', label: 'Connected' }
  if (status === 'connecting') return { tone: 'pending', label: 'Connecting', ...detail }
  if (status === 'signIn') return { tone: 'warning', label: 'Needs sign-in' }
  return { tone: 'danger', label: 'Not connected', ...detail }
}

/** One line for the whole program, quoted wherever the words would run together. */
export function commandText(command: string, args: readonly string[]): string {
  return [command, ...args]
    .map((word) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : JSON.stringify(word)))
    .join(' ')
}

/** Lets a long address or path break on a phone instead of running under the controls. */
const breakable = (text: string) => text.replace(/[/.?&=_-]+/g, '$&\u200B')

export function serverAbout({ configFile, connection, from }: RoamMcpServer): string {
  const transport = connection?.transport
  const reached = !transport
    ? undefined
    : transport.kind === 'http'
      ? transport.url
      : commandText(transport.command, transport.args)
  const place = configFile
    ? 'From a settings file.'
    : from === null
      ? undefined
      : 'Set outside this workspace.'
  return [place, reached && breakable(reached)].filter(Boolean).join(' ')
}

export const sameTransport = (a: RoamMcpTransport, b: RoamMcpTransport) =>
  a.kind === 'http'
    ? b.kind === 'http' && a.url === b.url
    : b.kind === 'stdio' &&
      a.command === b.command &&
      (a.folder ?? '') === (b.folder ?? '') &&
      JSON.stringify(a.args) === JSON.stringify(b.args)
