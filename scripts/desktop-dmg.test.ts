import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  ftruncateSync,
  closeSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDesktopDmg,
  imageCapacityMiB,
  stagedTreeSize,
  runCommand as runDmgCommand,
  runDesktopDmgCli,
} from './create-desktop-dmg.mjs'

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'adea-dmg-test-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('capacity counts sparse logical bytes and does not follow the Applications symlink', () =>
  fixture((root) => {
    const file = openSync(join(root, 'payload.tar.zst'), 'w')
    try {
      ftruncateSync(file, 128 * 1024 * 1024)
    } finally {
      closeSync(file)
    }
    symlinkSync('/Applications', join(root, 'Applications'))
    const size = stagedTreeSize(root)
    expect(size.logicalBytes).toBe(128 * 1024 * 1024)
    expect(size.allocatedBytes).toBeLessThan(size.logicalBytes)
    expect(size.entries).toBe(3)
    expect(imageCapacityMiB(size)).toBeGreaterThan(192)
    expect(() => imageCapacityMiB({ logicalBytes: NaN, entries: 1 })).toThrow(
      'DMG_STAGE_SIZE_INVALID'
    )
  }))

test('packaging retains payload, supplies explicit capacity, and removes only its staging tree', () =>
  fixture((root) => {
    const app = join(root, 'Adea.app')
    mkdirSync(app)
    writeFileSync(join(app, 'payload'), 'unchanged payload')
    const calls = []
    let staging
    const run = (command, args) => {
      calls.push({ command, args })
      if (command.endsWith('/ditto')) {
        staging = args[1]
        cpSync(args[0], args[1], { recursive: true })
      }
    }
    const result = runDesktopDmgCli([app, join(root, 'stable-Adea.dmg')], {
      platform: 'darwin',
      run,
    })
    const create = calls.find((call) => call.command.endsWith('/hdiutil'))
    expect(create.args).toContain('-size')
    expect(create.args).toContain(`${result.capacityMiB}m`)
    expect(create.args).toContain('ULFO')
    expect(
      calls.some((call) => call.command.endsWith('/hdiutil') && call.args[0] === 'verify')
    ).toBe(true)
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(join(app, 'payload'))).toBe(true)
  }))

test('image failure remains fatal, records mount diagnostics, and cleans up staging', () =>
  fixture((root) => {
    const app = join(root, 'Adea.app')
    mkdirSync(app)
    const calls = []
    let staging
    const run = (command, args) => {
      calls.push({ command, args })
      if (command.endsWith('/ditto')) {
        staging = args[1]
        cpSync(args[0], args[1], { recursive: true })
      }
      if (args[0] === 'create') throw new Error('synthetic hdiutil failure')
    }
    expect(() =>
      createDesktopDmg({
        appPath: app,
        outputPath: join(root, 'stable-Adea.dmg'),
        platform: 'darwin',
        run,
      })
    ).toThrow('synthetic hdiutil failure')
    expect(calls.some((call) => call.command.endsWith('/hdiutil') && call.args[0] === 'info')).toBe(
      true
    )
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(app)).toBe(true)
  }))

test('only the explicit release lane delegates DMG creation; local builds keep the default', () => {
  for (const external of [undefined, '1']) {
    const env = { ...process.env }
    delete env.ADEA_RELEASE_EXTERNAL_DMG
    if (external) env.ADEA_RELEASE_EXTERNAL_DMG = external
    const result = spawnSync(
      'bun',
      [
        '-e',
        `import config from './apps/desktop/shell/electrobun.config.ts'; if (config.build.mac.createDmg !== ${external !== '1'}) process.exit(1);`,
      ],
      { cwd: new URL('..', import.meta.url), env, encoding: 'utf8' }
    )
    expect(result.status).toBe(0)
  }
})

test('default command execution preserves success, startup errors and nonzero exits', () => {
  expect(() => runDmgCommand(process.execPath, ['-e', 'process.exit(0)'])).not.toThrow()
  expect(() => runDmgCommand('/definitely-missing-adea-dmg-command', [])).toThrow('ENOENT')
  expect(() => runDmgCommand(process.execPath, ['-e', 'process.exit(7)'])).toThrow(
    'DMG_COMMAND_FAILED'
  )
})

test('invalid platform and input paths fail before any image command', () =>
  fixture((root) => {
    const app = join(root, 'Adea.app')
    mkdirSync(app)
    const outputPath = join(root, 'stable-Adea.dmg')
    let commandCalled = false
    const run = () => {
      commandCalled = true
      throw new Error('unexpected command')
    }
    expect(() => createDesktopDmg({ appPath: app, outputPath, platform: 'linux', run })).toThrow(
      'DMG_REQUIRES_MACOS'
    )
    expect(() =>
      createDesktopDmg({
        appPath: app,
        outputPath: join(root, 'wrong.dmg'),
        platform: 'darwin',
        run,
      })
    ).toThrow('DMG_PATH_INVALID')
    const file = join(root, 'File.app')
    writeFileSync(file, 'not an app directory')
    expect(() => createDesktopDmg({ appPath: file, outputPath, platform: 'darwin', run })).toThrow(
      'DMG_PATH_INVALID'
    )
    const alias = join(root, 'Alias.app')
    symlinkSync(app, alias)
    expect(() => createDesktopDmg({ appPath: alias, outputPath, platform: 'darwin', run })).toThrow(
      'DMG_PATH_INVALID'
    )
    expect(() =>
      createDesktopDmg({ appPath: join(root, 'Missing.app'), outputPath, platform: 'darwin', run })
    ).toThrow('ENOENT')
    expect(commandCalled).toBe(false)
  }))

test('unrepresentable filesystem metadata and image capacity are refused', () =>
  fixture((root) => {
    const unsafeStat = (path) => {
      expect(path).toBe(root)
      return {
        isFile: () => true,
        isDirectory: () => false,
        size: Number.MAX_SAFE_INTEGER + 1,
        blocks: 0,
      }
    }
    expect(() => stagedTreeSize(root, unsafeStat)).toThrow('DMG_STAGE_SIZE_UNSAFE')
    expect(() => imageCapacityMiB({ logicalBytes: Number.MAX_SAFE_INTEGER, entries: 1 })).toThrow(
      'DMG_STAGE_SIZE_UNSAFE'
    )
    expect(() => imageCapacityMiB({ logicalBytes: 0, entries: 0 })).toThrow(
      'DMG_STAGE_SIZE_INVALID'
    )
    expect(() => imageCapacityMiB({ logicalBytes: -1, entries: 1 })).toThrow(
      'DMG_STAGE_SIZE_INVALID'
    )
  }))

test('diagnostic command failures cannot replace the original packaging failure', () =>
  fixture((root) => {
    const app = join(root, 'Adea.app')
    mkdirSync(app)
    const primary = new Error('original image failure')
    let staging
    const run = (command, args) => {
      if (command.endsWith('/ditto')) {
        staging = args[1]
        cpSync(args[0], args[1], { recursive: true })
      }
      if (command.endsWith('/hdiutil')) {
        if (args[0] === 'create') throw primary
        throw new Error('failed mount diagnostic')
      }
      if (command.endsWith('/df') && args.length === 1) throw new Error('failed disk diagnostic')
    }
    let caught
    try {
      createDesktopDmg({
        appPath: app,
        outputPath: join(root, 'stable-Adea.dmg'),
        platform: 'darwin',
        run,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(primary)
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(app)).toBe(true)
  }))

test('CLI arity fails with usage and valid arguments reach the guarded packager', () => {
  expect(() => runDesktopDmgCli([])).toThrow('usage:')
  expect(() => runDesktopDmgCli(['one', 'two', 'three'])).toThrow('usage:')
  expect(() => runDesktopDmgCli(['Adea.app', 'stable-Adea.dmg'], { platform: 'linux' })).toThrow(
    'DMG_REQUIRES_MACOS'
  )
  const result = spawnSync(process.execPath, ['scripts/create-desktop-dmg.mjs'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('usage: create-desktop-dmg.mjs')
})

test('checksum verification failure blocks release staging after successful creation', () =>
  fixture((root) => {
    const app = join(root, 'Adea.app')
    mkdirSync(app)
    const calls = []
    let staging
    const rejected = new Error('synthetic checksum mismatch')
    const run = (command, args) => {
      calls.push({ command, args })
      if (command.endsWith('/ditto')) {
        staging = args[1]
        cpSync(args[0], args[1], { recursive: true })
      }
      if (command.endsWith('/hdiutil') && args[0] === 'verify') throw rejected
    }
    let caught
    try {
      createDesktopDmg({
        appPath: app,
        outputPath: join(root, 'stable-Adea.dmg'),
        platform: 'darwin',
        run,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(rejected)
    expect(
      calls.some((call) => call.command.endsWith('/hdiutil') && call.args[0] === 'create')
    ).toBe(true)
    expect(calls.some((call) => call.command.endsWith('/hdiutil') && call.args[0] === 'info')).toBe(
      true
    )
    expect(calls.some((call) => call.command.endsWith('/df') && call.args.length === 1)).toBe(true)
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(app)).toBe(true)
  }))
