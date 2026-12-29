// Runs the real desktop shell entry (apps/desktop/shell/src/bun/index.ts) without a native window.
// The shell's own code boots as in the app: Herdr Core, the Dev Runtime, the channel gateway, the
// loopback server that serves the client. Only the native Electrobun surface it calls is replaced:
// there is no menu bar, no deep-link source, and no window. Load it with `bun --preload`.
//
// The vault key lives in memory unless ADEA_HEADLESS_REAL_KEYRING=1: the shipped stores are the macOS
// Keychain and, on Linux, the Secret Service, and a bare container has neither. The real-runtime lane
// sets the flag when it can start a Secret Service (apps/web/e2e/helpers/headless-shell.ts), so the
// flow tests then boot through the shipped Linux store.
//
// The native folder panel answers from ADEA_HEADLESS_FOLDER_PICK (a path), or reports a cancelled
// pick when it is unset.
//
// With ADEA_HEADLESS_FETCH_LOG (a file), each `fetch` the shell makes to anything but itself is
// written there and refused, as the Windows installer check does at the app's first start.
import { plugin } from 'bun'
import { EventEmitter } from 'node:events'
import { appendFileSync, readFileSync } from 'node:fs'

const noop = () => undefined

const fetchLog = process.env.ADEA_HEADLESS_FETCH_LOG
if (fetchLog) {
  const own = `http://127.0.0.1:${process.env.ADEA_SHELL_PORT}`
  const shipped = globalThis.fetch
  const refuse = (line: string): never => {
    appendFileSync(fetchLog, `${line}\n`)
    throw new Error('the headless shell refuses external fetch')
  }
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (new URL(request.url).origin === own) return shipped(input, init)
      return refuse(`${request.method} ${request.url}`)
    },
    { preconnect: (url: string | URL) => refuse(`PRECONNECT ${url}`) }
  )
}

plugin({
  name: 'electrobun-headless',
  setup(build) {
    if (process.env.ADEA_HEADLESS_REAL_KEYRING !== '1') {
      // The shipped boot store is the macOS Keychain (Linux is deliberately unavailable), and a
      // container has no OS credential store. Keep the shipped module and answer its one entry
      // point with a vault key held in memory.
      build.onLoad({ filter: /bun[\\/]boot-credential-store\.ts$/ }, ({ path }) => {
        const entry = 'export async function resolveBootCredentialStore('
        const source = readFileSync(path, 'utf8')
        if (!source.includes(entry))
          throw new Error('boot-credential-store changed: update the headless shell')
        return {
          loader: 'ts',
          contents:
            source.replace(entry, 'async function shippedResolveBootCredentialStore(') +
            `
  import { createInMemoryVaultKeyStore as headlessMemoryStore } from '../dev-runtime/vault'
  void shippedResolveBootCredentialStore
  export async function resolveBootCredentialStore() {
    return { store: headlessMemoryStore(), degraded: false, reason: null }
  }
  `,
        }
      })
    }
    build.module('electrobun/bun', () => {
      class BrowserView {
        id = 1
        renderer: 'native' | 'cef' = 'cef'
        partition: string | null = null
        init() {
          return undefined
        }
      }
      class BrowserWindow {
        webview = new BrowserView()
        on = noop
        activate = noop
        close = noop
      }
      const pick = process.env.ADEA_HEADLESS_FOLDER_PICK
      return {
        loader: 'object',
        exports: {
          // The native side's events, such as a person quitting. None come here.
          default: { events: new EventEmitter() },
          app: { on: () => noop },
          ApplicationMenu: { setApplicationMenu: noop, on: noop },
          BrowserView,
          BrowserWindow,
          Utils: {
            quit: () => process.exit(0),
            openFileDialog: async () => (pick ? [pick] : []),
          },
        },
      }
    })
  },
})
