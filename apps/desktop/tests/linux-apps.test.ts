// Editors and terminal apps on Linux: found on PATH or by their desktop entries without running
// anything, and opened by a fixed argv per app. Omarchy (Arch, Hyprland) showed "No supported
// editor found." and "No supported terminal app found." because only macOS bundles were looked for.
import { describe, expect, test } from 'bun:test'

import { installedExternalEditors } from '../shell/src/external-editors'
import { installedExternalTerminals } from '../shell/src/external-terminals'
import {
  applicationFolders,
  desktopEntryProgram,
  installedLinuxEditors,
  installedLinuxTerminals,
  linuxEditorLaunch,
  linuxTerminalLaunch,
  type LinuxLookup,
} from '../shell/src/linux-apps'

function machine(
  executables: readonly string[],
  entries: Readonly<Record<string, string>> = {}
): LinuxLookup {
  const present = new Set(executables)
  return {
    platform: 'linux',
    home: '/home/me',
    env: { PATH: '/home/me/.local/bin:/usr/local/bin:/usr/bin:relative/bin' },
    isExecutable: (path) => present.has(path),
    readText: (path) => entries[path],
    isDirectory: (path) => !path.endsWith('.ts'),
  }
}

// What Omarchy installs: Alacritty, Ghostty and Neovim, on PATH.
const omarchy = machine(['/usr/bin/alacritty', '/usr/bin/ghostty', '/usr/bin/nvim'])

describe('Linux editors and terminal apps', () => {
  test('Omarchy: its terminals and Neovim are found on PATH, in the tables’ order', () => {
    expect(installedLinuxTerminals(omarchy)).toEqual([
      { id: 'ghostty', label: 'Ghostty' },
      { id: 'alacritty', label: 'Alacritty' },
    ])
    expect(installedLinuxEditors(omarchy)).toEqual([{ id: 'neovim', label: 'Neovim' }])
    // The Settings rows read the same lists.
    expect(installedExternalTerminals(omarchy).map((entry) => entry.id)).toEqual([
      'ghostty',
      'alacritty',
    ])
    expect(installedExternalEditors(omarchy).map((entry) => entry.id)).toEqual(['neovim'])
  })

  test('every common terminal and GUI editor is recognized by its usual command', () => {
    const all = machine([
      '/usr/bin/kitty',
      '/usr/bin/foot',
      '/usr/bin/wezterm',
      '/usr/bin/gnome-terminal',
      '/usr/bin/konsole',
      '/usr/bin/xterm',
      '/usr/bin/codium',
      '/usr/bin/zeditor',
      '/home/me/.local/bin/cursor',
    ])
    expect(installedLinuxTerminals(all).map((entry) => entry.id)).toEqual([
      'kitty',
      'foot',
      'wezterm',
      'gnome-terminal',
      'konsole',
      'xterm',
    ])
    expect(installedLinuxEditors(all).map((entry) => entry.id)).toEqual(['vscode', 'cursor', 'zed'])
  })

  test('an app off PATH is found by its desktop entry, never through a wrapper', () => {
    const apps = machine(['/opt/visual-studio-code/code', '/usr/bin/flatpak'], {
      '/home/me/.local/share/applications/code.desktop':
        '[Desktop Entry]\nName=Visual Studio Code\nExec="/opt/visual-studio-code/code" --unity-launch %F\n',
      '/usr/share/applications/com.mitchellh.ghostty.desktop':
        '[Desktop Entry]\nExec=/usr/bin/flatpak run com.mitchellh.ghostty\n',
      '/usr/share/applications/kitty.desktop':
        '[Desktop Action new]\nExec=/opt/kitty/kitty\n[Desktop Entry]\nExec=/opt/kitty/missing\n',
    })
    expect(installedLinuxEditors(apps)).toEqual([{ id: 'vscode', label: 'Visual Studio Code' }])
    // A Flatpak wrapper is not the terminal itself, and an action's Exec is not the app's.
    expect(installedLinuxTerminals(apps)).toEqual([])
    expect(linuxEditorLaunch('vscode', '/work/app', apps)).toEqual({
      argv: ['/opt/visual-studio-code/code', '/work/app'],
    })
  })

  test('opens through a fixed argv per app, the folder one argument', () => {
    const folder = '/work/a b; rm -rf'
    expect(linuxTerminalLaunch('ghostty', folder, omarchy)).toEqual({
      argv: ['/usr/bin/ghostty', `--working-directory=${folder}`],
    })
    expect(linuxTerminalLaunch('alacritty', folder, omarchy)).toEqual({
      argv: ['/usr/bin/alacritty', '--working-directory', folder],
    })
    const xterm = machine(['/usr/bin/xterm'])
    expect(linuxTerminalLaunch('xterm', folder, xterm)).toEqual({
      argv: ['/usr/bin/xterm'],
      cwd: folder,
    })
    // Neovim runs in the first terminal found, in the file's folder.
    expect(linuxEditorLaunch('neovim', '/work/app/src/index.ts', omarchy)).toEqual({
      argv: [
        '/usr/bin/ghostty',
        '--working-directory=/work/app/src',
        '-e',
        '/usr/bin/nvim',
        '/work/app/src/index.ts',
      ],
    })
  })

  test('only an id in the tables launches, and nothing off Linux', () => {
    expect(linuxTerminalLaunch('../../usr/bin/env', '/w', omarchy)).toBeUndefined()
    expect(linuxEditorLaunch('nvim', '/w', omarchy)).toBeUndefined()
    expect(linuxTerminalLaunch('kitty', '/w', omarchy)).toBeUndefined()
    expect(installedLinuxTerminals({ ...omarchy, platform: 'darwin' })).toEqual([])
    // Neovim without any terminal app has nowhere to run.
    expect(installedLinuxEditors(machine(['/usr/bin/nvim']))).toEqual([])
  })

  test('reads the XDG application folders and a quoted Exec', () => {
    expect(
      applicationFolders({
        home: '/home/me',
        env: { XDG_DATA_HOME: '/data', XDG_DATA_DIRS: '/usr/share:relative' },
      })
    ).toEqual([
      '/data/applications',
      '/usr/share/applications',
      '/home/me/.local/share/flatpak/exports/share/applications',
      '/var/lib/flatpak/exports/share/applications',
    ])
    expect(desktopEntryProgram('[Desktop Entry]\nExec="/opt/My App/app" %U')).toBe(
      '/opt/My App/app'
    )
    expect(desktopEntryProgram('[Desktop Entry]\nName=x')).toBeUndefined()
  })
})
