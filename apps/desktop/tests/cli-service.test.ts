// `adea service` (docs/specs/adea-cli.md, "Background service"): what a reinstall stops and
// restarts on each platform, how the unit names the CLI, and how systemd arguments are quoted.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { installService, selfCommand, servicePlan } from '../shell/src/cli/service'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-cli-service-'))
  directories.push(directory)
  return directory
}

const unix = process.platform !== 'win32'

function recorder() {
  const runs: string[] = []
  return {
    runs,
    run: (argv: readonly string[]) => {
      runs.push(argv.join(' '))
      return { status: 0, stderr: '' }
    },
  }
}

describe('adea service install over a running service', () => {
  const command = ['/home/a/.local/bin/adea', 'serve']

  test('systemd: a fresh install only enables; a reinstall also restarts the running unit', () => {
    const home = scratch()
    const plan = servicePlan({ platform: 'linux', command, dataDir: join(home, 'd'), home })
    const fresh = recorder()
    expect(installService(plan, fresh.run).lines).toContain('The service is installed and started.')
    expect(fresh.runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now adea.service',
    ])
    const again = recorder()
    const result = installService(plan, again.run)
    expect(result.ok).toBe(true)
    expect(result.lines).toContain('The service is reinstalled and restarted.')
    expect(again.runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now adea.service',
      'systemctl --user restart adea.service',
    ])
  })

  test('launchd: a reinstall boots the loaded agent out before bootstrapping it again', () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'darwin',
      command,
      dataDir: join(home, 'd'),
      home,
      uid: 501,
    })
    installService(plan, recorder().run)
    const again = recorder()
    // Booting out an agent that is not loaded fails; the reinstall goes on.
    const result = installService(plan, (argv) => {
      again.run(argv)
      return argv[1] === 'bootout'
        ? { status: 3, stderr: 'No such process' }
        : { status: 0, stderr: '' }
    })
    expect(result.ok).toBe(true)
    expect(again.runs).toEqual([
      'launchctl bootout gui/501/dev.adea.cli',
      `launchctl bootstrap gui/501 ${plan.path}`,
    ])
  })

  test('Task Scheduler: a reinstall ends the running task so /Run starts the new one', () => {
    const dataDir = scratch()
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\a\\bin\\adea.cmd', 'serve'],
      dataDir,
    })
    installService(plan, recorder().run)
    const again = recorder()
    installService(plan, again.run)
    expect(again.runs).toEqual([
      'schtasks /End /TN Adea CLI',
      `schtasks /Create /TN Adea CLI /SC ONLOGON /TR ${plan.path} /F`,
      'schtasks /Run /TN Adea CLI',
    ])
  })
})

describe('the command a service unit runs', () => {
  test('systemd never expands a % in an argument as a specifier', () => {
    const plan = servicePlan({
      platform: 'linux',
      command: ['/opt/adea/bin/adea', 'serve', '--name', '100%h'],
      dataDir: '/srv/%u/adea',
      home: '/home/a',
    })
    expect(plan.contents).toContain('ExecStart=/opt/adea/bin/adea serve --name "100%%h"\n')
    expect(plan.contents).toContain('Environment="ADEA_DATA_DIR=/srv/%%u/adea"\n')
  })

  test.if(unix)(
    'an installed release is run through the launcher link, not its own directory',
    () => {
      const base = scratch()
      const releases = join(base, 'releases')
      const release = join(releases, 'adea-cli-v0.112.0-linux-x64')
      mkdirSync(join(release, 'bin'), { recursive: true })
      mkdirSync(join(release, 'lib'), { recursive: true })
      writeFileSync(join(release, 'bin', 'adea'), '#!/bin/sh\n')
      const bin = join(base, 'bin')
      mkdirSync(bin)
      const options = {
        platform: 'linux' as const,
        arch: 'x64',
        environment: { ADEA_BIN_DIR: bin },
        home: base,
      }
      const runtime = join(release, 'lib', 'bun')
      const main = join(release, 'lib', 'adea.js')
      // No launcher on PATH yet: the release itself.
      expect(selfCommand(runtime, main, options)).toEqual([runtime, main])
      symlinkSync(join(release, 'bin', 'adea'), join(bin, 'adea'))
      expect(selfCommand(runtime, main, options)).toEqual([join(bin, 'adea')])
      // A PATH entry the installer did not make is not trusted to run this CLI.
      rmSync(join(bin, 'adea'))
      symlinkSync('/usr/bin/true', join(bin, 'adea'))
      expect(selfCommand(runtime, main, options)).toEqual([runtime, main])
      // A checkout run and a compiled binary are unchanged.
      expect(
        selfCommand('/usr/bin/bun', '/repo/apps/desktop/shell/src/cli/main.ts', options)
      ).toEqual(['/usr/bin/bun', '/repo/apps/desktop/shell/src/cli/main.ts'])
      expect(selfCommand('/usr/local/bin/adea', '/$bunfs/root/adea', options)).toEqual([
        '/usr/local/bin/adea',
      ])
    }
  )
})
