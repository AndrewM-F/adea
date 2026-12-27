/**
 * Chords the operating system or a common desktop takes before an app sees them, so a shortcut on
 * one of these keys never reaches Adea. Adea's defaults stay clear of every entry for their
 * platform (a test holds them to it), and Settings warns when a person picks one, naming who owns
 * it so they can free it there or pick other keys.
 *
 * Linux has no single desktop, so its list is the union of GNOME, KDE Plasma, IBus input methods
 * and Hyprland as Omarchy configures it. Super (the Windows key) chords are left to the desktop as
 * a whole on Windows and Linux: Windows reserves them, and GNOME, KDE and Omarchy bind most of them.
 */
import type { Chord, ShortcutPlatform } from './shortcuts'

type Owned = Readonly<{ keys: string; owner: string; does: string }>

const MAC: readonly Owned[] = [
  { keys: 'cmd+space', owner: 'macOS', does: 'open Spotlight' },
  { keys: 'cmd+alt+space', owner: 'macOS', does: 'search in Finder' },
  { keys: 'ctrl+space', owner: 'macOS', does: 'switch input sources' },
  { keys: 'ctrl+alt+space', owner: 'macOS', does: 'switch input sources' },
  { keys: 'ctrl+cmd+space', owner: 'macOS', does: 'open the emoji picker' },
  { keys: 'cmd+tab', owner: 'macOS', does: 'switch apps' },
  { keys: 'cmd+shift+tab', owner: 'macOS', does: 'switch apps' },
  { keys: 'cmd+`', owner: 'macOS', does: 'switch windows' },
  { keys: 'cmd+h', owner: 'macOS', does: 'hide the app' },
  { keys: 'cmd+alt+h', owner: 'macOS', does: 'hide other apps' },
  { keys: 'cmd+m', owner: 'macOS', does: 'minimize the window' },
  { keys: 'cmd+alt+m', owner: 'macOS', does: 'minimize every window' },
  { keys: 'cmd+q', owner: 'macOS', does: 'quit the app' },
  { keys: 'cmd+alt+escape', owner: 'macOS', does: 'force quit apps' },
  { keys: 'cmd+shift+q', owner: 'macOS', does: 'log out' },
  { keys: 'ctrl+cmd+q', owner: 'macOS', does: 'lock the screen' },
  { keys: 'ctrl+cmd+f', owner: 'macOS', does: 'enter full screen' },
  { keys: 'cmd+alt+d', owner: 'macOS', does: 'show or hide the Dock' },
  { keys: 'cmd+shift+3', owner: 'macOS', does: 'take a screenshot' },
  { keys: 'cmd+shift+4', owner: 'macOS', does: 'take a screenshot' },
  { keys: 'cmd+shift+5', owner: 'macOS', does: 'take a screenshot' },
  { keys: 'cmd+shift+6', owner: 'macOS', does: 'take a screenshot' },
  { keys: 'ctrl+cmd+shift+3', owner: 'macOS', does: 'copy a screenshot' },
  { keys: 'ctrl+cmd+shift+4', owner: 'macOS', does: 'copy a screenshot' },
  { keys: 'cmd+shift+/', owner: 'macOS', does: 'open the Help menu' },
  { keys: 'ctrl+arrowleft', owner: 'macOS', does: 'switch Spaces' },
  { keys: 'ctrl+arrowright', owner: 'macOS', does: 'switch Spaces' },
  { keys: 'ctrl+arrowup', owner: 'macOS', does: 'open Mission Control' },
  { keys: 'ctrl+arrowdown', owner: 'macOS', does: 'show the app’s windows' },
  { keys: 'ctrl+f2', owner: 'macOS', does: 'focus the menu bar' },
  { keys: 'ctrl+f3', owner: 'macOS', does: 'focus the Dock' },
  { keys: 'cmd+f5', owner: 'macOS', does: 'turn VoiceOver on or off' },
  { keys: 'cmd+alt+f5', owner: 'macOS', does: 'open Accessibility shortcuts' },
  // A Mac's own Text Services: Cmd+Shift+A searches man pages in Terminal only, so it is not listed.
]

const WINDOWS: readonly Owned[] = [
  { keys: 'alt+tab', owner: 'Windows', does: 'switch windows' },
  { keys: 'alt+shift+tab', owner: 'Windows', does: 'switch windows' },
  { keys: 'ctrl+alt+tab', owner: 'Windows', does: 'switch windows' },
  { keys: 'alt+escape', owner: 'Windows', does: 'cycle windows' },
  { keys: 'alt+f4', owner: 'Windows', does: 'close the window' },
  { keys: 'alt+space', owner: 'Windows', does: 'open the window menu' },
  { keys: 'ctrl+escape', owner: 'Windows', does: 'open Start' },
  { keys: 'ctrl+shift+escape', owner: 'Windows', does: 'open Task Manager' },
  { keys: 'ctrl+alt+delete', owner: 'Windows', does: 'open the security screen' },
  { keys: 'ctrl+alt+arrowup', owner: 'Windows display drivers', does: 'rotate the screen' },
  { keys: 'ctrl+alt+arrowdown', owner: 'Windows display drivers', does: 'rotate the screen' },
  { keys: 'ctrl+alt+arrowleft', owner: 'Windows display drivers', does: 'rotate the screen' },
  { keys: 'ctrl+alt+arrowright', owner: 'Windows display drivers', does: 'rotate the screen' },
  { keys: 'shift+f10', owner: 'Windows', does: 'open the context menu' },
  { keys: 'f10', owner: 'Windows', does: 'focus the menu bar' },
]

const LINUX: readonly Owned[] = [
  // Every desktop
  { keys: 'alt+tab', owner: 'Your desktop', does: 'switch windows' },
  { keys: 'alt+shift+tab', owner: 'Your desktop', does: 'switch windows' },
  { keys: 'alt+f4', owner: 'Your desktop', does: 'close the window' },
  { keys: 'ctrl+alt+delete', owner: 'Your desktop (Omarchy closes every window)', does: 'log out' },
  { keys: 'ctrl+alt+backspace', owner: 'X11', does: 'end the session' },
  ...Array.from({ length: 12 }, (_, index) => ({
    keys: `ctrl+alt+f${index + 1}`,
    owner: 'Linux',
    does: 'switch virtual consoles',
  })),
  // GNOME (Ubuntu, Fedora)
  { keys: 'ctrl+alt+t', owner: 'Ubuntu', does: 'open a terminal' },
  { keys: 'ctrl+alt+arrowleft', owner: 'GNOME and KDE', does: 'switch workspaces' },
  { keys: 'ctrl+alt+arrowright', owner: 'GNOME and KDE', does: 'switch workspaces' },
  { keys: 'ctrl+alt+arrowup', owner: 'GNOME and KDE', does: 'switch workspaces' },
  { keys: 'ctrl+alt+arrowdown', owner: 'GNOME and KDE', does: 'switch workspaces' },
  { keys: 'ctrl+alt+shift+arrowleft', owner: 'GNOME', does: 'move the window to a workspace' },
  { keys: 'ctrl+alt+shift+arrowright', owner: 'GNOME', does: 'move the window to a workspace' },
  { keys: 'ctrl+alt+shift+arrowup', owner: 'GNOME', does: 'move the window to a workspace' },
  { keys: 'ctrl+alt+shift+arrowdown', owner: 'GNOME', does: 'move the window to a workspace' },
  { keys: 'ctrl+alt+shift+r', owner: 'GNOME', does: 'record the screen' },
  { keys: 'ctrl+alt+s', owner: 'GNOME', does: 'show the screenshot tool' },
  { keys: 'alt+f1', owner: 'GNOME and KDE', does: 'open the app menu' },
  { keys: 'alt+f2', owner: 'GNOME and KDE', does: 'run a command' },
  { keys: 'alt+f7', owner: 'GNOME', does: 'move the window' },
  { keys: 'alt+f8', owner: 'GNOME', does: 'resize the window' },
  { keys: 'alt+f10', owner: 'GNOME', does: 'maximize the window' },
  {
    keys: 'alt+space',
    owner: 'GNOME, KDE and Omarchy',
    does: 'open the window menu, KRunner or dictation',
  },
  { keys: 'alt+`', owner: 'GNOME', does: 'switch windows of the app' },
  { keys: 'alt+escape', owner: 'GNOME', does: 'switch windows' },
  { keys: 'ctrl+alt+tab', owner: 'GNOME and Omarchy', does: 'switch system controls or monitors' },
  // KDE Plasma
  { keys: 'ctrl+alt+l', owner: 'KDE Plasma', does: 'lock the screen' },
  { keys: 'ctrl+alt+escape', owner: 'KDE Plasma', does: 'kill a window' },
  { keys: 'ctrl+escape', owner: 'KDE Plasma', does: 'show system activity' },
  { keys: 'ctrl+f1', owner: 'KDE Plasma', does: 'switch desktops' },
  { keys: 'ctrl+f2', owner: 'KDE Plasma', does: 'switch desktops' },
  { keys: 'ctrl+f3', owner: 'KDE Plasma', does: 'switch desktops' },
  { keys: 'ctrl+f4', owner: 'KDE Plasma', does: 'switch desktops' },
  { keys: 'ctrl+f8', owner: 'KDE Plasma', does: 'show the desktop grid' },
  { keys: 'ctrl+f9', owner: 'KDE Plasma', does: 'show every window' },
  { keys: 'ctrl+f10', owner: 'KDE Plasma', does: 'show every window' },
  { keys: 'ctrl+f12', owner: 'KDE Plasma', does: 'peek at the desktop' },
  { keys: 'ctrl+alt+a', owner: 'KDE Plasma', does: 'activate the window that needs attention' },
  { keys: 'ctrl+alt+i', owner: 'KDE Plasma', does: 'switch keyboard layouts' },
  // Input methods (IBus, the GNOME and Ubuntu default)
  { keys: 'ctrl+shift+u', owner: 'IBus and fcitx5', does: 'type a Unicode character' },
  { keys: 'ctrl+shift+e', owner: 'IBus', does: 'open the emoji picker' },
  { keys: 'ctrl+.', owner: 'IBus', does: 'open the emoji picker' },
  { keys: 'ctrl+;', owner: 'IBus', does: 'open the emoji picker' },
  // fcitx5 (common on Arch and Omarchy) also claims Ctrl+Shift+U for Unicode input.
  { keys: 'ctrl+alt+shift+u', owner: 'fcitx5', does: 'type a Unicode character' },
  // Hyprland as Omarchy sets it up: everything else is on Super.
  { keys: 'ctrl+space', owner: 'Omarchy', does: 'switch input method for the terminal prefix' },
  { keys: 'ctrl+alt+shift+tab', owner: 'Omarchy', does: 'focus another monitor' },
  { keys: 'f9', owner: 'Omarchy', does: 'dictate (push to talk)' },
  { keys: 'ctrl+alt+space', owner: 'Omarchy', does: 'start dictation' },
  { keys: 'printscreen', owner: 'Your desktop', does: 'take a screenshot' },
  { keys: 'alt+printscreen', owner: 'Omarchy and GNOME', does: 'record the screen' },
  { keys: 'shift+printscreen', owner: 'GNOME', does: 'take a screenshot' },
]

const TABLES: Readonly<Record<ShortcutPlatform, readonly Owned[]>> = {
  mac: MAC,
  windows: WINDOWS,
  linux: LINUX,
}

/** The chord as text in a fixed order, for comparing without parsing every table entry. */
function canonical(chord: Chord): string {
  return [
    chord.ctrl ? 'ctrl' : '',
    chord.alt ? 'alt' : '',
    chord.shift ? 'shift' : '',
    chord.meta ? 'cmd' : '',
    chord.key,
  ]
    .filter(Boolean)
    .join('+')
}

function canonicalText(text: string): string {
  const parts = text.split('+')
  const named = parts.pop()!
  const key = named === 'space' ? ' ' : named
  const has = (name: string) => parts.includes(name)
  return [has('ctrl') ? 'ctrl' : '', has('alt') ? 'alt' : '', has('shift') ? 'shift' : '']
    .concat([has('cmd') ? 'cmd' : '', key])
    .filter(Boolean)
    .join('+')
}

const indexes = new Map<ShortcutPlatform, ReadonlyMap<string, readonly Owned[]>>()
function indexFor(platform: ShortcutPlatform): ReadonlyMap<string, readonly Owned[]> {
  let index = indexes.get(platform)
  if (!index) {
    const built = new Map<string, Owned[]>()
    for (const owned of TABLES[platform]) {
      const key = canonicalText(owned.keys)
      built.set(key, [...(built.get(key) ?? []), owned])
    }
    index = built
    indexes.set(platform, index)
  }
  return index
}

/**
 * Who takes `chord` before Adea on `platform`, as a sentence ("Ubuntu uses these keys to open a
 * terminal."), or undefined when nothing common does.
 */
export function systemShortcutOwner(chord: Chord, platform: ShortcutPlatform): string | undefined {
  const owners = indexFor(platform).get(canonical(chord))
  if (owners?.length) {
    const [first] = owners
    return `${owners.map((owned) => owned.owner).join(', ')} ${owners.length > 1 ? 'use' : 'uses'} these keys to ${first!.does}.`
  }
  if (chord.meta && platform === 'windows') return 'Windows keeps most Windows-key shortcuts.'
  if (chord.meta && platform === 'linux')
    return 'Most Linux desktops, Omarchy among them, keep Super shortcuts for themselves.'
  // On most European layouts Windows reads Ctrl+Alt as AltGr, so the chord types a character.
  if (platform === 'windows' && chord.ctrl && chord.alt && chord.key.length === 1)
    return 'On many keyboard layouts Windows reads Ctrl+Alt as AltGr, so these keys may type a character.'
  return undefined
}
