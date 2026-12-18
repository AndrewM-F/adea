import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArguments, prepareLocalReleaseVersion } from './prepare-local-release-version.ts'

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
  return (_rootDir: string, args: readonly string[]) => {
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
  test('dry run validates exact current main and leaves version files unchanged', async () => {
    const rootDir = fixture()
    try {
      const before = readFileSync(join(rootDir, 'package.json'), 'utf8')
      const result = await prepareLocalReleaseVersion({
        rootDir,
        version: '0.113.0',
        runGit: refs(),
      })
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

  test('rejects a dirty source tree', async () => {
    const rootDir = fixture()
    try {
      await expect(
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ dirty: ' M package.json' }),
        })
      ).rejects.toThrow('working tree must be clean')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('rejects invalid versions before reading git state', async () => {
    const rootDir = fixture()
    try {
      await expect(
        prepareLocalReleaseVersion({ rootDir, version: 'v0.113.0', runGit: refs() })
      ).rejects.toThrow('expected a stable x.y.z')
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
        'usage: node scripts/release/prepare-local-release-version.ts'
      )
  })

  test('rejects local and remote tag collisions and stale main', async () => {
    const rootDir = fixture()
    try {
      await expect(
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ collision: true }),
        })
      ).rejects.toThrow('release tag v0.113.0 already exists')
      await expect(
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: refs({ localTag: true }),
        })
      ).rejects.toThrow('local release tag v0.113.0 already exists')
      await expect(
        prepareLocalReleaseVersion({ rootDir, version: '0.113.0', runGit: refs({ stale: true }) })
      ).rejects.toThrow('exact current origin/main')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('fails closed if remote refs cannot be verified or version is not forward', async () => {
    const rootDir = fixture()
    try {
      await expect(
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          runGit: (_root, args) =>
            args[0] === 'status' ? '' : args[0] === 'rev-parse' ? 'abc123' : '',
        })
      ).rejects.toThrow('could not verify origin/main')
      await expect(
        prepareLocalReleaseVersion({ rootDir, version: '0.112.0', runGit: refs() })
      ).rejects.toThrow('must be greater than current')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('rejects malformed changelog headings before writing any version files', async () => {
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
          await expect(
            prepareLocalReleaseVersion({ rootDir, version: '0.113.0', apply, runGit: refs() })
          ).rejects.toThrow('CHANGELOG.md does not start with the expected heading')
          expect(paths.map((path) => readFileSync(join(rootDir, path), 'utf8'))).toEqual(before)
        } finally {
          rmSync(rootDir, { recursive: true, force: true })
        }
      }
    }
  })

  test('apply updates manifest, all configured package versions and changelog', async () => {
    const rootDir = fixture()
    try {
      await prepareLocalReleaseVersion({ rootDir, version: '0.113.0', apply: true, runGit: refs() })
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
        await prepareLocalReleaseVersion({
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

  test('refuses a manifest without a root version and an extra file it cannot rewrite', async () => {
    const rootDir = fixture()
    try {
      writeFileSync(join(rootDir, '.release-please-manifest.json'), '{"packages/x": "1.0.0"}\n')
      await expect(
        prepareLocalReleaseVersion({ rootDir, version: '0.113.0', runGit: refs() })
      ).rejects.toThrow('Release Please root version is missing from manifest')

      writeFileSync(join(rootDir, '.release-please-manifest.json'), '{".": "0.112.0"}\n')
      writeFileSync(
        join(rootDir, 'release-please-config.json'),
        JSON.stringify({
          'extra-files': [{ type: 'toml', path: 'Cargo.toml', jsonpath: '$.version' }],
        })
      )
      await expect(
        prepareLocalReleaseVersion({ rootDir, version: '0.113.0', runGit: refs() })
      ).rejects.toThrow('unsupported Release Please extra-file mapping: Cargo.toml')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('refuses a package whose version has drifted from the manifest, writing nothing', async () => {
    const rootDir = fixture()
    try {
      const drifted = join(rootDir, 'apps/desktop/package.json')
      writeFileSync(drifted, `${JSON.stringify({ name: 'desktop', version: '0.111.0' })}\n`)
      const manifest = readFileSync(join(rootDir, '.release-please-manifest.json'), 'utf8')
      await expect(
        prepareLocalReleaseVersion({
          rootDir,
          version: '0.113.0',
          apply: true,
          runGit: refs(),
        })
      ).rejects.toThrow('apps/desktop/package.json version 0.111.0 does not match manifest 0.112.0')
      expect(readFileSync(join(rootDir, '.release-please-manifest.json'), 'utf8')).toBe(manifest)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('a release with no commits since the last tag says so in its notes', async () => {
    const rootDir = fixture()
    try {
      const plan = await prepareLocalReleaseVersion({
        rootDir,
        version: '0.112.1',
        apply: true,
        runGit: refs({ subjects: '' }),
      })
      expect(plan).toEqual({
        source: 'abc123',
        previousVersion: '0.112.0',
        version: '0.112.1',
        files: [
          'package.json',
          'packages/types/package.json',
          'apps/desktop/package.json',
          '.release-please-manifest.json',
          'CHANGELOG.md',
        ],
      })
      expect(readFileSync(join(rootDir, 'CHANGELOG.md'), 'utf8')).toStartWith(
        '# Changelog\n\n## 0.112.1\n\n* No conventional commits since the previous release.\n\n## 0.112.0'
      )
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('the default git runner reads the real repository and reports its failure', async () => {
    const rootDir = fixture()
    try {
      // Not a git repository: the real `git status` fails, and its message is the error.
      await expect(prepareLocalReleaseVersion({ rootDir, version: '0.113.0' })).rejects.toThrow(
        /not a git repository/
      )
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})

describe('the prepare-local-release-version command', () => {
  test('prints the usage and fails for a bad command line', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, 'prepare-local-release-version.ts'),
        '0.113.0',
        '--force',
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(
      'usage: node scripts/release/prepare-local-release-version.ts <x.y.z> [--apply]'
    )
  })
})
