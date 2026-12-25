import type { CapacitorConfig } from '@capacitor/cli'

import { shellIdentity } from './src/channels.ts'

const shell = shellIdentity(process.env)
const debuggable = shell.channel === 'dev'

const config: CapacitorConfig = {
  appId: shell.appId,
  appName: shell.appName,
  webDir: 'www',
  // The web client reads the bridge version from here before it calls a plugin.
  appendUserAgent: shell.userAgent,
  // Plugin calls can carry a link or a shared text, so only the dev app logs them.
  loggingBehavior: debuggable ? 'debug' : 'none',
  // No `allowNavigation`: the plugins answer this origin alone, and every other link leaves the app.
  server: {
    url: shell.origin,
    cleartext: shell.cleartext,
    errorPath: 'index.html',
  },
  android: { allowMixedContent: false, webContentsDebuggingEnabled: debuggable },
  ios: { contentInset: 'never', webContentsDebuggingEnabled: debuggable },
  plugins: {
    SystemBars: { insetsHandling: 'native', initialViewportFitValueHint: 'cover' },
  },
}

export default config
