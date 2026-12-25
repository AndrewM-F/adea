import type { RoamError } from '@adea-ai/types/roam/core'
import type { RoamLocation, RoamMachine, RoamSshAddress } from '@adea-ai/types/roam/machines'

/** What went wrong with a machine, and what to do about it. */
export function machineErrorCopy(error: unknown): string {
  const { code, reason } = (error ?? {}) as Partial<RoamError>
  switch (reason) {
    case 'host_key':
      return code === 'refused'
        ? 'Check and trust the host key first.'
        : 'The machine’s host key changed. Check the new key in Settings › Machines before you go on.'
    case 'sign_in':
      return 'The machine refused the sign-in. Check its SSH key and user.'
    case 'host':
      return 'The host didn’t answer. Check the address, and that SSH is on there.'
    case 'windows':
      return 'SSH machines aren’t available on Windows yet.'
    case 'ssh':
      return 'This computer has no SSH client. Install OpenSSH, then try again.'
    case 'machine':
      return code === 'forbidden'
        ? 'You can see this machine but not work on it.'
        : code === 'not_found'
          ? 'That machine is no longer in this workspace. Pick another.'
          : 'The machine can’t be reached now. Nothing was changed.'
    case 'agents':
      return 'Agents may not work on that machine in this workspace.'
    case 'folder':
      return 'That folder can’t be opened on that machine. Nothing was changed.'
    case 'inherited':
      return 'This machine is set outside this workspace. Change it there.'
    default:
  }
  if (code === 'forbidden') return 'Your role here doesn’t allow that.'
  if (code === 'unavailable') return 'Pi Roam isn’t running. Check the machine again once it is.'
  return 'That didn’t work. Try again.'
}

/** Why a machine can't be picked; undefined when it can. */
export function machineBlockedCopy(machine: RoamMachine): string | undefined {
  if (machine.access !== 'use') return 'View only'
  if (!machine.agentsWork) return 'Agents not allowed'
  return undefined
}

/** The pill's short text: never a sentence, because it does not wrap. */
export function locationText(location: RoamLocation | undefined): string {
  if (!location) return 'Machine'
  if (location.kind === 'none') return 'No machine'
  if (location.state === 'missing') return 'Removed machine'
  return location.name ?? 'Machine'
}

export function locationNotice(location: RoamLocation | undefined): string | undefined {
  if (location?.kind !== 'machine') return undefined
  if (location.state === 'missing')
    return 'The machine this chat worked on was removed. Pick another.'
  if (location.state === 'denied') return 'You can no longer work on this machine. Pick another.'
  if (location.state === 'unavailable') return 'This machine couldn’t be reached last time.'
  return undefined
}

/** `user@host:port`, as SSH takes it; undefined when it isn't an address. */
export function parseSshAddress(text: string): RoamSshAddress | undefined {
  const match =
    /^(?:([^\s@:-][^\s@:]*)@)?(\[[0-9a-fA-F:.%]+\]|[^\s@:-][^\s@:]*)(?::(\d{1,5}))?$/.exec(
      text.trim()
    )
  if (!match?.[2]) return undefined
  const port = match[3] === undefined ? undefined : Number(match[3])
  if (port !== undefined && (port < 1 || port > 65_535)) return undefined
  return {
    host: match[2].replace(/^\[|\]$/g, ''),
    ...(match[1] === undefined ? {} : { user: match[1] }),
    ...(port === undefined ? {} : { port }),
  }
}

export function sshAddressText({ host, port, user }: RoamSshAddress): string {
  const at = host.includes(':') ? `[${host}]` : host
  return `${user ? `${user}@` : ''}${at}${port && port !== 22 ? `:${port}` : ''}`
}
