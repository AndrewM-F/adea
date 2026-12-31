import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  mergeRequestChangedPaths,
  pullRequestChangedPaths,
  pushChangedPaths,
} from './ci-changed-paths.ts'
const gitTimeout = 60_000

function fixture(
  run: (
    directory: string,
    git: (...args: string[]) => string,
    commit: (path: string) => string
  ) => void
) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-ci-diff-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  let revision = 0
  const commit = (path: string) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    writeFileSync(join(directory, path), `fixture revision ${++revision}\n`)
    git('add', '--all')
    git('commit', '-qm', `fixture ${revision}`)
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'CI diff fixture')
    git('config', 'user.email', 'ci-diff@example.invalid')
    commit('README.md')
    run(directory, git, commit)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function paths(
  directory: string,
  base: string,
  head: string,
  merge = '',
  push = false,
  includeHead = false
) {
  const event = push
    ? { before: base, after: head }
    : { pull_request: { base: { sha: base }, head: { sha: head } } }
  const previous = process.cwd()
  try {
    process.chdir(directory)
    return push ? pushChangedPaths(event) : pullRequestChangedPaths(event, merge, { includeHead })
  } finally {
    process.chdir(previous)
  }
}

test(
  'verified synthetic merge and local merge-base exclude unrelated main changes',
  () => {
    fixture((directory, git, commit) => {
      git('checkout', '-qb', 'topic')
      const head = commit('docs/note.md')
      git('checkout', 'main')
      const base = commit('packages/ui/src/styles/theme.css')
      expect(paths(directory, base, head)).toEqual(['docs/note.md'])
      git('merge', '--no-ff', '-m', 'event merge', 'topic')
      const merge = git('rev-parse', 'HEAD')
      expect(paths(directory, base, head, merge)).toEqual(['docs/note.md'])
      // A moving branch must not alter what the immutable event means.
      commit('apps/desktop/later.ts')
      expect(paths(directory, base, head, merge)).toEqual(['docs/note.md'])
    })
  },
  gitTimeout
)

test(
  'a depth-two event merge does not need the missing common ancestor',
  () => {
    fixture((directory, git, commit) => {
      git('checkout', '-qb', 'topic')
      const head = commit('docs/note.md')
      git('checkout', 'main')
      const base = commit('packages/db/src/schema.ts')
      git('merge', '--no-ff', '-m', 'event merge', 'topic')
      const merge = git('rev-parse', 'HEAD')
      const shallow = mkdtempSync(join(tmpdir(), 'adea-ci-diff-shallow-'))
      try {
        execFileSync(
          'git',
          ['clone', '--quiet', '--depth=2', pathToFileURL(directory).href, shallow],
          {
            stdio: 'ignore',
          }
        )
        expect(() =>
          execFileSync('git', ['merge-base', base, head], {
            cwd: shallow,
            stdio: 'ignore',
          })
        ).toThrow()
        expect(paths(shallow, base, head, merge)).toEqual(['docs/note.md'])
        // Without a verified merge or enough ancestry the helper refuses a skip.
        expect(() => paths(shallow, base, head)).toThrow()
      } finally {
        rmSync(shallow, { recursive: true, force: true })
      }
    })
  },
  gitTimeout
)

test(
  'stale, swapped, missing and non-merge event objects cannot authorize skipping',
  () => {
    fixture((directory, git, commit) => {
      git('checkout', '-qb', 'topic')
      const head = commit('docs/note.md')
      git('checkout', 'main')
      const base = commit('packages/ui/src/theme.ts')
      git('merge', '--no-ff', '-m', 'event merge', 'topic')
      const merge = git('rev-parse', 'HEAD')
      const tree = git('rev-parse', 'HEAD^{tree}')
      const swapped = git('commit-tree', tree, '-p', head, '-p', base, '-m', 'wrong parents')
      for (const wrong of [head, base, swapped, 'f'.repeat(40), 'not-a-sha']) {
        expect(() => paths(directory, base, head, wrong)).toThrow()
      }
      expect(() => paths(directory, head, base, merge)).toThrow()
      const unrelated = git('commit-tree', tree, '-m', 'unrelated root')
      expect(() => paths(directory, base, unrelated)).toThrow()
    })
  },
  gitTimeout
)

test(
  'renames, deletions and NUL-separated unusual paths preserve every affected input',
  () => {
    fixture((directory, git, commit) => {
      commit('packages/db/schema.ts')
      const base = commit('packages/auth/deleted.ts')
      mkdirSync(join(directory, 'docs'), { recursive: true })
      git('mv', 'packages/db/schema.ts', 'docs/schema.md')
      rmSync(join(directory, 'packages/auth/deleted.ts'))
      const head = commit('packages/ui/name\nwith-newline.ts ')
      const expected = [
        'docs/schema.md',
        'packages/auth/deleted.ts',
        'packages/db/schema.ts',
        'packages/ui/name\nwith-newline.ts ',
      ]
      expect(paths(directory, base, head)).toEqual(expected)
      expect(paths(directory, base, head, '', true)).toEqual(expected)
    })
  },
  gitTimeout
)

test(
  'a merge request compares its own head with its diff base, and never guesses a missing one',
  () => {
    fixture((directory, git, commit) => {
      const base = git('rev-parse', 'HEAD')
      git('checkout', '-qb', 'topic')
      const head = commit('packages/auth/session.ts')
      const previous = process.cwd()
      try {
        process.chdir(directory)
        expect(
          mergeRequestChangedPaths({ CI_MERGE_REQUEST_DIFF_BASE_SHA: base, CI_COMMIT_SHA: head })
        ).toEqual(['packages/auth/session.ts'])
        for (const env of [
          {},
          { CI_COMMIT_SHA: head },
          { CI_MERGE_REQUEST_DIFF_BASE_SHA: base },
          { CI_MERGE_REQUEST_DIFF_BASE_SHA: base.slice(0, 8), CI_COMMIT_SHA: head },
          { CI_MERGE_REQUEST_DIFF_BASE_SHA: 'main', CI_COMMIT_SHA: head },
        ])
          expect(() => mergeRequestChangedPaths(env)).toThrow('immutable pull request refs')
        // A new branch's first push has an all-zero "before": it cannot be compared either.
        expect(() => pushChangedPaths({ before: '0'.repeat(40), after: head })).toThrow(
          'immutable push refs'
        )
      } finally {
        process.chdir(previous)
      }
    })
  },
  gitTimeout
)

test(
  'exact-head qualification keeps a code change already present on main',
  () => {
    fixture((directory, git, commit) => {
      git('checkout', '-qb', 'topic')
      mkdirSync(join(directory, 'packages/auth'), { recursive: true })
      writeFileSync(join(directory, 'packages/auth/server.mjs'), "import './flags.mjs'\n")
      const head = commit('docs/note.md')
      // Topic head cannot execute: it lacks the module imported by its change.
      expect(() =>
        execFileSync('node', ['packages/auth/server.mjs'], {
          cwd: directory,
          stdio: 'ignore',
        })
      ).toThrow()
      git('checkout', 'main')
      mkdirSync(join(directory, 'packages/auth'), { recursive: true })
      writeFileSync(join(directory, 'packages/auth/server.mjs'), "import './flags.mjs'\n")
      writeFileSync(join(directory, 'packages/auth/flags.mjs'), 'export const enabled = true\n')
      git('add', '--all')
      git('commit', '-qm', 'same code change plus required module on main')
      const base = git('rev-parse', 'HEAD')
      git('merge', '--no-ff', '-m', 'event merge', 'topic')
      const merge = git('rev-parse', 'HEAD')
      execFileSync('node', ['packages/auth/server.mjs'], { cwd: directory, stdio: 'ignore' })
      expect(paths(directory, base, head, merge)).toEqual(['docs/note.md'])
      // Database proofs execute head, not merge. Their selection must retain
      // differences that only the merge's base resolved.
      expect(paths(directory, base, head, merge, false, true)).toContain('packages/auth/flags.mjs')
      const runner = mkdtempSync(join(tmpdir(), 'adea-ci-head-selection-'))
      try {
        const eventPath = join(runner, 'event.json')
        const outputPath = join(runner, 'output')
        writeFileSync(
          eventPath,
          JSON.stringify({
            pull_request: {
              base: { sha: base },
              head: { sha: head },
            },
          })
        )
        const stdout = execFileSync(
          'node',
          [fileURLToPath(new URL('./ci-lane-selection.ts', import.meta.url)), 'database'],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              GITHUB_EVENT_NAME: 'pull_request',
              GITHUB_SHA: merge,
              GITHUB_EVENT_PATH: eventPath,
              GITHUB_OUTPUT: outputPath,
            },
          }
        )
        expect(JSON.parse(stdout)).toEqual({ applicable: true })
      } finally {
        rmSync(runner, { recursive: true, force: true })
      }
    })
  },
  gitTimeout
)
