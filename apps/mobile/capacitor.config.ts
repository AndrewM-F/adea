import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import type { CapacitorConfig } from '@capacitor/cli'

import { shellIdentity } from './src/channels.ts'

const shell = shellIdentity(process.env)
// Android registers for notifications through Firebase, and crashes without its file.
const firebase = existsSync(resolve(import.meta.dirname, 'android/app/google-services.json'))
const debuggable = shell.channel === 'dev'

const config: CapacitorConfig = {
  appId: shell.appId,
  appName: shell.appName,
  webDir: 'www',
  // Plugin calls can carry a link or a shared text, so only the dev app logs them.
  loggingBehavior: debuggable ? 'debug' : 'none',
  // No `allowNavigation`: the plugins answer this origin alone, and every other link leaves the app.
  // Plain http for the dev app is a manifest value (`octyCleartext`): Capacitor's own `cleartext`
  // rewrites committed Android files on every sync.
  server: {
    url: shell.origin,
    errorPath: 'index.html',
  },
  android: {
    allowMixedContent: false,
    appendUserAgent: shell.userAgent(firebase),
    webContentsDebuggingEnabled: debuggable,
  },
  ios: {
    contentInset: 'never',
    appendUserAgent: shell.userAgent(true),
    webContentsDebuggingEnabled: debuggable,
  },
  plugins: {
    // Octy shows its own notice while it is on screen.
    PushNotifications: { presentationOptions: [] },
    SystemBars: { insetsHandling: 'native', initialViewportFitValueHint: 'cover' },
  },
}

export default config
