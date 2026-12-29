// Where `adea serve` keeps the state of its Dev Runtime and its Pi Roam, and whose it is: the server's
// own durable guest identity, whatever workspace it serves.
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

import {
  createCloudIdentityVerifier,
  createDesktopIdentityAuthority,
} from '../dev-runtime/channel/identity'
import { loadDeviceKey } from '../device-key'
import { windowsOwnerAcl } from '../windows-owner-acl'
import { CLI_SHELL_ORIGIN } from './sign-in'

export function headlessPlace(input: Readonly<{ serveDataDir: string; cloudOrigin: string }>) {
  // The serve lock serializes writers. This child directory keeps desktop and
  // server Dev state separate even when they share the direct-pair grant store.
  const dataDir = join(realpathSync.native(input.serveDataDir), 'dev-host')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dataDir).isDirectory())
    throw new Error('the headless state root must be a directory')
  if (process.platform === 'win32') windowsOwnerAcl().restrict(dataDir, 'directory')
  else chmodSync(dataDir, 0o700)
  // Queued follow-ups and prompt attachments are sealed under the device key. The desktop app makes
  // it at its first start; here nothing else would.
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(stateDir).isDirectory())
    throw new Error('the headless device key must be in a directory')
  loadDeviceKey(join(stateDir, 'device.key'))
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: createCloudIdentityVerifier({
      cloudOrigin: input.cloudOrigin,
      shellOrigin: CLI_SHELL_ORIGIN,
    }),
    readSession: () => null,
  })
  return { dataDir, identity }
}
