import { join } from 'node:path'

import {
  RESTART_DESKTOP_IN_FULL_MODE,
  type Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { createMachineMeta } from '../herdr-core/machine-meta'
import type { DirectMachines } from '../pi-device/direct-machines'
import type { ChannelAuthority } from './channel/authority'
import type { DesktopIdentityAuthority } from './channel/identity'
import { controlGrantSources, registerControlLinksRuntime } from './machines/control-register'
import { registerDirectMachineClient } from './machines/direct-client'
import { registerMachineMetaRuntime } from './machines/meta-register'
import { completeRuntimeRegistration } from './registration'

export function createClientOnlyDevRuntime(input: {
  authority: ChannelAuthority
  dataDir: string
  scope: Scope
  identity: DesktopIdentityAuthority
  direct: DirectMachines
}) {
  const { authority, scope, identity, direct } = input
  const meta = createMachineMeta({
    storePath: join(input.dataDir, 'dev-runtime', 'ssh', 'machines.json'),
  })
  authority.registerCommandProvider('dev.capability.snapshot', (command, channel) =>
    authority.capabilitySnapshot(command.scope, channel)
  )
  const client = registerDirectMachineClient({ authority, scope, direct, meta, outboundOnly: true })
  registerMachineMetaRuntime({
    authority,
    scope,
    meta,
    directIds: () => direct.list().map((machine) => machine.id),
  })
  registerControlLinksRuntime({
    authority,
    scope,
    grants: controlGrantSources({ dataDir: input.dataDir }),
    direct,
  })
  const stopRevoking = identity.onBindingChanged(() => authority.revokeAllChannels())
  return {
    registration: completeRuntimeRegistration(
      authority,
      'This operation is unavailable in client-only mode. Use a directly paired machine or restart ADEA in full mode.',
      { action: RESTART_DESKTOP_IN_FULL_MODE }
    ),
    dispose() {
      stopRevoking()
      client.dispose()
    },
  }
}
