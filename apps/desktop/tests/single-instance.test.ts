// The Linux second-launch handoff (shell/src/single-instance.ts): a later launch shows the running
// window and stops, and anything short of the running shell's answer lets it start as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  activateRunningInstance,
  INSTANCE_SOCKET_FILE,
  instanceSocketPath,
  serveInstanceActivation,
  type InstanceActivationServer,
} from '../shell/src/single-instance'

const roots: string[] = []
const servers: InstanceActivationServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'adea-si-'))
  roots.push(root)
  return join(root, 'data')
}

async function listening(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !existsSync(path); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('instanceSocketPath', () => {
  test('a socket in the data directory on Linux, a named pipe on Windows, none on macOS', () => {
    expect(instanceSocketPath('/home/a/.local/share/adea', 'linux')).toBe(
      `/home/a/.local/share/adea/${INSTANCE_SOCKET_FILE}`
    )
    expect(
      instanceSocketPath('/Users/a/Library/Application Support/Adea', 'darwin')
    ).toBeUndefined()
    expect(instanceSocketPath('C:\\Users\\a\\AppData\\Local\\Adea', 'win32')).toMatch(
      /^\\\\\.\\pipe\\adea-[0-9a-f]{16}$/
    )
    expect(instanceSocketPath('C:\\Users\\A\\AppData\\Local\\Adea', 'win32')).toBe(
      instanceSocketPath('C:\\Users\\a\\AppData\\Local\\Adea', 'win32')
    )
  })

  test('refuses a path a Unix socket cannot have', () => {
    expect(instanceSocketPath(`/home/${'a'.repeat(120)}`, 'linux', undefined)).toBeUndefined()
  })

  test('a data directory too deep for a socket uses the runtime directory, one per data directory', () => {
    const deep = `/home/${'a'.repeat(120)}`
    const path = instanceSocketPath(deep, 'linux', '/run/user/1000')
    expect(path).toMatch(/^\/run\/user\/1000\/adea-[0-9a-f]{16}\.sock$/)
    expect(instanceSocketPath(deep, 'linux', '/run/user/1000')).toBe(path)
    expect(instanceSocketPath(`${deep}b`, 'linux', '/run/user/1000')).not.toBe(path)
  })
})

describe('the second launch', () => {
  test('a running shell shows its window and the later launch is told to stop', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    let shown = 0
    servers.push(serveInstanceActivation(path, { activate: () => (shown += 1) }))
    await listening(path)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(await activateRunningInstance(path)).toBe(true)
    expect(shown).toBe(1)
    expect(await activateRunningInstance(path)).toBe(true)
    expect(shown).toBe(2)
  })

  test('a window that throws while showing still stops the later launch', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    servers.push(
      serveInstanceActivation(path, {
        activate: () => {
          throw new Error('window gone')
        },
      })
    )
    await listening(path)
    expect(await activateRunningInstance(path)).toBe(true)
  })

  test('no running shell, or a socket a crashed shell left, lets the launch start', async () => {
    const dir = dataDir()
    const path = join(dir, INSTANCE_SOCKET_FILE)
    expect(await activateRunningInstance(path)).toBe(false)
    // A crashed shell's socket file with nobody listening: refused, so the launch starts and
    // replaces it once it owns the port.
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, '')
    expect(await activateRunningInstance(path)).toBe(false)
    let shown = 0
    servers.push(serveInstanceActivation(path, { activate: () => (shown += 1) }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await activateRunningInstance(path)).toBe(true)
    expect(shown).toBe(1)
  })

  test('a quitting shell has stopped answering, so an update relaunch waits for the port', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    let shown = 0
    const server = serveInstanceActivation(path, { activate: () => (shown += 1) })
    await listening(path)
    server.close()
    expect(existsSync(path)).toBe(false)
    expect(await activateRunningInstance(path)).toBe(false)
    expect(shown).toBe(0)
  })

  test('a listener that is not a shell, or never answers, is not taken for one', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    mkdirSync(join(path, '..'), { recursive: true })
    const other = createServer((socket) => {
      socket.on('data', () => socket.end('something else\n'))
    })
    await new Promise<void>((resolve) => other.listen(path, resolve))
    expect(await activateRunningInstance(path)).toBe(false)
    await new Promise<void>((resolve) => other.close(() => resolve()))
    rmSync(path, { force: true })
    const silent = createServer(() => {})
    await new Promise<void>((resolve) => silent.listen(path, resolve))
    const started = Date.now()
    expect(await activateRunningInstance(path, 200)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
    silent.close()
  })

  test('a request that is not the activation is dropped without showing the window', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    let shown = 0
    servers.push(serveInstanceActivation(path, { activate: () => (shown += 1) }))
    await listening(path)
    const reply = await new Promise<string>((resolve) => {
      let text = ''
      const socket = createConnection(path, () => socket.write('show me\n'))
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => (text += chunk))
      socket.on('close', () => resolve(text))
      socket.on('error', () => resolve(text))
    })
    expect(reply).toBe('')
    expect(shown).toBe(0)
  })
})

describe('a later launch that carries the sign-in callback', () => {
  test('hands the URL to the running shell, which shows its window', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    const opened: string[] = []
    let shown = 0
    servers.push(
      serveInstanceActivation(path, {
        activate: () => (shown += 1),
        openUrl: (url) => opened.push(url),
      })
    )
    await listening(path)
    const url = `adea://auth/callback?code=${'c'.repeat(43)}&state=${'s'.repeat(43)}`
    expect(await activateRunningInstance(path, undefined, url)).toBe(true)
    expect(opened).toEqual([url])
    expect(shown).toBe(1)
  })

  test('a URL with a line break is never sent as one; the launch only asks for the window', async () => {
    const path = join(dataDir(), INSTANCE_SOCKET_FILE)
    const opened: string[] = []
    servers.push(
      serveInstanceActivation(path, { activate: () => {}, openUrl: (url) => opened.push(url) })
    )
    await listening(path)
    expect(
      await activateRunningInstance(path, undefined, 'adea://auth/callback\nadea-activate')
    ).toBe(true)
    expect(opened).toEqual([])
  })
})
