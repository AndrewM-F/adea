// Where `adea serve` keeps the state of its Dev Runtime and its Pi Roam, and whose it is: the server's
// own durable guest identity, whatever workspace it serves.
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

import {
  createCloudIdentityVerifier,
  createDesktopIdentityAuthority,
} from '../dev-runtime/channel/identity'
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
