import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArguments, prepareLocalReleaseVersion } from './prepare-local-release-version.mjs'

function fixture() {
  const rootDir = mkdtempSync(join(tmpdir(), 'adea-local-version-'))
  const version = '0.112.0'
  const files = ['package.json', 'packages/types/package.json', 'apps/desktop/package.json']
  for (const path of files) {
    const filePath = join(rootDir, path)
    mkdirSync(join(filePath, '..'), { recursive: true })
    writeFileSync(filePath, `${JSON.stringify({ name: path, version }, null, 2)}\n`)
  }
  writeFileSync(
    join(rootDir, '.release-please-manifest.json'),
    `${JSON.stringify({ '.': version })}\n`
  )
  writeFileSync(
    join(rootDir, 'release-please-config.json'),
    JSON.stringify({
      'extra-files': [
        { type: 'json', path: 'packages/types/package.json', jsonpath: '$.version' },
        { type: 'json', path: 'apps/desktop/package.json', jsonpath: '$.version' },
      ],
    })
  )
  writeFileSync(join(rootDir, 'CHANGELOG.md'), '# Changelog\n\n## 0.112.0\n\n* Previous release\n')
  return rootDir
}

function refs({
  dirty = '',
  collision = false,
  localTag = false,
  stale = false,
  subjects = 'feat: local release preparation\nfix: guard tag collisions',
} = {}) {
  return (_rootDir: string, args: string[]) => {
    if (args[0] === 'status') return dirty
    if (args[0] === 'rev-parse') return 'abc123'
    if (args[0] === 'tag') return localTag ? 'v0.113.0' : ''
    if (args[0] === 'ls-remote')
      return [
        `${stale ? 'def456' : 'abc123'}\trefs/heads/main`,
        ...(collision ? ['fedcba\trefs/tags/v0.113.0'] : []),
      ].join('\n')
    if (args[0] === 'log') return subjects
    throw new Error(`unexpected git command ${args.join(' ')}`)
  }
}

describe('prepareLocalReleaseVersion', () => {
  test('dry run validates exact current main and leaves version files unchanged', () => {
    const rootDir = fixture()
    try {
      const before = readFileSync(join(rootDir, 'package.json'), 'utf8')
      const result = prepareLocalReleaseVersion({ rootDir, version: '0.113.0', runGit: refs() })
      expect(result).toMatchObject({
        source: 'abc123',
        previousVersion: '0.112.0',
        version: '0.113.0',
      })
      expect(readFileSync(join(rootDir, 'package.json'), 'utf8')).toBe(before)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('rejects a dirty source tree', () => {
    const rootDir = fixture()
    try {
      expect(() =>
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ dirty: ' M package.json' }),
        })
      ).toThrow('working tree must be clean')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('rejects invalid versions before reading git state', () => {
    const rootDir = fixture()
    try {
      expect(() =>
        prepareLocalReleaseVersion({ rootDir, version: 'v0.113.0', runGit: refs() })
      ).toThrow('expected a stable x.y.z')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('CLI requires exactly one version and accepts only one apply flag', () => {
    expect(parseArguments(['0.113.0'])).toEqual({ version: '0.113.0', apply: false })
    expect(parseArguments(['0.113.0', '--apply'])).toEqual({
      version: '0.113.0',
      apply: true,
    })
    for (const args of [[], ['0.113.0', '0.114.0'], ['0.113.0', '--apply', '--apply']])
      expect(() => parseArguments(args)).toThrow(
        'usage: node scripts/prepare-local-release-version.mjs'
      )
  })

  test('rejects local and remote tag collisions and stale main', () => {
    const rootDir = fixture()
    try {
      expect(() =>
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ collision: true }),
        })
      ).toThrow('release tag v0.113.0 already exists')
      expect(() =>
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ localTag: true }),
        })
      ).toThrow('local release tag v0.113.0 already exists')
      expect(() =>
        prepareLocalReleaseVersion({ rootDir, version: '0.113.0', runGit: refs({ stale: true }) })
      ).toThrow('exact current origin/main')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('fails closed if remote refs cannot be verified or version is not forward', () => {
    const rootDir = fixture()
    try {
      expect(() =>
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: (_root, args) =>
            args[0] === 'status' ? '' : args[0] === 'rev-parse' ? 'abc123' : '',
        })
      ).toThrow('could not verify origin/main')
      expect(() =>
        prepareLocalReleaseVersion({ rootDir, version: '0.112.0', runGit: refs() })
      ).toThrow('must be greater than current')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('rejects malformed changelog headings before writing any version files', () => {
    for (const heading of ['# Changelog Archive\n', '# Changelog', '# Changes\n']) {
      for (const apply of [false, true]) {
        const rootDir = fixture()
        try {
          writeFileSync(join(rootDir, 'CHANGELOG.md'), heading)
          const paths = [
            'package.json',
            'packages/types/package.json',
            'apps/desktop/package.json',
            '.release-please-manifest.json',
            'CHANGELOG.md',
          ]
          const before = paths.map((path) => readFileSync(join(rootDir, path), 'utf8'))
          expect(() =>
            prepareLocalReleaseVersion({ rootDir, version: '0.113.0', apply, runGit: refs() })
          ).toThrow('CHANGELOG.md does not start with the expected heading')
          expect(paths.map((path) => readFileSync(join(rootDir, path), 'utf8'))).toEqual(before)
        } finally {
          rmSync(rootDir, { recursive: true, force: true })
        }
      }
    }
  })

  test('apply updates manifest, all configured package versions and changelog', () => {
    const rootDir = fixture()
    try {
      prepareLocalReleaseVersion({ rootDir, version: '0.113.0', apply: true, runGit: refs() })
      for (const path of [
        'package.json',
        'packages/types/package.json',
        'apps/desktop/package.json',
      ])
        expect(JSON.parse(readFileSync(join(rootDir, path), 'utf8')).version).toBe('0.113.0')
      expect(
        JSON.parse(readFileSync(join(rootDir, '.release-please-manifest.json'), 'utf8'))['.']
      ).toBe('0.113.0')
      expect(readFileSync(join(rootDir, 'CHANGELOG.md'), 'utf8')).toContain('## 0.113.0')
      const replacementTokens = refs({ subjects: 'feat: literal $& and $1 tokens' })
      const tokenRoot = fixture()
      try {
        prepareLocalReleaseVersion({
          rootDir: tokenRoot,
          version: '0.113.0',
          apply: true,
          runGit: replacementTokens,
        })
        expect(readFileSync(join(tokenRoot, 'CHANGELOG.md'), 'utf8')).toContain(
          '* feat: literal $& and $1 tokens'
        )
      } finally {
        rmSync(tokenRoot, { recursive: true, force: true })
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})
