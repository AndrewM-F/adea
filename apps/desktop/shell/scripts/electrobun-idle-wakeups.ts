// Stops Electrobun waking the app while nothing happens (postBuild, before hashing and signing).
//
// Electrobun 2.0.5 through 2.0.8 poll in the packaged main process, on real Bun:
// - The page's messages to the shell: a timer drains an almost always empty queue every 16 ms.
//   Electrobun's core also signals new messages on a pipe, but its reader is a `net.Socket` over
//   the descriptor, which Bun never reports as readable, so Electrobun polls there. Bun streams
//   the same pipe through `Bun.file(fd).stream()`, so this waits on it. A one-second drain stays
//   as a backstop, and an ended or failed stream goes back to Electrobun's polling. Windows has
//   no pipe and keeps polling, at the interval src/window-event-rate.ts sets: every 16 ms, and
//   less often while no Adea window has the focus.
// - Global shortcuts on Linux: setting the callback starts a thread that looks for X11 events
//   every 10 ms, even with no shortcut registered. The callback is now set with the first
//   registration. macOS and Windows deliver shortcuts without polling and are left alone.
//
// The edits are exact text matches, so an Electrobun update that changes this code fails the
// build here: check whether it still polls, then update or drop the edit.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MARKER = '/* adea: idle wakeups */'

const EDITS: readonly (readonly [stock: string, patched: string])[] = [
  [
    `    if (isRealBunRuntime) {
      startHostMessagePolling();
    } else`,
    `    if (isRealBunRuntime) {
      ${MARKER}
      const signalFd = process.platform !== "win32" && wakeupReadFd >= 0 ? core_.symbols.duplicateHostMessageWakeupReadFD() : -1;
      if (signalFd < 0) {
        startHostMessagePolling();
      } else {
        setInterval(drainQueuedHostMessages, 1000);
        (async () => {
          for await (const _signal of Bun.file(signalFd).stream()) drainQueuedHostMessages();
        })().then(() => startHostMessagePolling(), startHostMessagePolling);
      }
    } else`,
  ],
  [
    `  setInterval(drainQueuedHostMessages, 16);
  drainQueuedHostMessages();
`,
    `  const pollHostMessages = () => {
    setTimeout(pollHostMessages, Math.max(16, globalThis.adeaHostMessagePollMs ?? 16));
    drainQueuedHostMessages();
  };
  pollHostMessages();
`,
  ],
  [
    `    native_.symbols.setGlobalShortcutCallback(globalShortcutCallback);
`,
    `    if (process.platform === "linux") {
      globalShortcutHandlers.listen = () => {
        globalShortcutHandlers.listen = undefined;
        native_.symbols.setGlobalShortcutCallback(globalShortcutCallback);
      };
    } else {
      native_.symbols.setGlobalShortcutCallback(globalShortcutCallback);
    }
`,
  ],
  [
    `      const result = native_.symbols.registerGlobalShortcut(toCString(accelerator));
`,
    `      globalShortcutHandlers.listen?.();
      const result = native_.symbols.registerGlobalShortcut(toCString(accelerator));
`,
  ],
]

/** The packaged main process with Electrobun's idle polling replaced; unchanged if already done. */
export function withoutIdleWakeups(source: string): string {
  if (source.includes(MARKER)) return source
  let patched = source
  for (const [stock, replacement] of EDITS) {
    const at = patched.indexOf(stock)
    if (at < 0 || patched.indexOf(stock, at + 1) >= 0)
      throw new Error(
        `Electrobun's idle polling changed; review electrobun-idle-wakeups.ts (looked for: ${stock.trim()})`
      )
    patched = patched.slice(0, at) + replacement + patched.slice(at + stock.length)
  }
  return patched
}

async function mainProcessBundles(root: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    for (const resources of ['Resources', 'Contents/Resources'])
      found.push(join(root, entry.name, resources, 'app/bun/index.js'))
  }
  return found
}

/** Applies {@link withoutIdleWakeups} to the just-built bundle under `root`. Returns the files. */
export async function removeIdleWakeups(root: string): Promise<string[]> {
  const changed: string[] = []
  for (const path of await mainProcessBundles(root)) {
    const source = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    if (source === undefined) continue
    const patched = withoutIdleWakeups(source)
    if (patched !== source) await writeFile(path, patched)
    changed.push(path)
  }
  if (changed.length === 0) throw new Error(`No packaged main process under ${root}`)
  return changed
}
