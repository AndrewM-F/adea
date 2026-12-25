// Stages Pi Roam's bridge for the shell build. `bun apps/desktop/scripts/roam-bridge.ts pin <commit>`
// points the pin at another commit of the plugins repository; without arguments it stages the pin.
//
// The implementation lives in the host module scripts/desktop/roam-bridge.ts, where its IO runs on
// Effect.
import { pinRoamBridge, stageRoamBridge } from '../../../scripts/desktop/roam-bridge.ts'

export * from '../../../scripts/desktop/roam-bridge.ts'

if (import.meta.main) {
  const [command, commit] = process.argv.slice(2)
  if (command === 'pin') console.log(await pinRoamBridge(commit ?? ''))
  else console.log(await stageRoamBridge({ source: process.env.ADEA_ROAM_BRIDGE_SOURCE }))
}
