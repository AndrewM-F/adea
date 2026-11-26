// Electrobun postBuild hook, run before release hashing, packaging and signing.
// The framework's hook comes first: on Windows it removes the WebView2 arguments
// that disable browser security from the just-built runtime, and on every
// platform it replaces the bundled CEF helpers with the framework's build that
// exposes Electrobun's bridges to the main frame only. Adea then drops CEF's
// non-English locale packs (prune-cef-locales.ts) and, on macOS, adds its privacy usage
// descriptions to the app's Info.plist (privacy-usage-descriptions.ts).
import secureDesktopBuild from '@adea-ai/app-framework/desktop-build-hook'
import { addPrivacyUsageDescriptions } from './privacy-usage-descriptions'
import { pruneCefLocales } from './prune-cef-locales'

export default async function postBuild(): Promise<void> {
  await secureDesktopBuild()
  const root = process.env.ELECTROBUN_BUILD_DIR
  if (!root) throw new Error('Invalid Electrobun build context')
  const freed = await pruneCefLocales(root)
  if (freed) process.stdout.write(`Removed non-English CEF locales: ${freed} bytes\n`)
  if (process.platform === 'darwin')
    for (const plist of await addPrivacyUsageDescriptions(root))
      process.stdout.write(`Added privacy usage descriptions: ${plist}\n`)
}
