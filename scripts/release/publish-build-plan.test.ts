import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildOrder, main, pendingBuildPackages, readBuildPlan } from './publish-build-plan.ts'
const audio = { path: 'packages/audio', name: '@adea-ai/audio', version: '1.0.0' }
const spatial = { path: 'packages/spatial', name: '@adea-ai/spatial', version: '1.0.0' }
const appSdk = { path: 'packages/app-sdk', name: '@adea-ai/app-sdk', version: '1.0.0' }
test('published versions have no build', () => {
  expect(pendingBuildPackages([audio, spatial], () => '1.0.0')).toEqual([])
})
test('partial publication selects only missing package', () => {
  expect(
    pendingBuildPackages([audio, spatial], (spec: string) =>
      spec.includes('audio') ? '1.0.0' : null
    )
  ).toEqual([spatial])
})
test('registry failure and downgrade refuse planning', () => {
  expect(() =>
    pendingBuildPackages([audio], () => {
      throw new Error('503')
    })
  ).toThrow('503')
  expect(() =>
    pendingBuildPackages([audio], (_: string, field: string) =>
      field === 'version' ? null : '2.0.0'
    )
  ).toThrow('below')
})
test('dependency order includes published build prerequisite without republishing it', () => {
  expect(
    buildOrder(
      [audio, { ...spatial, dependencies: { '@adea-ai/audio': 'workspace:*' } }],
      [spatial]
    )
  ).toEqual(['packages/audio', 'packages/spatial'])
  expect(buildOrder([audio, spatial], [spatial])).toEqual(['packages/spatial'])
})
test('unknown dependencies, changed versions and cycles fail closed', () => {
  expect(() =>
    buildOrder([{ ...audio, dependencies: { missing: 'workspace:*' } }], [audio])
  ).toThrow()
  expect(() => buildOrder([audio], [{ ...audio, version: '2.0.0' }])).toThrow()
  expect(() =>
    buildOrder([{ ...audio, dependencies: { '@adea-ai/audio': 'workspace:*' } }], [audio])
  ).toThrow('cycle')
})

test('the plan and build commands bind selection to source and build only its closure', () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-plan-fixture-'))
  const bin = join(root, 'bin')
  const priorPath = process.env.PATH
  const priorLog = process.env.PUBLISH_TEST_LOG
  try {
    mkdirSync(bin)
    for (const pkg of [appSdk, audio, spatial]) {
      mkdirSync(join(root, pkg.path), { recursive: true })
      writeFileSync(join(root, pkg.path, 'package.json'), JSON.stringify(pkg))
    }
    const commands: Record<string, string> = {
      git: '#!/bin/sh\nprintf "%040d\\n" 1\n',
      npm: '#!/bin/sh\ncase "$2" in @adea-ai/audio@1.0.0|@adea-ai/app-sdk@1.0.0) echo 1.0.0;; *@1.0.0) echo E404 >&2; exit 1;; *) echo 0.9.0;; esac\n',
      bun: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PUBLISH_TEST_LOG"\n',
    }
    for (const [name, content] of Object.entries(commands)) {
      writeFileSync(join(bin, name), content)
      chmodSync(join(bin, name), 0o755)
    }
    process.env.PATH = `${bin}:${priorPath}`
    process.env.PUBLISH_TEST_LOG = join(root, 'builds')
    const file = join(root, 'plan.json')
    expect(() => main(['bad', file], root)).toThrow('Usage:')
    main(['plan', file], root)
    expect(readBuildPlan(root, file)).toEqual([spatial])
    expect(() => main(['plan', file], root)).toThrow()
    main(['build', file], root)
    expect(readFileSync(join(root, 'builds'), 'utf8').trim().split('\n')).toEqual([
      'run --cwd packages/spatial build',
    ])
    writeFileSync(file, JSON.stringify({ source: 'bad', packages: [audio] }))
    expect(() => readBuildPlan(root, file)).toThrow('source changed')
    writeFileSync(file, JSON.stringify({ source: '0'.repeat(39) + '1', packages: [audio, audio] }))
    expect(() => readBuildPlan(root, file)).toThrow('Duplicate')
    writeFileSync(
      join(root, spatial.path, 'package.json'),
      JSON.stringify({ ...spatial, version: '2.0.0' })
    )
    writeFileSync(file, JSON.stringify({ source: '0'.repeat(39) + '1', packages: [spatial] }))
    expect(() => readBuildPlan(root, file)).toThrow('Publication plan changed')
    writeFileSync(join(root, spatial.path, 'package.json'), JSON.stringify(spatial))
    writeFileSync(join(bin, 'git'), '#!/bin/sh\necho invalid\n')
    expect(() => readBuildPlan(root, file)).toThrow('Cannot identify release source')
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf "%040d\\n" 1\n')
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho failure >&2\nexit 1\n')
    expect(() => main(['plan', join(root, 'error-plan')], root)).toThrow('Registry lookup failed')
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nexit 1\n')
    writeFileSync(file, JSON.stringify({ source: '0'.repeat(39) + '1', packages: [audio] }))
    expect(() => main(['build', file], root)).toThrow('Build failed')
  } finally {
    process.env.PATH = priorPath
    if (priorLog === undefined) delete process.env.PUBLISH_TEST_LOG
    else process.env.PUBLISH_TEST_LOG = priorLog
    rmSync(root, { recursive: true, force: true })
  }
})
