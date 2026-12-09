import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import * as childProcess from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fullSelection, selectLane } from './ci-lane-selection.mjs'

const selector = fileURLToPath(new URL('./ci-lane-selection.mjs', import.meta.url))
const workspaceSpec = 'apps/web/e2e/conventional-workspace.spec.ts'
const workspaceBaseline = `${workspaceSpec}-snapshots/workspace-settings-light-linux.png`
const chatSpec = 'apps/web/e2e/chat-view-visual.spec.ts'
const chatBaseline = `${chatSpec}-snapshots/chat-home-linux.png`
const realGitTimeout = 60_000

// These tests start the selector as it runs for a merge request. The unit job of a fleet
// qualification run has SHADOW_EXPECTED_SHA set, which makes the selector choose every lane, so the
// inherited environment must not carry it (adea pipeline 3073478303 failed four of them this way).
function inheritedEnv() {
  const { SHADOW_EXPECTED_SHA: _qualification, ...inherited } = process.env
  return inherited
}

test('a change outside every lane input leaves both lanes not applicable', () => {
  const paths = ['docs/guides/setup.md', 'README.md', '.github/workflows/release.yml']
  expect(selectLane('visual', paths)).toEqual({ applicable: false, workspace: false, chat: false })
  expect(selectLane('host', paths)).toEqual({ applicable: false })
  expect(selectLane('visual', [])).toEqual({ applicable: false, workspace: false, chat: false })
})

test('shared product code runs both pixel suites instead of one sampled suite', () => {
  for (const path of [
    'apps/web/src/components/workspace-settings.tsx',
    'packages/ui/src/styles/theme.css',
    'packages/dev-view/src/chat/composer/index.ts',
    'scripts/build/build-cloudflare.mjs',
    'scripts/e2e/e2e-run.mjs',
    'scripts/ci/ci-lane-selection.mjs',
    'scripts/ci/ci-changed-paths.mjs',
    'scripts/ci/ci-changed-paths.test.ts',
    'bun.lock',
    'package.json',
    'playwright.config.ts',
    'vite.config.ts',
    'tsconfig.base.json',
    'tsconfig.json',
    'bunfig.toml',
    '.github/workflows/visual-lane.yml',
  ]) {
    expect(selectLane('visual', [path])).toEqual({ applicable: true, workspace: true, chat: true })
  }
})

test('the E2E-only Playwright scheduler does not select pixel suites', () => {
  expect(selectLane('visual', ['scripts/e2e/e2e-playwright.mjs'])).toEqual({
    applicable: false,
    workspace: false,
    chat: false,
  })
  expect(
    selectLane('visual', ['scripts/e2e/e2e-playwright.mjs', 'packages/ui/src/styles/theme.css'])
  ).toEqual({ applicable: true, workspace: true, chat: true })
  // It remains a scripts input for the host lane; only its verified visual-lane
  // irrelevance is special-cased.
  expect(selectLane('host', ['scripts/e2e/e2e-playwright.mjs'])).toEqual({ applicable: true })
})

test('a suite is skipped only when the change is limited to the other suite', () => {
  expect(selectLane('visual', [workspaceSpec, workspaceBaseline])).toEqual({
    applicable: true,
    workspace: true,
    chat: false,
  })
  expect(selectLane('visual', [chatSpec, chatBaseline])).toEqual({
    applicable: true,
    workspace: false,
    chat: true,
  })
  expect(selectLane('visual', [workspaceSpec, chatBaseline])).toEqual({
    applicable: true,
    workspace: true,
    chat: true,
  })
  // One shared input next to a suite-only change still needs both suites.
  expect(selectLane('visual', [workspaceSpec, 'packages/ui/src/styles/theme.css'])).toEqual({
    applicable: true,
    workspace: true,
    chat: true,
  })
})

test('the host lane follows the web, database and workflow inputs', () => {
  for (const path of [
    'apps/web/src/server/chat.ts',
    'packages/db/src/schema/index.ts',
    'scripts/e2e/e2e-setup.mjs',
    'bun.lock',
    'vite.config.ts',
    'tsconfig.base.json',
    'tsconfig.json',
    'bunfig.toml',
    'compose.yml',
    'infra/postgres/init/01-roles.sql',
    '.github/workflows/tanstack-start.yml',
  ]) {
    expect(selectLane('host', [path])).toEqual({ applicable: true })
  }
  // The visual lane's own workflow is not a host input, nor the reverse.
  expect(selectLane('host', ['.github/workflows/visual-lane.yml'])).toEqual({ applicable: false })
  expect(selectLane('visual', ['compose.yml'])).toEqual({
    applicable: false,
    workspace: false,
    chat: false,
  })
})

test('rejects an unknown lane and falls back to everything when detection cannot run', () => {
  expect(() => selectLane('nightly', [])).toThrow('Unknown lane')
  expect(fullSelection('visual')).toEqual({ applicable: true, workspace: true, chat: true })
  expect(fullSelection('host')).toEqual({ applicable: true })
})

function runSelectorWithEnv(lane: string, env: Record<string, string>) {
  const result = childProcess.spawnSync(process.execPath, [selector, lane], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
  })
  return { selection: JSON.parse(result.stdout.trim()), log: result.stderr }
}

test('a qualification run selects every lane in full, whatever the source or the diff', () => {
  const run = runSelectorWithEnv
  // A merge request event whose change detection would otherwise run (and here cannot resolve a
  // diff) is the hardest case: with the variable set, detection is not even attempted.
  const mergeRequest = { CI_PIPELINE_SOURCE: 'merge_request_event' }
  for (const lane of ['tests', 'e2e', 'visual', 'host', 'database']) {
    for (const source of [
      mergeRequest,
      { CI_PIPELINE_SOURCE: 'pipeline' },
      { CI_PIPELINE_SOURCE: 'api' },
    ]) {
      const qualified = run(lane, { ...source, SHADOW_EXPECTED_SHA: 'a'.repeat(40) })
      expect(qualified.selection).toEqual(fullSelection(lane))
      expect(qualified.log).toContain(
        `Qualification run: change selection is off; running the full ${lane} lane.`
      )
      expect(qualified.log).not.toContain('Change detection failed')
    }
  }
  // Without the variable nothing changes: triggered and API pipelines already ran everything, and
  // a merge request still goes through change detection.
  for (const lane of ['tests', 'e2e']) {
    const triggered = run(lane, { CI_PIPELINE_SOURCE: 'pipeline' })
    expect(triggered.selection).toEqual(fullSelection(lane))
    expect(triggered.log).not.toContain('Qualification run')
    const detected = run(lane, mergeRequest)
    expect(detected.log).not.toContain('Qualification run')
    expect(detected.log).toContain('Change detection failed')
  }
})

function withRepository(run: (directory: string, git: (...args: string[]) => string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-lane-selection-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: directory,
      encoding: 'utf8',
    }).trim()
  try {
    git('init', '-q')
    git('config', 'user.name', 'Lane selection fixture')
    git('config', 'user.email', 'lane-selection@example.invalid')
    run(directory, git)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function commit(directory: string, git: (...args: string[]) => string, path: string) {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), `${path}\n${Math.random()}\n`)
  git('add', '--all')
  git('commit', '-qm', `change ${path}`)
  return git('rev-parse', 'HEAD')
}

function runSelector(
  directory: string,
  lane: string,
  eventName: string,
  event: object,
  mergeSha = ''
): { output: string; stdout: string } {
  const runner = mkdtempSync(join(tmpdir(), 'adea-lane-selection-event-'))
  const eventPath = join(runner, 'event.json')
  const outputPath = join(runner, 'output.txt')
  writeFileSync(eventPath, JSON.stringify(event))
  writeFileSync(outputPath, '')
  try {
    const stdout = execFileSync('node', [selector, lane], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...inheritedEnv(),
        GITHUB_SHA: mergeSha,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return { output: readFileSync(outputPath, 'utf8').trim(), stdout }
  } finally {
    rmSync(runner, { recursive: true, force: true })
  }
}

const pullRequest = (base: string, head: string) => ({
  pull_request: { base: { sha: base }, head: { sha: head } },
})

test('a docs-only PR behind main does not inherit unrelated main product changes', () => {
  withRepository((directory, git) => {
    const ancestor = commit(directory, git, 'README.md')
    git('checkout', '-qb', 'topic')
    const head = commit(directory, git, 'docs/note.md')
    git('checkout', '--detach', ancestor)
    const base = commit(directory, git, 'packages/ui/src/styles/theme.css')
    expect(runSelector(directory, 'visual', 'pull_request', pullRequest(base, head)).output).toBe(
      'applicable=false\nworkspace=false\nchat=false'
    )
    expect(runSelector(directory, 'host', 'pull_request', pullRequest(base, head)).output).toBe(
      'applicable=false'
    )
  })
})

test('database proofs skip only a positively identified documentation-only change', () => {
  expect(selectLane('database', ['README.md', 'docs/guides/setup.md'])).toEqual({
    applicable: false,
  })
  for (const path of [
    'packages/db/src/schema/index.ts',
    'packages/ui/src/styles/theme.css',
    'apps/web/src/server/auth.ts',
    'scripts/ci/ci-lane-selection.mjs',
    'scripts/ci/ci-changed-paths.mjs',
    '.gitlab-ci.yml',
    'bun.lock',
    'docs/specs/runtime.json',
    'docs/fixture.sql',
    'unknown-new-input',
  ]) {
    expect(selectLane('database', ['README.md', path])).toEqual({ applicable: true })
  }
})

test(
  'reads the pull request diff from the event commits and writes the step outputs',
  () => {
    withRepository((directory, git) => {
      commit(directory, git, 'README.md')
      const base = git('rev-parse', 'HEAD')
      const docs = commit(directory, git, 'docs/note.md')
      const chat = commit(directory, git, chatBaseline)
      const shared = commit(directory, git, 'packages/ui/src/styles/theme.css')

      expect(runSelector(directory, 'visual', 'pull_request', pullRequest(base, docs)).output).toBe(
        'applicable=false\nworkspace=false\nchat=false'
      )
      expect(runSelector(directory, 'visual', 'pull_request', pullRequest(docs, chat)).output).toBe(
        'applicable=true\nworkspace=false\nchat=true'
      )
      expect(
        runSelector(directory, 'visual', 'pull_request', pullRequest(base, shared)).output
      ).toBe('applicable=true\nworkspace=true\nchat=true')
      expect(runSelector(directory, 'host', 'pull_request', pullRequest(base, docs)).output).toBe(
        'applicable=false'
      )
      expect(runSelector(directory, 'host', 'pull_request', pullRequest(docs, shared)).output).toBe(
        'applicable=true'
      )
    })
  },
  realGitTimeout
)

test(
  'fetches missing immutable base and head commits in a shallow checkout before selecting suites',
  () => {
    withRepository((directory, git) => {
      const base = commit(directory, git, 'README.md')
      const head = commit(directory, git, chatBaseline)
      const unrelated = commit(directory, git, 'docs/other.md')
      const remote = join(directory, 'origin.git')
      git('init', '--bare', remote)
      git('remote', 'add', 'origin', pathToFileURL(remote).href)
      git(
        'push',
        '--quiet',
        'origin',
        `${base}:refs/heads/event-base`,
        `${head}:refs/heads/event-head`,
        `${unrelated}:refs/heads/unrelated`
      )

      const shallow = mkdtempSync(join(tmpdir(), 'adea-lane-selection-shallow-'))
      try {
        execFileSync(
          'git',
          [
            'clone',
            '--quiet',
            '--depth=1',
            '--branch',
            'unrelated',
            pathToFileURL(remote).href,
            shallow,
          ],
          { stdio: 'ignore' }
        )
        expect(
          execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
            cwd: shallow,
            encoding: 'utf8',
          }).trim()
        ).toBe('true')
        expect(() =>
          execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], {
            cwd: shallow,
            stdio: 'ignore',
          })
        ).toThrow()
        expect(() =>
          execFileSync('git', ['cat-file', '-e', `${head}^{commit}`], {
            cwd: shallow,
            stdio: 'ignore',
          })
        ).toThrow()

        expect(runSelector(shallow, 'visual', 'pull_request', pullRequest(base, head)).output).toBe(
          'applicable=true\nworkspace=false\nchat=true'
        )
        expect(
          execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], {
            cwd: shallow,
            stdio: 'ignore',
          })
        ).toBeDefined()
        expect(
          execFileSync('git', ['cat-file', '-e', `${head}^{commit}`], {
            cwd: shallow,
            stdio: 'ignore',
          })
        ).toBeDefined()
      } finally {
        rmSync(shallow, { recursive: true, force: true })
      }
    })
  },
  realGitTimeout
)

test(
  'dispatches and unreadable diffs run the full lane instead of skipping it',
  () => {
    withRepository((directory, git) => {
      const head = commit(directory, git, 'docs/note.md')
      expect(runSelector(directory, 'visual', 'workflow_dispatch', {}).output).toBe(
        'applicable=true\nworkspace=true\nchat=true'
      )
      expect(
        runSelector(directory, 'host', 'pull_request', pullRequest('0'.repeat(40), head)).output
      ).toBe('applicable=true')
      expect(
        runSelector(directory, 'visual', 'pull_request', pullRequest('f'.repeat(40), head)).output
      ).toBe('applicable=true\nworkspace=true\nchat=true')
    })
  },
  realGitTimeout
)

test('unknown events and unresolvable immutable refs conservatively run every suite', () => {
  withRepository((directory, git) => {
    const head = commit(directory, git, 'docs/note.md')
    expect(
      runSelector(directory, 'visual', 'pull_request_target', pullRequest(head, head)).output
    ).toBe('applicable=true\nworkspace=true\nchat=true')
    expect(
      runSelector(directory, 'visual', 'pull_request', pullRequest('f'.repeat(40), head)).output
    ).toBe('applicable=true\nworkspace=true\nchat=true')
    expect(runSelector(directory, 'visual', 'pull_request', {}).output).toBe(
      'applicable=true\nworkspace=true\nchat=true'
    )
  })
})

async function selectorEntry(
  lane: string,
  event: unknown,
  diff: string,
  eventName = 'pull_request',
  simulateFetchTimeout = false
) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-selector-entry-'))
  const eventPath = join(directory, 'event.json')
  const outputPath = join(directory, 'output')
  writeFileSync(eventPath, typeof event === 'string' ? event : JSON.stringify(event))
  writeFileSync(outputPath, '')
  const previous = { argv: process.argv, env: process.env }
  const output = spyOn(console, 'log').mockImplementation(() => {})
  const warning = spyOn(console, 'warn').mockImplementation(() => {})
  const git = spyOn(childProcess, 'execFileSync').mockImplementation(((...args: unknown[]) => {
    const gitArgs = args[1] as string[] | undefined
    if (simulateFetchTimeout && gitArgs?.[0] === 'cat-file') {
      throw new Error('missing event commit')
    }
    if (simulateFetchTimeout && gitArgs?.[0] === 'fetch') {
      throw new Error('spawnSync git ETIMEDOUT')
    }
    if (gitArgs?.[0] === 'merge-base') return 'a'.repeat(40)
    return diff
  }) as never)
  try {
    process.argv = [process.execPath, selector, lane]
    process.env = {
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
    }
    await import(`./ci-lane-selection.mjs?entry=${crypto.randomUUID()}`)
    return {
      output: readFileSync(outputPath, 'utf8'),
      gitCalls: [...git.mock.calls],
      warnings: warning.mock.calls.flat().join('\n'),
    }
  } finally {
    process.argv = previous.argv
    process.env = previous.env
    git.mockRestore()
    output.mockRestore()
    warning.mockRestore()
    rmSync(directory, { recursive: true, force: true })
  }
}

test('instrumented selector binds its diff to exact immutable event refs and preserves NUL paths', async () => {
  const before = 'a'.repeat(40),
    after = 'b'.repeat(40)
  const result = await selectorEntry(
    'visual',
    pullRequest(before, after),
    'packages/ui/name\nwith-newline.ts\0'
  )
  expect(result.output).toBe('applicable=true\nworkspace=true\nchat=true\n')
  expect(result.gitCalls).toHaveLength(4)
  expect(result.gitCalls[0]?.[0]).toBe('git')
  expect(result.gitCalls[0]?.[1]).toEqual(['cat-file', '-e', `${before}^{commit}`])
  expect(result.gitCalls[1]?.[1]).toEqual(['cat-file', '-e', `${after}^{commit}`])
  expect(result.gitCalls[2]?.[1]).toEqual(['merge-base', '--all', before, after])
  expect(result.gitCalls[3]?.[1]).toEqual([
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    before,
    after,
    '--',
  ])
  const decoy = await selectorEntry(
    'visual',
    pullRequest(before, after),
    'docs/note\npackages/ui/decoy.ts\0'
  )
  expect(decoy.output).toBe('applicable=false\nworkspace=false\nchat=false\n')
  expect(decoy.gitCalls).toHaveLength(4)
})

test('event commit fetch is bounded and non-interactive, with timeout falling back to all suites', async () => {
  const result = await selectorEntry(
    'visual',
    pullRequest('a'.repeat(40), 'b'.repeat(40)),
    '',
    'pull_request',
    true
  )
  expect(result.output).toBe('applicable=true\nworkspace=true\nchat=true\n')
  expect(result.warnings).toContain('Change detection failed')
  const fetchCall = result.gitCalls.find((call) => {
    const args = call[1] as string[] | undefined
    return args?.[0] === 'fetch'
  })
  expect(fetchCall).toBeDefined()
  const fetchArgs = fetchCall?.[1] as string[]
  expect(fetchArgs.slice(0, 5)).toEqual([
    'fetch',
    '--no-tags',
    '--depth=2',
    'origin',
    'a'.repeat(40),
  ])
  expect(fetchArgs[5]).toBe('b'.repeat(40))
  const fetchOptions = fetchCall?.[2] as {
    timeout?: number
    env?: Record<string, string | undefined>
  }
  expect(fetchOptions.timeout).toBe(20_000)
  expect(fetchOptions.env?.GIT_TERMINAL_PROMPT).toBe('0')
  expect(fetchOptions.env?.GITHUB_EVENT_NAME).toBe('pull_request')
})

test('instrumented selector skips docs-only input and never guesses an invalid event diff', async () => {
  const refs = pullRequest('a'.repeat(40), 'b'.repeat(40))
  expect((await selectorEntry('visual', refs, 'docs/note.md\0')).output).toBe(
    'applicable=false\nworkspace=false\nchat=false\n'
  )
  for (const event of [
    pullRequest('0'.repeat(40), 'b'.repeat(40)),
    pullRequest('A'.repeat(40), 'b'.repeat(40)),
    pullRequest('$(touch /tmp/should-not-exist)', 'b'.repeat(40)),
    '{invalid',
  ]) {
    const result = await selectorEntry('visual', event, '')
    expect(result.output).toBe('applicable=true\nworkspace=true\nchat=true\n')
    expect(result.gitCalls).toHaveLength(0)
    expect(result.warnings).toContain('Change detection failed')
  }
  const dispatched = await selectorEntry('host', {}, '', 'workflow_dispatch')
  expect(dispatched.output).toBe('applicable=true\n')
  expect(dispatched.gitCalls).toHaveLength(0)
  await expect(selectorEntry('unknown', {}, '')).rejects.toThrow('Usage:')
})

test('a mismatched synthetic merge makes every selector run its full lane', () => {
  withRepository((directory, git) => {
    const base = commit(directory, git, 'README.md')
    const head = commit(directory, git, 'docs/note.md')
    for (const lane of ['visual', 'host', 'database']) {
      const result = runSelector(directory, lane, 'pull_request', pullRequest(base, head), head)
      expect(result.output).toBe(
        lane === 'visual' ? 'applicable=true\nworkspace=true\nchat=true' : 'applicable=true'
      )
    }
  })
})

test('the GitLab test lanes skip only a positively identified documentation-only change', () => {
  expect(selectLane('tests', ['README.md', 'docs/guides/setup.md'])).toEqual({
    applicable: false,
  })
  for (const path of ['apps/web/src/server/auth.ts', '.gitlab-ci.yml', 'bun.lock', 'x.sql']) {
    expect(selectLane('tests', ['README.md', path])).toEqual({ applicable: true })
  }
})

test(
  'reads a GitLab merge request diff from its diff base and prints the selection without a step output file',
  () => {
    withRepository((directory, git) => {
      const base = commit(directory, git, 'README.md')
      const docs = commit(directory, git, 'docs/note.md')
      const code = commit(directory, git, 'packages/ui/src/styles/theme.css')
      const run = (head: string, diffBase: string) => {
        const { GITHUB_EVENT_NAME: _a, GITHUB_OUTPUT: _b, ...inherited } = inheritedEnv()
        return execFileSync('node', [selector, 'tests'], {
          cwd: directory,
          encoding: 'utf8',
          env: {
            ...inherited,
            CI_PIPELINE_SOURCE: 'merge_request_event',
            CI_MERGE_REQUEST_DIFF_BASE_SHA: diffBase,
            CI_COMMIT_SHA: head,
          },
        }).trim()
      }
      expect(run(docs, base)).toBe('{"applicable":false}')
      expect(run(code, base)).toBe('{"applicable":true}')
      // An unusable diff base fails open to the full lane.
      expect(run(docs, 'not-a-sha')).toBe('{"applicable":true}')
    })
  },
  realGitTimeout
)

test('E2E runs for anything the web app loads and skips desktop-, CLI- and CI-only changes', () => {
  expect(selectLane('e2e', ['apps/web/src/routes/index.tsx']).applicable).toBe(true)
  expect(selectLane('e2e', ['packages/ui/src/button.tsx']).applicable).toBe(true)
  expect(selectLane('e2e', ['bun.lock']).applicable).toBe(true)
  expect(selectLane('e2e', ['apps/desktop/shell/src/index.ts', '.gitlab-ci.yml']).applicable).toBe(
    false
  )
  expect(fullSelection('e2e')).toEqual({ applicable: true })
})
