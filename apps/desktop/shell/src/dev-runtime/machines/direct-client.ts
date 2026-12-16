import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import { createLanBrowser, type LanBrowser } from '../../lan/lan-discovery'
import type { DirectMachines } from '../../pi-device/direct-machines'
import type { ChannelAuthority } from '../channel/authority'
import { registerDirectMachinesRuntime } from './direct-register'
import { registerPeerRuntime } from './peer-register'

export function registerDirectMachineClient(input: {
  authority: ChannelAuthority
  scope: Scope
  direct: DirectMachines
  meta: MachineMeta
  lan?: LanBrowser
  outboundOnly?: boolean
}) {
  const lan = input.lan ?? createLanBrowser()
  registerDirectMachinesRuntime({ ...input, lan })
  const peer = registerPeerRuntime(input)
  return {
    dispose() {
      peer.dispose()
      if (!input.lan) lan.stop()
    },
  }
}
