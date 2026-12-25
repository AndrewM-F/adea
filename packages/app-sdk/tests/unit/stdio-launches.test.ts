// Harness sessions of a sidecar's stdio MCP server: what a client sent is answered, and no command
// outlives its session.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { StdioServerEntry } from '../../src/sidecar'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (!done() && Date.now() < end) await Bun.sleep(25)
  return done()
}

async function startSidecar(command: string, env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-launches-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, '../fixtures/stdio-launch-sidecar.ts')],
    {
      env: {
        PATH: process.env.PATH ?? '',
        ADEA_APP_ID: 'dev.example.server',
        ADEA_APP_DATA_DIR: dataDir,
        COMMAND: command,
        ...env,
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    }
  )
  cleanups.push(() => child.kill())
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  const line = async () => {
    while (!text.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error('the sidecar ended')
      text += value
    }
    const end = text.indexOf('\n')
    const next = text.slice(0, end)
    text = text.slice(end + 1)
    return next
  }
  const stdio = JSON.parse(await line()) as StdioServerEntry
  const connect = () => {
    const relay = Bun.spawn([stdio.command, ...stdio.args], {
      env: stdio.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    })
    cleanups.push(() => relay.kill())
    return relay
  }
  return { child, connect, line }
}

test('a client that closes stdin right after a request still gets the answer', async () => {
  const { connect } = await startSidecar(
    `const request = await new Response(Bun.stdin.stream()).text(); console.log('answer to ' + request)`
  )
  const relay = connect()
  await relay.stdin.write('one')
  await relay.stdin.end()
  expect(await new Response(relay.stdout).text()).toBe('answer to one\n')
})

test('a command whose session ended while it was prepared does not stay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-launches-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'pid')
  const { child, connect, line } = await startSidecar(
    `require('node:fs').writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000)`,
    { WAIT: '1', MARKER: marker }
  )
  const relay = connect()
  expect(await line()).toBe('preparing')
  relay.kill()
  await relay.exited
  await child.stdin.write('go')
  await child.stdin.flush()
  const running = () => {
    try {
      process.kill(Number(readFileSync(marker, 'utf8')), 0)
      return true
    } catch {
      return false
    }
  }
  // It may start (nothing says yet that the session ended) but not outlive the session for long.
  await until(() => existsSync(marker), 2_000)
  expect(await until(() => !running(), 12_000)).toBe(true)
}, 20_000)
