// release:qualify: execute the staged installer on this hosted runner, observe
// the installed app offline, and stage the platform's installer receipt.
import { qualifyInstallerCommand } from '@adea-ai/app-framework/installer-qualification-command'
import { platformArguments, releaseConfig } from './release-identity'

const { platform, directory, tag } = platformArguments()
const config = await releaseConfig()
if (process.env.ADEA_APP_RENDERER && process.env.ADEA_APP_RENDERER !== 'cef')
  throw new Error('Release workflow renderer does not match the CEF application renderer')
await qualifyInstallerCommand({
  env: process.env,
  config,
  tag,
  platform,
  renderer: 'cef',
  directory,
})
console.log('Installer qualification receipt staged')
