import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCoreTransport } from './transport'

const disconnectCases = [
  {
    name: 'stdin closes before writing',
    setup: 'exec 0<&-\nprintf ready',
    afterWrite: () => {},
  },
  {
    name: 'stdin closes while a write is buffered',
    setup: 'printf ready\nwhile [ ! -f "$CLOSE_SIGNAL" ]; do sleep 0.02; done\nexec 0<&-',
    afterWrite: (signal: string) => writeFileSync(signal, ''),
  },
]

function waitFor(signal: Promise<void>, event: string): Promise<void> {
  const timeout = AbortSignal.timeout(2500)
  return new Promise<void>((resolve, reject) => {
    const expired = () => reject(new Error(`helper never ${event}`))
    timeout.addEventListener('abort', expired, { once: true })
    void signal.then(() => {
      timeout.removeEventListener('abort', expired)
      resolve()
    })
  })
}

for (const { name, setup, afterWrite } of disconnectCases) {
  test.skipIf(process.platform === 'win32')(
    `disconnects exactly once when the helper's ${name}`,
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-core-transport-'))
      const binary = join(directory, 'helper')
      const signal = join(directory, 'close-stdin')
      writeFileSync(binary, `#!/bin/sh\n${setup}\nexec sleep 30\n`, { mode: 0o700 })
      const transport = spawnCoreTransport({
        binary,
        env: { PATH: '/usr/bin:/bin', CLOSE_SIGNAL: signal },
      })
      let closes = 0
      const disconnected = Promise.withResolvers<void>()
      transport.onClose(() => {
        closes++
        disconnected.resolve()
      })
      try {
        const ready = Promise.withResolvers<void>()
        let stdout = ''
        const decoder = new TextDecoder()
        transport.onData((bytes) => {
          stdout += decoder.decode(bytes, { stream: true })
          if (stdout === 'ready') ready.resolve()
        })
        await waitFor(ready.promise, 'started')
        transport.write(new Uint8Array(1024 * 1024))
        afterWrite(signal)
        await waitFor(disconnected.promise, 'disconnected')
        transport.write(new Uint8Array([1]))
        transport.close()
        expect(closes).toBe(1)
      } finally {
        transport.close()
        rmSync(directory, { recursive: true, force: true })
      }
    },
    7_000
  )
}

// Core inherits the helper's working folder and outlives the app. On Windows a folder that a process
// works in can't be renamed, so Core in the app's folder made every update fail as "still in use".
test.skipIf(process.platform === 'win32')('Core does not start in the app folder', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-core-transport-'))
  const binary = join(directory, 'helper')
  writeFileSync(binary, '#!/bin/sh\nprintf "%s|" "$(pwd -P)"\nexec sleep 30\n', { mode: 0o700 })
  const transport = spawnCoreTransport({ binary, env: { PATH: '/usr/bin:/bin' } })
  try {
    const printed = Promise.withResolvers<void>()
    let stdout = ''
    const decoder = new TextDecoder()
    transport.onData((bytes) => {
      stdout += decoder.decode(bytes, { stream: true })
      if (stdout.endsWith('|')) printed.resolve()
    })
    await waitFor(printed.promise, 'printed its folder')
    expect(stdout).toBe(`${realpathSync(homedir())}|`)
  } finally {
    transport.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
