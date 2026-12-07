// The privacy usage descriptions in ADEA's Info.plist. macOS lists an app under System Settings ›
// Privacy & Security › Microphone only after the app asked, and TCC refuses the ask outright
// (no prompt, no row, and a process that touches the device without one is killed) when the
// responsible app's Info.plist has no usage description for it. ADEA's microphone ask comes from
// its own process (src/mac-permissions-native.ts) and the Voice helpers it starts, which macOS
// attributes to ADEA, so the keys must be on the main bundle. Electrobun writes the bundle's
// Info.plist; this postBuild step adds the keys before signing (secure-windows-build.ts).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

export const PRIVACY_USAGE_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  NSMicrophoneUsageDescription: 'ADEA uses the microphone for dictation and voice input.',
  NSSpeechRecognitionUsageDescription: 'ADEA turns your speech into text for dictation.',
  NSAppleEventsUsageDescription: 'ADEA scripts apps on this Mac when you ask an agent to.',
  // Add machine › Nearby asks the LAN for ADEA machines (src/lan/lan-discovery.ts); macOS asks
  // the person before an app sends anything to its local network.
  NSLocalNetworkUsageDescription: 'ADEA looks for your other ADEA machines on this network.',
})

function xmlEscape(value: string): string {
  // nosemgrep: javascript.audit.detect-replaceall-sanitization.detect-replaceall-sanitization - escapes fixed copy for an XML plist, ampersand first; not HTML sent to a browser
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/**
 * The XML plist with every missing usage description added at the end of its top-level dict. A
 * key the plist already has keeps its value. Throws on a plist this cannot edit as text.
 */
export function withPrivacyUsageDescriptions(
  plist: string,
  descriptions: Readonly<Record<string, string>> = PRIVACY_USAGE_DESCRIPTIONS
): string {
  const end = plist.lastIndexOf('</dict>')
  if (!plist.includes('<plist') || end < 0) throw new Error('Info.plist is not an XML plist')
  const missing = Object.entries(descriptions).filter(
    ([key]) => !plist.includes(`<key>${key}</key>`)
  )
  if (missing.length === 0) return plist
  const entries = missing
    .map(([key, value]) => `\t<key>${key}</key>\n\t<string>${xmlEscape(value)}</string>\n`)
    .join('')
  return `${plist.slice(0, end)}${entries}${plist.slice(end)}`
}

/** Adds the descriptions to each top-level `.app` under `root`; returns the plists changed. */
export async function addPrivacyUsageDescriptions(root: string): Promise<string[]> {
  const changed: string[] = []
  const pending = [{ path: root, depth: 0 }]
  while (pending.length) {
    const { path, depth } = pending.pop()!
    const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const child = join(path, entry.name)
      if (entry.name.endsWith('.app')) {
        // The app's own Info.plist only: nested helper apps are not what TCC attributes to.
        const plist = join(child, 'Contents', 'Info.plist')
        if (!existsSync(plist)) continue
        const before = readFileSync(plist, 'utf8')
        const after = withPrivacyUsageDescriptions(before)
        if (after !== before) {
          writeFileSync(plist, after)
          changed.push(plist)
        }
      } else if (depth < 4) {
        pending.push({ path: child, depth: depth + 1 })
      }
    }
  }
  return changed
}
