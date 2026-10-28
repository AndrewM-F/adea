import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const text = readFileSync(
  resolve(import.meta.dir, '../.github/workflows/draft-installer-qualification.yml'),
  'utf8'
)
const workflow = Bun.YAML.parse(text) as any
const planner = workflow.jobs.plan.steps[0].run as string
const reporter = workflow.jobs.report.steps[0].run as string
const sha = 'a'.repeat(40)
const valid = {
  state: 'open',
  draft: true,
  base: { ref: 'main', repo: { full_name: 'adea-ai/adea' } },
  head: { sha, repo: { full_name: 'adea-ai/adea' } },
}

test('dispatch pins only current same-repository draft heads and rejects stale reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-draft-plan-'))
  try {
    const gh = join(dir, 'gh')
    const output = join(dir, 'output')
    const summary = join(dir, 'summary')
    writeFileSync(
      gh,
      '#!/bin/sh\n[ "$FIXTURE_GH_FAIL" = yes ] && exit 1\nprintf "%s" "$FIXTURE_PR"\n',
      { mode: 0o755 }
    )
    const run = (script: string, overrides: Record<string, string> = {}) => {
      writeFileSync(output, '')
      writeFileSync(summary, '')
      return spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_REPOSITORY: 'adea-ai/adea',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_RUN_ID: '123',
          REQUEST_PR: '7',
          REQUEST_HEAD: sha,
          REQUEST_PLATFORM: 'windows',
          FIXTURE_PR: JSON.stringify(valid),
          BUILD_RESULT: 'success',
          VERIFY_RESULT: 'success',
          ...overrides,
        },
      })
    }
    expect(run(planner).status).toBe(0)
    expect(readFileSync(output, 'utf8')).toContain(`source_sha=${sha}`)
    expect(readFileSync(output, 'utf8')).toContain('windows-x64')
    expect(readFileSync(output, 'utf8')).not.toContain('linux-x64')
    expect(run(planner, { REQUEST_PLATFORM: 'all' }).status).toBe(0)
    const matrixLine = readFileSync(output, 'utf8')
      .split('\n')
      .find((line) => line.startsWith('matrix='))!
    const matrix = JSON.parse(matrixLine.slice('matrix='.length))
    expect(matrix.map((item: { platform: string }) => item.platform)).toEqual([
      'windows-x64',
      'linux-x64',
      'macos-arm64',
    ])
    for (const override of [
      { GITHUB_REF: 'refs/heads/other' },
      { REQUEST_PR: '7;false' },
      { REQUEST_HEAD: 'short' },
      { REQUEST_PLATFORM: 'other' },
      { FIXTURE_PR: JSON.stringify({ ...valid, state: 'closed' }) },
      { FIXTURE_GH_FAIL: 'yes' },
      { FIXTURE_PR: JSON.stringify({ ...valid, draft: false }) },
      { FIXTURE_PR: JSON.stringify({ ...valid, head: { ...valid.head, sha: 'b'.repeat(40) } }) },
      {
        FIXTURE_PR: JSON.stringify({
          ...valid,
          head: { ...valid.head, repo: { full_name: 'other/fork' } },
        }),
      },
      { FIXTURE_PR: JSON.stringify({ ...valid, head: { ...valid.head, repo: null } }) },
      { FIXTURE_PR: JSON.stringify({ ...valid, base: { ...valid.base, ref: 'other' } }) },
    ]) {
      const result = run(planner, override)
      if (result.status === 0) throw new Error(`accepted ${JSON.stringify(override)}`)
    }
    expect(run(reporter).status).toBe(0)
    expect(
      run(reporter, {
        FIXTURE_PR: JSON.stringify({ ...valid, head: { ...valid.head, sha: 'b'.repeat(40) } }),
      }).status
    ).not.toBe(0)
    expect(run(reporter, { VERIFY_RESULT: 'failure' }).status).not.toBe(0)
    expect(run(reporter, { BUILD_RESULT: 'failure' }).status).not.toBe(0)
    expect(run(reporter, { FIXTURE_GH_FAIL: 'yes' }).status).not.toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('draft evidence has separate pinned verifier and no release or signing authority', () => {
  expect(Object.keys(workflow.jobs).toSorted()).toEqual(['build', 'plan', 'report', 'verify'])
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  expect(workflow.permissions).toEqual({})
  expect(workflow['cache-mode']).toBe('none')
  for (const job of Object.values(workflow.jobs) as any[]) {
    expect(job['cache-mode']).toBeUndefined()
  }
  expect(text).not.toContain('${{ secrets.')
  expect(text).not.toContain('contents: write')
  expect(text).not.toContain('release-control.mjs publish')
  expect(workflow.jobs.build.permissions).toEqual({ contents: 'read' })
  expect(workflow.jobs.build.env.PUBLISH_RELEASE).toBe('false')
  expect(workflow.jobs.build.env.ADEA_DESKTOP_RELEASE_BUILD).toBeUndefined()
  expect(workflow.jobs.build.env.GH_TOKEN).toBeUndefined()
  expect(workflow.jobs.verify.env.GH_TOKEN).toBeUndefined()
  expect(workflow.jobs.verify.permissions).toEqual({ contents: 'read' })
  const candidate = workflow.jobs.build.steps.find((s: any) =>
    s.uses?.startsWith('actions/checkout@')
  )
  const verifier = workflow.jobs.verify.steps.find((s: any) =>
    s.uses?.startsWith('actions/checkout@')
  )
  expect(candidate.with.ref).toBe('${{ needs.plan.outputs.source_sha }}')
  expect(verifier.with.ref).toBe('${{ github.sha }}')
  expect(candidate.with['persist-credentials']).toBe(false)
  const buildStep = workflow.jobs.build.steps.find(
    (step: any) => step.name === 'Build pinned candidate installer'
  )
  expect(buildStep.run).toContain('ADEA_DESKTOP_RELEASE_BUILD=true bun run shell:client:build')
  expect(verifier.with['persist-credentials']).toBe(false)
  expect(workflow.jobs.verify.env.PUBLISH_RELEASE).toBe('false')
  expect(workflow.jobs.verify.needs).toEqual(['plan', 'build'])
  expect(workflow.jobs.verify.if).toContain('always()')
  expect(workflow.jobs.verify.if).toContain("needs.plan.result == 'success'")
  expect(workflow.jobs.report.needs).toEqual(['plan', 'build', 'verify'])
})

test('candidate upload rejects unexpected files and symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-draft-payload-'))
  try {
    const candidate = join(dir, 'candidate')
    mkdirSync(candidate)
    const installer = join(candidate, 'Adea-v1.0.0-windows-x64-Setup.zip')
    const archive = join(candidate, 'Adea-v1.0.0-windows-x64.tar.zst')
    writeFileSync(installer, 'installer')
    writeFileSync(archive, 'archive')
    const script = workflow.jobs.build.steps.find(
      (s: any) => s.name === 'Check candidate payload allowlist'
    ).run
    const run = () =>
      spawnSync('bash', ['-c', script], {
        env: {
          ...process.env,
          RUNNER_TEMP: dir,
          RELEASE_TAG: 'v1.0.0',
          INSTALLER_SUFFIX: 'windows-x64-Setup.zip',
          ARCHIVE_SUFFIX: 'windows-x64.tar.zst',
        },
      })
    expect(run().status).toBe(0)
    writeFileSync(join(candidate, 'extra'), 'unexpected')
    expect(run().status).not.toBe(0)
    rmSync(join(candidate, 'extra'))
    rmSync(archive)
    symlinkSync(installer, archive)
    expect(run().status).not.toBe(0)
    const upload = workflow.jobs.build.steps.find(
      (s: any) => s.name === 'Retain candidate payload for independent verification'
    )
    expect(upload.with.path).not.toContain('candidate/*')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
