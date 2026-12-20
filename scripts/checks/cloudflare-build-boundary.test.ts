import { describe, expect, test } from 'bun:test'
import type { spawn, ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { buildCloudflare, runCloudflareBuildMain } from '../build/build-cloudflare.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))

describe('cloudflare worker build boundary', () => {
  test('stamps the deployment commit SHA for telemetry without a hosting provider', async () => {
    const source = await readFile(join(root, 'scripts/build/build-cloudflare.ts'), 'utf8')

    expect(source).toContain('DEPLOY_GIT_COMMIT_SHA')
    expect(source).toContain('ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA')
    expect(source).toContain('rev-parse')
    expect(source).not.toContain('VERCEL')
  })
})

test('passes exact deploy identity through the local build without looking up a replacement', async () => {
  const used: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = []
  const fakeSpawn = ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    used.push({ command, args, env: { ...options.env } })
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    setImmediate(() => {
      child.stdout.end()
      child.stderr.end()
      child.emit('close', 0)
    })
    return child as unknown as ChildProcess
  }) as typeof spawn
  const sha = 'a'.repeat(40)
  expect(
    await buildCloudflare({ root, env: { DEPLOY_GIT_COMMIT_SHA: sha }, spawnProcess: fakeSpawn })
  ).toBe(0)
  expect(used.map(({ command, args }) => [command, args])).toEqual([
    ['bun', ['install', '--frozen-lockfile']],
    ['bun', ['run', 'build:web-bundle-deps']],
    ['bun', ['run', '--cwd', join(root, 'apps/web'), 'build']],
  ])
  expect(used[2]?.env.ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA).toBe(sha)
})

test('the real CLI boundary resolves a checkout revision and preserves the web build exit status', async () => {
  const sha = 'b'.repeat(40)
  const seen: Array<{ command: string; env: NodeJS.ProcessEnv }> = []
  const fakeSpawn = ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    seen.push({ command, env: { ...options.env } })
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    setImmediate(() => {
      child.stdout.end(command === 'git' ? `${sha}\n` : '')
      child.stderr.end()
      child.emit('close', args.includes('--cwd') ? 23 : 0)
    })
    return child as unknown as ChildProcess
  }) as typeof spawn
  const previousExitCode = process.exitCode
  try {
    await runCloudflareBuildMain({ root, env: {}, spawnProcess: fakeSpawn })
    expect(process.exitCode).toBe(23)
  } finally {
    process.exitCode = previousExitCode ?? 0
  }
  expect(seen.map(({ command }) => command)).toEqual(['bun', 'bun', 'git', 'bun'])
  expect(seen[3]?.env.DEPLOY_GIT_COMMIT_SHA).toBe(sha)
  expect(seen[3]?.env.ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA).toBe(sha)
})
