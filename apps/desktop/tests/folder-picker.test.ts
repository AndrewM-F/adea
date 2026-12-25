import { describe, expect, test } from 'bun:test'

import {
  createFilePicker,
  createFolderPicker,
  FileChooserMissingError,
  FilePickerBusyError,
  filePickerForPages,
  linuxChoosers,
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

  test("a page's file dialog is never shared with another ask", async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const answers: Array<(stdout: string) => void> = []
      const pick = createFilePicker({
        platform,
        native,
        run: () => new Promise((resolve) => answers.push((stdout) => resolve({ code: 0, stdout }))),
        find: (name) => (name === 'zenity' ? '/usr/bin/zenity' : undefined),
        home: '/Users/me',
      })
      let told = 0
      const pickForPage = filePickerForPages(pick, () => told++)
      // ADEA's own dialog is open: a page that asks meanwhile is refused, and the window hears why.
      const own = pick({})
      const shared = pick({})
      await expect(pickForPage()).rejects.toBeInstanceOf(FilePickerBusyError)
      expect(told).toBe(1)
      answers[0]?.('/Users/me/own.txt\n')
      expect(await own).toEqual(['/Users/me/own.txt'])
      expect(await shared).toEqual(['/Users/me/own.txt'])
      // The page's dialog is open: ADEA and another page are refused.
      const page = pickForPage()
      await expect(pick({})).rejects.toBeInstanceOf(FilePickerBusyError)
      await expect(pickForPage()).rejects.toBeInstanceOf(FilePickerBusyError)
      expect(told).toBe(2)
      answers[1]?.('/Users/me/page.txt\n')
      expect(await page).toEqual(['/Users/me/page.txt'])
      expect(answers).toHaveLength(2)
    }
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

  test('a cancel or a failed chooser is no pick, never the GTK dialog', async () => {
    for (const answer of [{ code: 1, stdout: '' }, null] as const) {
      const pick = createFilePicker({
        platform: 'linux',
        native: blocking,
        run: async () => answer,
        find: finder('python3'),
        home: '/home/me',
      })
      expect(await pick({})).toEqual([])
    }
  })

  // #336 omarchy recheck: mise's python3 led PATH, had no PyGObject, and "+" did nothing.
  test('the system python3 is tried by absolute path before PATH, and one without GTK is skipped', async () => {
    const seen: string[] = []
    const run: FolderPickRunner = async (executable) => {
      seen.push(executable)
      // Only the system interpreter has PyGObject.
      return executable === '/usr/bin/python3'
        ? { code: 0, stdout: '/srv/app/a.txt\n' }
        : { code: 3, stdout: '' }
    }
    const find = (name: string) =>
      name === 'python3'
        ? '/home/me/.local/share/mise/installs/python/3.13/bin/python3'
        : name === '/usr/bin/python3' || name === '/usr/local/bin/python3'
          ? name
          : undefined
    const pick = createFilePicker({ platform: 'linux', native: blocking, run, find })
    expect(await pick({ startingFolder: '/srv/app' })).toEqual(['/srv/app/a.txt'])
    expect(seen).toEqual(['/usr/bin/python3'])
    expect(linuxChoosers('files', '/srv/app', find).map((chooser) => chooser.executable)).toEqual([
      '/usr/bin/python3',
      '/usr/local/bin/python3',
      '/home/me/.local/share/mise/installs/python/3.13/bin/python3',
    ])
    // The GTK script opens in the folder asked for.
    expect(linuxChoosers('files', '/srv/app', find)[0]?.argv.slice(2)).toEqual([
      'files',
      '/srv/app',
    ])
  })

  test('with no chooser that can open, the pick says so instead of doing nothing', async () => {
    const skipped = createFilePicker({
      platform: 'linux',
      native: blocking,
      run: async () => ({ code: 3, stdout: '' }),
      find: finder('python3'),
      home: '/home/me',
    })
    await expect(skipped({})).rejects.toBeInstanceOf(FileChooserMissingError)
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
    await expect(none({})).rejects.toBeInstanceOf(FileChooserMissingError)
    expect(ran).toBe(false)
  })
})
