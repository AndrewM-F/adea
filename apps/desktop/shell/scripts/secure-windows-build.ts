// Electrobun postBuild hook, run before release hashing, packaging and signing.
// The framework's hook comes first: on Windows it removes the WebView2 arguments
// that disable browser security from the just-built runtime, where CEF is bundled
// (Linux) it replaces the CEF helpers with the framework's build that exposes
// Electrobun's bridges to the main frame only, and from the framework release that
// carries it, it does the same for the macOS WKWebView and Windows WebView2 native
// wrappers (verify-release-payload.mjs refuses the stock ones). Adea then drops CEF's
// non-English locale packs (prune-cef-locales.ts; nothing to do without CEF), on Linux its symbol
// tables and second copies of its data files (slim-cef.ts), and on macOS adds its privacy usage
// descriptions to the app's Info.plist (privacy-usage-descriptions.ts). It also stops Electrobun's
// idle polling in the packaged main process (electrobun-idle-wakeups.ts). Last, because any later
// edit would break the seal, the
// developer app is re-signed with a stable local identity so macOS privacy grants survive
// rebuilds (developer-app-signing.ts).
import { isDeveloperApp } from '@adea-ai/app-framework/developer-app'
import secureDesktopBuild from '@adea-ai/app-framework/desktop-build-hook'
import { removeIdleWakeups } from './electrobun-idle-wakeups'
import { signDeveloperApp } from './developer-app-signing'
import { addPrivacyUsageDescriptions } from './privacy-usage-descriptions'
import { packageLinuxInstanceActivation } from './package-linux-instance-activation'
import { pruneCefLocales } from './prune-cef-locales'
import { slimLinuxCef } from './slim-cef'

export default async function postBuild(): Promise<void> {
  await secureDesktopBuild()
  const root = process.env.ELECTROBUN_BUILD_DIR
  if (!root) throw new Error('Invalid Electrobun build context')
  if (process.env.ELECTROBUN_OS === 'linux') await packageLinuxInstanceActivation(root)
  await removeIdleWakeups(root)
  const freed = await pruneCefLocales(root)
  if (freed) process.stdout.write(`Removed non-English CEF locales: ${freed} bytes\n`)
  if (process.env.ELECTROBUN_OS === 'linux') {
    const { duplicates, symbols } = await slimLinuxCef(root)
    process.stdout.write(
      `Slimmed CEF: ${symbols} bytes of symbols, ${duplicates} bytes of duplicate files\n`
    )
  }
  if (process.platform === 'darwin') {
    for (const plist of await addPrivacyUsageDescriptions(root))
      process.stdout.write(`Added privacy usage descriptions: ${plist}\n`)
    signDeveloperApp({ root, developerApp: isDeveloperApp() })
  }
}
