import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const config = Bun.YAML.parse(readFileSync('.circleci/config.yml', 'utf8')) as {
  commands: Record<string, { steps: Array<string | { run?: { name: string; command: string } }> }>
}
const job = config.commands['checkout-release-tag']!
const source = job.steps.find(
  (step) => typeof step === 'object' && step.run?.name.startsWith('Fetch the exact public')
)
if (!source || typeof source !== 'object' || !source.run) throw Error('missing source step')
const shell = source.run.command
const environment = {
  PATH: process.env.PATH!,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
}

const run = (argv: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(argv[0]!, argv.slice(1), { cwd, env: { ...environment, ...env }, encoding: 'utf8' })

const from = (cwd: string, ...argv: string[]) => {
  const result = run(
    ['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...argv],
    cwd
  )
  if (result.status !== 0) throw Error(result.stderr)
  return result.stdout.trim()
}

function fixture(
  action: (x: {
    earlier: string
    latest: string
    divergent: string
    restore: (tag: string, sha: string, dirty?: boolean) => ReturnType<typeof spawnSync>
    git: (...args: string[]) => string
    dest: string
  }) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'adea-mac-origin-'))
  const origin = join(root, 'origin')
  const dest = join(root, 'destination')
  mkdirSync(origin)
  mkdirSync(dest)
  try {
    from(origin, 'init', '-qb', 'main')
    writeFileSync(join(origin, 'source'), 'tag source')
    from(origin, 'add', 'source')
    from(origin, 'commit', '-qm', 'tagged source')
    const earlier = from(origin, 'rev-parse', 'HEAD')
    from(origin, 'tag', '-a', 'v1.2.3', '-m', 'annotated tag')
    writeFileSync(join(origin, 'source'), 'later main')
    from(origin, 'commit', '-qam', 'later main')
    const latest = from(origin, 'rev-parse', 'HEAD')
    const divergent = from(origin, 'commit-tree', latest + '^{tree}', '-m', 'outside main')
    from(origin, 'tag', 'v9.9.9', divergent)
    const restore = (tag: string, sha: string, dirty = false) => {
      if (dirty) writeFileSync(join(dest, 'unexpected'), 'not ours')
      const here = shell.replace('https://gitlab.com/adea-ai/ade/adea.git', JSON.stringify(origin))
      return run(['bash', '-c', here], dest, {
        CIRCLE_TAG: tag,
        CIRCLE_SHA1: sha,
        BASH_ENV: join(root, 'bash-env'),
      })
    }
    action({ earlier, latest, divergent, dest, git: (...argv) => from(dest, ...argv), restore })
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

test('restore peels an annotated tag while retaining complete main ancestry and detached source', () =>
  fixture(({ earlier, latest, restore, git, dest }) => {
    expect(restore('v1.2.3', earlier).status).toBe(0)
    expect(git('rev-parse', 'HEAD')).toBe(earlier)
    expect(git('rev-parse', 'refs/remotes/origin/main')).toBe(latest)
    expect(readFileSync(join(dest, 'source'), 'utf8')).toBe('tag source')
  }))

test('refuses branch or malformed event names without checking out', () =>
  fixture(({ earlier, restore }) => {
    expect(restore('main', earlier).status).not.toBe(0)
    expect(restore('v1.2.3', 'not-a-sha').status).not.toBe(0)
  }))

test('refuses a real tag with a different Circle source and a tag outside main', () => {
  fixture(({ latest, restore }) => expect(restore('v1.2.3', latest).status).not.toBe(0))
  fixture(({ divergent, restore }) => expect(restore('v9.9.9', divergent).status).not.toBe(0))
})

test('refuses to touch a stale runner checkout', () =>
  fixture(({ earlier, restore, dest }) => {
    expect(restore('v1.2.3', earlier, true).status).not.toBe(0)
    expect(readFileSync(join(dest, 'unexpected'), 'utf8')).toBe('not ours')
  }))
