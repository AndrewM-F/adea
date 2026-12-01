import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'

test('a failed handshake stops a harness that ignores SIGTERM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-acp-failed-start-'))
  const script = join(dir, 'harness.sh')
  const pidFile = join(dir, 'harness.pid')
  writeFileSync(
    script,
    [
      "trap '' TERM",
      `echo $$ > '${pidFile}'`,
      'read line; printf \'{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"failed"}}\\n\'',
      'while :; do sleep 0.05; done',
      '',
    ].join('\n')
  )
  const driver = createStdioAcpDriver({
    launchFor: () => ({ argv: ['/bin/sh', script], env: { PATH: process.env['PATH'] } }),
  })
  const exits: string[] = []
  try {
    const result = await driver.spawn({
      connectionId: 'failed',
      runtimeSessionId: 'r1',
      installation: {
        id: 'stand-in',
        family: 'opencode',
        executableIdentity: script,
        executableLabel: 'stand-in harness',
        acpAvailability: 'available',
        auth: 'ready',
        health: 'healthy',
        capabilities: [],
      },
      cwd: dir,
      onExit: (detail) => exits.push(detail),
    })
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(result).toMatchObject({ ok: false, code: 'spawn_failed' })
    expect(() => process.kill(pid, 0)).toThrow()
    expect(exits).toEqual([])
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
