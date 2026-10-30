// release:qualify-upgrade: install the newest earlier release on this hosted
// runner, apply this release's signed update, and observe the new version start.
import { qualifyUpgradeCommand } from '@adea-ai/app-framework/installer-upgrade-command'
import { platformArguments, releaseConfig } from './release-identity'

const { platform, directory, tag } = platformArguments()
const config = await releaseConfig()
if (process.env.ADEA_APP_RENDERER && process.env.ADEA_APP_RENDERER !== 'cef')
  throw new Error('Release workflow renderer does not match the CEF application renderer')
const receipt = await qualifyUpgradeCommand({
  env: process.env,
  config,
  tag,
  platform,
  renderer: 'cef',
  directory,
  onStage: (stage) => console.log(`upgrade: ${stage}`),
})
console.log(
  receipt ? `Upgrade from ${receipt.from.tag} qualified` : 'No earlier release to upgrade from'
)
