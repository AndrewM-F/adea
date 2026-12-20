// The host id a machine pairs with, so every install of Adea on one computer (the desktop app,
// `adea serve`, an older pairing) lists as one machine in Settings › Machines › Your machines.
//
// It is a SHA-256 of the operating system's own machine id (/etc/machine-id on Linux, the
// IOPlatformUUID on macOS, the MachineGuid on Windows) salted with the workspace id. The raw id is
// read here and never leaves this module: only the digest is sent, and the workspace salt means two
// workspaces see two unrelated digests for the same computer.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Where the machine id comes from; tests and platforms without one pass their own. */
export type MachineIdSource = () => string | undefined

type Run = (command: string, args: readonly string[]) => string
type Read = (path: string) => string

const runCommand: Run = (command, args) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2_000,
    windowsHide: true,
  })
const readText: Read = (path) => readFileSync(path, 'utf8')

/** A machine id as the OS stores it: hex, dashes or letters, of a sane length. */
function normalized(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase()
  return trimmed && /^[0-9a-z-]{8,128}$/.test(trimmed) ? trimmed : undefined
}

function attempt(read: () => string | undefined): string | undefined {
  try {
    return normalized(read())
  } catch {
    return undefined
  }
}

/** This computer's OS machine id, or undefined when the platform has none or it cannot be read. */
export function readOsMachineId(
  platform: NodeJS.Platform = process.platform,
  run: Run = runCommand,
  read: Read = readText
): string | undefined {
  switch (platform) {
    case 'linux':
      return (
        attempt(() => read('/etc/machine-id')) ?? attempt(() => read('/var/lib/dbus/machine-id'))
      )
    case 'darwin':
      return attempt(
        () =>
          /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(
            run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
          )?.[1]
      )
    case 'win32':
      return attempt(
        () =>
          /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(
            run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'])
          )?.[1]
      )
    default:
      return undefined
  }
}

let cached: { value: string | undefined } | undefined

/** The OS machine id, read once per process (a spawn on macOS and Windows). */
export const osMachineId: MachineIdSource = () => {
  cached ??= { value: readOsMachineId() }
  return cached.value
}

/** The host id this machine pairs with in one workspace: a salted digest, never the raw id. */
export function hostIdFor(workspaceId: string, machineId: string): string {
  return createHash('sha256').update(`adea-host-id:v1\0${workspaceId}\0${machineId}`).digest('hex')
}
