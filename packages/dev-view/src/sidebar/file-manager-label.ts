/*
 * What "open this folder in the system file manager" is called on each platform. Finder exists on
 * macOS only: Windows calls it File Explorer, and Linux has no one file manager (#336 Q21).
 */
import { shortcutPlatform, type ShortcutPlatform } from '../shortcuts'

/** The menu label that opens a folder in the platform's file manager. */
export function openInFileManagerLabel(platform: ShortcutPlatform = shortcutPlatform()): string {
  if (platform === 'mac') return 'Open in Finder'
  if (platform === 'windows') return 'Show in Explorer'
  return 'Open in file manager'
}

/** The label that shows a project's folder in the platform's file manager. */
export function revealInFileManagerLabel(platform: ShortcutPlatform = shortcutPlatform()): string {
  return platform === 'mac' ? 'Reveal in Finder' : openInFileManagerLabel(platform)
}
