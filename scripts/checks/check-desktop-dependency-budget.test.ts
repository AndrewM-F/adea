import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import {
  desktopDependencySignature,
  isDesktopBudgetMergeRequest,
  needsDesktopDependencyBudget,
  runDesktopDependencyBudget,
} from './check-desktop-dependency-budget.ts'

function fixture(
  ui = '0.180.15',
  lucide = '1.86.0',
  unrelated = '3.2.1',
  owner = '@adea-ai/ui'
): string {
  return JSON.stringify({
    workspaces: { 'apps/web': { dependencies: { '@adea-ai/ui': ui } } },
    packages: {
      '@adea-ai/ui': [`@adea-ai/ui@${ui}`, '', { dependencies: { '@lucide/solid': lucide } }],
      [`${owner}/@lucide/solid`]: [`@lucide/solid@${lucide}`, '', {}, 'sha512-lucide'],
      other: [`other@${unrelated}`, '', {}],
    },
  })
}

test('detects both known UI regressions and transitive Lucide changes', () => {
  for (const next of [fixture('0.180.16'), fixture('0.180.17'), fixture(undefined, '1.88.0')]) {
    expect(
      needsDesktopDependencyBudget(
        () => ['bun.lock'],
        (side) => (side === 'base' ? fixture() : next)
      )
    ).toBe(true)
  }
})

test('retains placement, aliased resolutions, and integrity in the signature', () => {
  const original = fixture()
  for (const changed of [
    fixture(undefined, undefined, undefined, 'a-nested-package'),
    original.replace('sha512-lucide', 'sha512-changed'),
    original.replace('other@3.2.1', 'npm:@adea-ai/ui@0.180.17'),
  ]) {
    expect(desktopDependencySignature(changed)).not.toBe(desktopDependencySignature(original))
  }
})

test('does not rebuild for unrelated lock changes and runs the guard on its own change', () => {
  expect(
    needsDesktopDependencyBudget(
      () => ['bun.lock'],
      (side) => (side === 'base' ? fixture() : fixture(undefined, undefined, '9.0.0'))
    )
  ).toBe(false)
  expect(
    needsDesktopDependencyBudget(
      () => ['scripts/checks/check-desktop-dependency-budget.ts'],
      (side) => side
    )
  ).toBe(true)
  expect(
    needsDesktopDependencyBudget(
      () => ['README.md'],
      () => 'unused'
    )
  ).toBe(false)
})

test('runs a real check if change detection or lock parsing is unavailable', () => {
  expect(
    needsDesktopDependencyBudget(
      () => {
        throw new Error('missing exact revision')
      },
      () => fixture()
    )
  ).toBe(true)
  expect(
    needsDesktopDependencyBudget(
      () => ['bun.lock'],
      () => '{}'
    )
  ).toBe(true)
  // A lockfile row in a shape this reader does not know is not "nothing changed".
  expect(
    needsDesktopDependencyBudget(
      () => ['bun.lock'],
      () => JSON.stringify({ packages: { '@adea-ai/ui': '@adea-ai/ui@0.180.17' } })
    )
  ).toBe(true)
  expect(
    desktopDependencySignature(readFileSync(new URL('../../bun.lock', import.meta.url), 'utf8'))
  ).toContain('@adea-ai/ui')
})

test('only selects ordinary ready same-project Adea merge requests', () => {
  const env = {
    CI_PIPELINE_SOURCE: 'merge_request_event',
    CI_MERGE_REQUEST_EVENT_TYPE: 'detached',
    CI_PROJECT_ID: '88672280',
    CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '88672280',
    CI_MERGE_REQUEST_PROJECT_ID: '88672280',
    CI_DEFAULT_BRANCH: 'main',
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'main',
  }
  expect(isDesktopBudgetMergeRequest(env)).toBe(true)
  for (const override of [
    { CI_MERGE_REQUEST_DRAFT: 'true' },
    { CI_PIPELINE_SOURCE: 'pipeline' },
    { CI_MERGE_REQUEST_EVENT_TYPE: 'merge_train' },
    { CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '1234' },
    { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'draft' },
  ]) {
    expect(isDesktopBudgetMergeRequest({ ...env, ...override })).toBe(false)
  }
})

test('the gate binds the installed checkout before skipping and propagates a hosted build failure', () => {
  const base = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const env = {
    CI_PIPELINE_SOURCE: 'merge_request_event',
    CI_MERGE_REQUEST_EVENT_TYPE: 'detached',
    CI_PROJECT_ID: '88672280',
    CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '88672280',
    CI_MERGE_REQUEST_PROJECT_ID: '88672280',
    CI_DEFAULT_BRANCH: 'main',
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'main',
    CI_COMMIT_SHA: head,
    CI_MERGE_REQUEST_DIFF_BASE_SHA: base,
  }
  const reads: string[][] = []
  const builds: string[] = []
  const logs: string[] = []
  let checkout = head
  let next = fixture(undefined, undefined, '9.0.0')
  const ports = {
    readGit(args: string[]) {
      reads.push(args)
      if (args[0] === 'rev-parse') return checkout
      if (args[1] === `${base}:bun.lock`) return fixture()
      if (args[1] === `${head}:bun.lock`) return next
      throw new Error('unexpected file read')
    },
    changedPaths: () => ['bun.lock'],
    build(buildEnv: Readonly<Record<string, string | undefined>>) {
      builds.push(buildEnv.ADEA_DESKTOP_RELEASE_BUILD ?? '')
      return 37
    },
    log: (message: string) => {
      logs.push(message)
    },
  }
  expect(runDesktopDependencyBudget({ ...env, CI_MERGE_REQUEST_DRAFT: 'true' }, ports)).toBe(0)
  expect(reads).toEqual([])
  expect(runDesktopDependencyBudget(env, ports)).toBe(0)
  expect(reads).toEqual([
    ['rev-parse', 'HEAD'],
    ['show', `${base}:bun.lock`],
    ['show', `${head}:bun.lock`],
  ])
  expect(builds).toEqual([])
  expect(logs).toEqual(['Desktop dependency budget: no UI or Lucide resolution changes.'])

  next = fixture(undefined, '1.88.0')
  expect(runDesktopDependencyBudget(env, ports)).toBe(37)
  checkout = 'c'.repeat(40)
  reads.length = 0
  expect(runDesktopDependencyBudget(env, ports)).toBe(37)
  expect(reads).toEqual([['rev-parse', 'HEAD']])
  expect(builds).toEqual(['true', 'true'])
})
