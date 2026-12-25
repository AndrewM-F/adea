import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { offlinePage, shellIdentity } from '../src/channels.ts'

// Puts the build's web address into the offline page of the app that was just copied. The page holds
// it itself because Android serves no other local file while the app opens a web address.
const COPIES: Readonly<Record<string, string>> = {
  android: 'android/app/src/main/assets/public/index.html',
  ios: 'ios/App/App/public/index.html',
}
const copy = COPIES[process.env.CAPACITOR_PLATFORM_NAME ?? '']
if (copy) {
  const file = resolve(import.meta.dirname, '..', copy)
  writeFileSync(file, offlinePage(readFileSync(file, 'utf8'), shellIdentity(process.env).origin))
}
