import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { buildNumber, shellIdentity } from '../src/channels.ts'

// Writes the chosen build's identity where the native projects and the offline page read it. The
// Capacitor CLI runs it before every copy; the three files are not committed.
const root = resolve(import.meta.dirname, '..')
const shell = shellIdentity(process.env)
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  version: string
}
const values = {
  OCTY_APP_ID: shell.appId,
  OCTY_APP_NAME: shell.appName,
  OCTY_SCHEME: shell.scheme,
  OCTY_HOST: shell.host,
  OCTY_VERSION: version,
  OCTY_BUILD: String(buildNumber(version)),
}
const lines = (separator: string) =>
  `${Object.entries(values)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join('\n')}\n`

writeFileSync(resolve(root, 'android/channel.properties'), lines('='))
writeFileSync(resolve(root, 'ios/channel.xcconfig'), lines(' = '))
writeFileSync(
  resolve(root, 'www/origin.js'),
  `globalThis.octyOrigin = ${JSON.stringify(shell.origin)}\n`
)
