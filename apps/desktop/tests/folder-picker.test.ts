import { describe, expect, test } from 'bun:test'

import {
  createFilePicker,
  createFolderPicker,
  pickedFiles,
  pickedFolders,
  type FolderPickRunner,
} from '../shell/src/folder-picker'

const native = async () => ['/from/electrobun']

describe('folder picker (#243)', () => {
  test('on macOS the panel runs in its own process, with the starting folder as an argument', async () => {
    const seen: Array<{ executable: string; argv: readonly string[]; timeoutMs: number }> = []
    const run: FolderPickRunner = async (executable, argv, timeoutMs) => {
      seen.push({ executable, argv, timeoutMs })
      return { code: 0, stdout: '/Users/me/Developer/"quoted" dir/\n' }
    }
    const pick = createFolderPicker({ platform: 'darwin', native, run, home: '/Users/me' })
    expect(await pick({ startingFolder: '~/Developer' })).toEqual([
      '/Users/me/Developer/"quoted" dir',
    ])
    expect(seen[0]?.executable).toBe('/usr/bin/osascript')
    expect(seen[0]?.argv.at(-1)).toBe('/Users/me/Developer')
    // The folder is never spliced into the script text.
    expect(seen[0]?.argv.filter((part) => part.includes('Developer'))).toEqual([
      '/Users/me/Developer',
    ])
    expect(seen[0]?.timeoutMs).toBeGreaterThan(0)
  })

  test('a cancelled, failed or timed-out panel resolves to no folder', async () => {
    for (const answer of [{ code: 0, stdout: '\n' }, { code: 1, stdout: '' }, null] as const) {
      const pick = createFolderPicker({
        platform: 'darwin',
        native,
        run: async () => answer,
        home: '/Users/me',
      })
      expect(await pick({})).toEqual([])
    }
    const throwing = createFolderPicker({
      platform: 'darwin',
      native,
      run: () => Promise.reject(new Error('spawn failed')),
    })
    expect(await throwing({})).toEqual([])
  })

  test('one panel at a time: a second ask shares the open one', async () => {
    let runs = 0
    let answer: (value: { code: number; stdout: string }) => void = () => {}
    const run: FolderPickRunner = () => {
      runs += 1
      return new Promise((resolve) => {
        answer = resolve
      })
    }
    const pick = createFolderPicker({ platform: 'darwin', native, run, home: '/h' })
    const first = pick({})
    const second = pick({})
    answer({ code: 0, stdout: '/picked/\n' })
    expect(await first).toEqual(['/picked'])
    expect(await second).toEqual(['/picked'])
    expect(runs).toBe(1)
    void pick({})
    expect(runs).toBe(2)
  })

  test('Windows keeps the native dialog', async () => {
    const pick = createFolderPicker({ platform: 'win32', native, home: 'C:\\Users\\me' })
    expect(await pick({})).toEqual(['/from/electrobun'])
  })

  test('only one absolute path is accepted from the panel', () => {
    expect(pickedFolders('/\n')).toEqual(['/'])
    expect(pickedFolders('relative/path\n')).toEqual([])
    expect(pickedFolders('/a\n/b\n')).toEqual([])
  })
})

describe('file picker (terminal agent toolbar)', () => {
  test('on macOS it returns every picked file, and a cancel is no files', async () => {
    const run: FolderPickRunner = async (_executable, argv) => ({
      code: 0,
      stdout: argv.at(-1) === '/Users/me' ? '/Users/me/a.png\n/Users/me/b c.txt\n' : '',
    })
    const pick = createFilePicker({ platform: 'darwin', native, run, home: '/Users/me' })
    expect(await pick({})).toEqual(['/Users/me/a.png', '/Users/me/b c.txt'])
    expect(await pick({ startingFolder: '/elsewhere' })).toEqual([])
    expect(pickedFiles('relative\n/abs\n')).toEqual(['/abs'])
  })

  test('Windows uses the native dialog', async () => {
    const pick = createFilePicker({ platform: 'win32', native, home: 'C:\\Users\\me' })
    expect(await pick({})).toEqual(['/from/electrobun'])
  })

  // #323: Windows has no `~`, so the Electrobun dialog gets the home folder itself.
  test('on Windows the native dialog starts in the home folder, spelled for Windows', async () => {
    const asked: Array<string | undefined> = []
    const recording = async (request: { startingFolder?: string }) => {
      asked.push(request.startingFolder)
      return ['C:\\work\\adea-signin']
    }
    const home = 'C:\\Users\\me'
    const pick = createFolderPicker({ platform: 'win32', native: recording, home })
    expect(await pick({})).toEqual(['C:\\work\\adea-signin'])
    await pick({ startingFolder: '~/Developer' })
    await pick({ startingFolder: '~\\Developer' })
    await pick({ startingFolder: 'D:\\code' })
    const files = createFilePicker({ platform: 'win32', native: recording, home })
    await files({})
    expect(asked).toEqual([
      'C:\\Users\\me',
      'C:\\Users\\me\\Developer',
      'C:\\Users\\me\\Developer',
      'D:\\code',
      'C:\\Users\\me',
    ])
  })
})

// #336 omarchy: Electrobun's Linux dialog is a GTK dialog on the main thread; while it was open
// every dev request hung. Linux choosers run in their own child and never reach `native`.
describe('Linux choosers run in a child, never on the main thread', () => {
  const blocking = async (): Promise<readonly string[]> => {
    throw new Error('the GTK dialog on the main thread must not open')
  }
  const finder =
    (...present: string[]) =>
    (name: string) =>
      present.includes(name) ? `/usr/bin/${name}` : undefined

  test('zenity picks several files, starting in the folder asked for', async () => {
    const seen: Array<{ executable: string; argv: readonly string[] }> = []
    const run: FolderPickRunner = async (executable, argv) => {
      seen.push({ executable, argv })
      return { code: 0, stdout: '/home/me/a.png\n/home/me/b c.txt\n' }
    }
    const pick = createFilePicker({
      platform: 'linux',
      native: blocking,
      run,
      find: finder('zenity', 'kdialog', 'python3'),
      home: '/home/me',
    })
    expect(await pick({})).toEqual(['/home/me/a.png', '/home/me/b c.txt'])
    expect(seen[0]?.executable).toBe('/usr/bin/zenity')
    expect(seen[0]?.argv).toContain('--multiple')
    expect(seen[0]?.argv).toContain('--filename=/home/me/')
  })

  test('without zenity, kdialog; without either, GTK through python3', async () => {
    const seen: string[] = []
    const run: FolderPickRunner = async (executable, argv) => {
      seen.push(`${executable} ${argv.includes('--getexistingdirectory') ? 'dir' : argv[2]}`)
      return { code: 0, stdout: '/home/me/proj\n' }
    }
    const kde = createFolderPicker({
      platform: 'linux',
      native: blocking,
      run,
      find: finder('kdialog', 'python3'),
      home: '/home/me',
    })
    expect(await kde({ startingFolder: '~/proj' })).toEqual(['/home/me/proj'])
    const gtk = createFolderPicker({
      platform: 'linux',
      native: blocking,
      run,
      find: finder('python3'),
      home: '/home/me',
    })
    expect(await gtk({})).toEqual(['/home/me/proj'])
    expect(seen).toEqual(['/usr/bin/kdialog dir', '/usr/bin/python3 folder'])
  })

  test('a cancel, a missing GTK binding or no chooser at all is no pick, never the GTK dialog', async () => {
    for (const answer of [{ code: 1, stdout: '' }, { code: 3, stdout: '' }, null] as const) {
      const pick = createFilePicker({
        platform: 'linux',
        native: blocking,
        run: async () => answer,
        find: finder('python3'),
        home: '/home/me',
      })
      expect(await pick({})).toEqual([])
    }
    let ran = false
    const none = createFolderPicker({
      platform: 'linux',
      native: blocking,
      run: async () => {
        ran = true
        return { code: 0, stdout: '/x\n' }
      },
      find: finder(),
      home: '/home/me',
    })
    expect(await none({})).toEqual([])
    expect(ran).toBe(false)
  })
})
