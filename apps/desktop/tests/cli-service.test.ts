// `adea service` (docs/specs/adea-cli.md, "Background service"): what a reinstall stops and
// restarts on each platform, how the unit names the CLI, and how systemd arguments are quoted.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  controlService,
  installService,
  selfCommand,
  serviceLogs,
  servicePlan,
  uninstallService,
  windowsTaskXml,
} from '../shell/src/cli/service'
import { SERVE_LOCK_STALE_MS, writeServeStatus } from '../shell/src/cli/state'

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
  const argvs: Array<readonly string[]> = []
  return {
    runs,
    argvs,
    run: (argv: readonly string[]) => {
      runs.push(argv.join(' '))
      argvs.push([...argv])
      return { status: 0, stderr: '' }
    },
  }
}

const SCHTASKS = 'C:\\Windows\\System32\\schtasks.exe'

describe('adea service install over a running service', () => {
  const command = ['/home/a/.local/bin/adea', 'serve']

  test('systemd: a fresh install only enables; a reinstall also restarts the running unit', async () => {
    const home = scratch()
    const plan = servicePlan({ platform: 'linux', command, dataDir: join(home, 'd'), home })
    const fresh = recorder()
    expect((await installService(plan, fresh.run)).lines).toContain(
      'The service is installed and started.'
    )
    expect(fresh.runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now adea.service',
    ])
    const again = recorder()
    const result = await installService(plan, again.run)
    expect(result.ok).toBe(true)
    expect(result.lines).toContain('The service is reinstalled and restarted.')
    expect(again.runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now adea.service',
      'systemctl --user restart adea.service',
    ])
  })

  test('launchd: a reinstall boots the loaded agent out before bootstrapping it again', async () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'darwin',
      command,
      dataDir: join(home, 'd'),
      home,
      uid: 501,
    })
    await installService(plan, recorder().run)
    const again = recorder()
    // Booting out an agent that is not loaded fails; the reinstall goes on.
    const result = await installService(plan, (argv) => {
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

  test('Task Scheduler: a reinstall ends the running task so /Run starts the new one', async () => {
    const dataDir = scratch()
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\a\\bin\\adea.cmd', 'serve'],
      dataDir,
      windowsUser: 'PC\\a',
      systemRoot: 'C:\\Windows',
    })
    const taskXml = plan.files![0]!.path
    await installService(plan, recorder().run)
    const again = recorder()
    await installService(plan, again.run)
    expect(again.argvs).toEqual([
      [SCHTASKS, '/End', '/TN', 'Adea CLI'],
      [SCHTASKS, '/Create', '/TN', 'Adea CLI', '/XML', taskXml, '/F'],
      [SCHTASKS, '/Run', '/TN', 'Adea CLI'],
    ])
  })
})

describe('the Windows logon task', () => {
  const command = ['C:\\Users\\a b\\AppData\\Local\\Adea CLI\\bin\\adea.cmd', 'serve']
  const dataDir = 'C:\\Users\\a b\\AppData\\Local\\Adea CLI'
  const decode = (bytes: Uint8Array) => {
    const buffer = Buffer.from(bytes)
    // UTF-16 little endian with its byte order mark: what schtasks /XML reads.
    expect([...buffer.subarray(0, 2)]).toEqual([0xff, 0xfe])
    return buffer.subarray(2).toString('utf16le')
  }

  test('it is registered from an XML for this user only, never /SC ONLOGON or an unquoted /TR', () => {
    const plan = servicePlan({
      platform: 'win32',
      command,
      dataDir,
      windowsUser: 'PC\\a b',
      systemRoot: 'D:\\Win',
    })
    const schtasks = 'D:\\Win\\System32\\schtasks.exe'
    const all = [...plan.replace, ...plan.start, ...plan.restart, ...plan.stop]
    // Always by absolute path, never a schtasks found on PATH.
    expect(all.every((argv) => argv[0] === schtasks)).toBe(true)
    for (const argv of all) {
      expect(argv).not.toContain('ONLOGON')
      expect(argv).not.toContain('/TR')
      expect(argv).not.toContain('/RL')
    }
    // Each argument is its own argv entry, spaces and all; the spawner quotes them.
    const xmlPath = plan.files![0]!.path
    expect(plan.start).toEqual([
      [schtasks, '/Create', '/TN', 'Adea CLI', '/XML', xmlPath, '/F'],
      [schtasks, '/Run', '/TN', 'Adea CLI'],
    ])
    expect(plan.stop).toEqual([
      [schtasks, '/End', '/TN', 'Adea CLI'],
      [schtasks, '/Delete', '/TN', 'Adea CLI', '/F'],
    ])
    const xml = decode(plan.files![0]!.contents as Uint8Array)
    expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-16"?>')
    // The trigger is this user's own logon, and the task runs as that user, unelevated.
    expect(xml).toContain(
      '<LogonTrigger><Enabled>true</Enabled><UserId>PC\\a b</UserId></LogonTrigger>'
    )
    expect(xml).toContain(
      '<Principal id="Author"><UserId>PC\\a b</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>'
    )
    expect(xml).not.toContain('HighestAvailable')
    // No terminal window on the desktop; the script path is quoted, spaces included.
    expect(xml).toContain(
      `<Exec><Command>D:\\Win\\System32\\conhost.exe</Command><Arguments>--headless &quot;${plan.path}&quot;</Arguments></Exec>`
    )
    expect(plan.path).toContain('Adea CLI')
    // Serve runs on; the default limit would end it after 72 hours.
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    // An ordinary process: Task Scheduler's own default is below normal.
    expect(xml).toContain('<Priority>5</Priority>')
  })

  test('names in the XML are escaped, and schtasks defaults to C:\\Windows', () => {
    const xml = decode(windowsTaskXml({ script: 'C:\\A&B <x>\\service.cmd', user: 'PC\\o"k' }))
    expect(xml).toContain(
      '<Arguments>--headless &quot;C:\\A&amp;B &lt;x&gt;\\service.cmd&quot;</Arguments>'
    )
    expect(xml).toContain('<UserId>PC\\o&quot;k</UserId>')
    const plan = servicePlan({ platform: 'win32', command, dataDir })
    expect(plan.start[0]![0]).toBe(SCHTASKS)
  })

  test('install writes the script and the XML; uninstall removes both', async () => {
    const plan = servicePlan({
      platform: 'win32',
      command,
      dataDir: scratch(),
      windowsUser: 'PC\\a',
    })
    const install = recorder()
    expect((await installService(plan, install.run)).ok).toBe(true)
    const xmlPath = plan.files![0]!.path
    expect(existsSync(plan.path)).toBe(true)
    expect(readFileSync(xmlPath)).toEqual(Buffer.from(plan.files![0]!.contents))
    const uninstall = recorder()
    expect((await uninstallService(plan, uninstall.run)).ok).toBe(true)
    expect(uninstall.argvs).toEqual(plan.stop.map((argv) => [...argv]))
    expect(existsSync(plan.path)).toBe(false)
    expect(existsSync(xmlPath)).toBe(false)
  })

  test('a refused /Create is reported with schtasks’ own words', async () => {
    const plan = servicePlan({
      platform: 'win32',
      command,
      dataDir: scratch(),
      windowsUser: 'PC\\a',
    })
    const result = await installService(plan, (argv) =>
      argv[1] === '/Create'
        ? { status: 1, stderr: 'ERROR: Access is denied.' }
        : { status: 0, stderr: '' }
    )
    expect(result.ok).toBe(false)
    expect(result.lines.at(-1)).toContain('Access is denied')
  })
})

describe('the Windows service log', () => {
  test('the script appends both of serve’s streams to serve.log beside it', () => {
    const dataDir = 'C:\\Users\\a b\\AppData\\Local\\Adea CLI'
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\Users\\a b\\bin\\adea.cmd', 'serve', '--port', '4100'],
      dataDir,
      windowsUser: 'PC\\a',
    })
    const lines = plan.contents.split('\r\n')
    expect(lines).toEqual([
      '@echo off',
      `set "ADEA_DATA_DIR=${dataDir}"`,
      // Append (>>), never truncate, and stderr (where serve logs) with stdout; quoted whole.
      '"C:\\Users\\a b\\bin\\adea.cmd" serve --port 4100 1>>"%ADEA_DATA_DIR%\\cli\\serve.log" 2>&1',
      '',
    ])
    expect(plan.log).toBe(join(dirname(plan.path), 'serve.log'))
    expect(plan.notes).toEqual([`Logs: ${plan.log}`])
  })

  test('install creates the log owner-only and keeps what it already holds', async () => {
    const dataDir = scratch()
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\a\\bin\\adea.cmd', 'serve'],
      dataDir,
      windowsUser: 'PC\\a',
    })
    expect((await installService(plan, recorder().run)).ok).toBe(true)
    const log = plan.log!
    expect(readFileSync(log, 'utf8')).toBe('')
    if (unix) expect(statSync(log).mode & 0o777).toBe(0o600)
    writeFileSync(log, 'adea: earlier run\n', { flag: 'a' })
    expect((await installService(plan, recorder().run)).ok).toBe(true)
    expect(readFileSync(log, 'utf8')).toBe('adea: earlier run\n')
  })

  test('systemd keeps its journal: no log file there', () => {
    const plan = servicePlan({
      platform: 'linux',
      command: ['/a/adea', 'serve'],
      dataDir: '/d',
      home: '/h',
    })
    expect(plan.log).toBeUndefined()
  })
})

describe('ending the serve a Windows task left running', () => {
  const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe'
  const SERVE_PID = 424_242

  /** A serve of `dataDir` as it runs: its lock (touched now) and its status, naming `pid`. */
  function serving(dataDir: string, pid = SERVE_PID, lockPid = pid) {
    mkdirSync(join(dataDir, 'cli'), { recursive: true })
    writeFileSync(join(dataDir, 'cli', 'serve.lock'), `${lockPid}\n`)
    writeServeStatus(dataDir, {
      pid,
      status: 'running',
      workspaceId: null,
      hostPort: 3210,
      startedAt: 't',
      updatedAt: 't',
    })
  }

  /** A machine where the serve and its host go away once taskkill ran, after `polls` probes. */
  function machine(options: { dies?: boolean; polls?: number } = {}) {
    const argvs: Array<readonly string[]> = []
    let killed = false
    let probes = 0
    let clock = 0
    return {
      argvs,
      probes: () => probes,
      run: (argv: readonly string[]) => {
        argvs.push([...argv])
        if (argv[0] === TASKKILL && options.dies !== false) killed = true
        return { status: 0, stderr: '' }
      },
      stop: {
        alive: (pid: number) => pid === SERVE_PID && !killed,
        ready: async (port: number) => {
          probes += 1
          expect(port).toBe(3210)
          // The Pi host may answer a moment longer than the serve that started it.
          return !killed || probes <= (options.polls ?? 1)
        },
        sleep: async (ms: number) => {
          clock += ms
        },
        now: () => Date.now() + clock,
      },
    }
  }

  const windowsPlan = (dataDir: string) =>
    servicePlan({
      platform: 'win32',
      command: ['C:\\a\\bin\\adea.cmd', 'serve'],
      dataDir,
      windowsUser: 'PC\\a',
    })

  test('uninstall ends the serve and its Pi host by tree, and says stopped only once both are gone', async () => {
    const dataDir = scratch()
    const plan = windowsPlan(dataDir)
    await installService(plan, recorder().run)
    serving(dataDir)
    const m = machine({ polls: 2 })
    const result = await uninstallService(plan, m.run, m.stop)
    expect(m.argvs).toEqual([
      [SCHTASKS, '/End', '/TN', 'Adea CLI'],
      [SCHTASKS, '/Delete', '/TN', 'Adea CLI', '/F'],
      [TASKKILL, '/T', '/F', '/PID', String(SERVE_PID)],
    ])
    // It waited until /ready stopped answering, not just until the pid was gone.
    expect(m.probes()).toBe(3)
    expect(result).toEqual({
      ok: true,
      lines: [`Removed ${plan.path}`, 'The service is stopped and uninstalled.'],
    })
    expect(existsSync(plan.path)).toBe(false)
    // taskkill /F leaves serve no chance to say so: uninstall writes its stopped line, stamped.
    expect(readFileSync(plan.log!, 'utf8')).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z adea: stopped \(ended by adea service uninstall\)\n$/
    )
  })

  test('a serve that does not stop is reported, never called stopped', async () => {
    const dataDir = scratch()
    const plan = windowsPlan(dataDir)
    await installService(plan, recorder().run)
    serving(dataDir)
    const m = machine({ dies: false })
    const result = await uninstallService(plan, m.run, { ...m.stop, timeoutMs: 2_000 })
    expect(result.ok).toBe(false)
    expect(result.lines.join('\n')).not.toContain('stopped and uninstalled')
    expect(result.lines.at(-1)).toContain(`pid ${SERVE_PID}) is still running`)
    expect(readFileSync(plan.log!, 'utf8')).not.toContain('stopped')
    // The task and its files are gone all the same.
    expect(existsSync(plan.path)).toBe(false)
  })

  test('a pid that is not this serve is never killed', async () => {
    const cases: Array<(dataDir: string) => void> = [
      // No serve ever ran here.
      () => undefined,
      // The lock and the status name different processes.
      (dataDir) => serving(dataDir, SERVE_PID + 1, SERVE_PID),
      // A lock nobody touched for a while: a crashed serve whose pid may be another process now.
      (dataDir) => {
        serving(dataDir)
        const old = new Date(Date.now() - SERVE_LOCK_STALE_MS - 60_000)
        utimesSync(join(dataDir, 'cli', 'serve.lock'), old, old)
      },
      // A serve that recorded its own stop.
      (dataDir) => {
        serving(dataDir)
        writeServeStatus(dataDir, {
          pid: SERVE_PID,
          status: 'stopped',
          workspaceId: null,
          hostPort: 3210,
          startedAt: 't',
          updatedAt: 't',
        })
      },
    ]
    for (const arrange of cases) {
      const dataDir = scratch()
      const plan = windowsPlan(dataDir)
      arrange(dataDir)
      const m = machine()
      expect((await uninstallService(plan, m.run, m.stop)).ok).toBe(true)
      expect(m.argvs.some((argv) => argv[0] === TASKKILL)).toBe(false)
    }
  })

  test('a reinstall ends the old serve before /Run, and stops if it cannot', async () => {
    const dataDir = scratch()
    const plan = windowsPlan(dataDir)
    await installService(plan, recorder().run)
    serving(dataDir)
    const m = machine()
    expect((await installService(plan, m.run, m.stop)).ok).toBe(true)
    expect(m.argvs.map((argv) => argv[1])).toEqual(['/End', '/T', '/Create', '/Run'])
    expect(readFileSync(plan.log!, 'utf8')).toContain(
      'adea: stopped (ended by adea service install)'
    )
    serving(dataDir)
    const stuck = machine({ dies: false })
    const result = await installService(plan, stuck.run, { ...stuck.stop, timeoutMs: 1_000 })
    expect(result.ok).toBe(false)
    expect(result.lines.at(-1)).toContain('still running')
    expect(stuck.argvs.some((argv) => argv[1] === '/Run')).toBe(false)
  })

  test('systemd and launchd stop the whole unit themselves: no taskkill there', async () => {
    const home = scratch()
    const dataDir = join(home, 'd')
    serving(dataDir)
    const plan = servicePlan({ platform: 'linux', command: ['/a/adea', 'serve'], dataDir, home })
    expect(plan.serveProcess).toBeUndefined()
    const m = machine()
    expect((await uninstallService(plan, m.run, m.stop)).ok).toBe(true)
    expect(m.argvs.some((argv) => argv[0] === TASKKILL)).toBe(false)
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

describe('adea service start, stop, restart and logs', () => {
  const command = ['/home/a/.local/bin/adea', 'serve']

  test('they act on an installed unit only', async () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'linux',
      command,
      dataDir: join(home, 'd'),
      home,
    })
    const calls = recorder()
    const missing = await controlService(plan, 'start', calls.run)
    expect(missing.ok).toBe(false)
    expect(missing.lines[0]).toContain('adea service install')
    expect(calls.runs).toEqual([])
  })

  test('systemd: start, stop and restart are the unit’s own', async () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'linux',
      command,
      dataDir: join(home, 'd'),
      home,
    })
    await installService(plan, recorder().run)
    for (const action of ['start', 'stop', 'restart'] as const) {
      const calls = recorder()
      const result = await controlService(plan, action, calls.run)
      expect(result.ok).toBe(true)
      expect(calls.runs).toEqual([`systemctl --user ${action} adea.service`])
    }
  })

  test('launchd: starting a loaded agent is a kickstart; a refused bootstrap is tolerated', async () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'darwin',
      command,
      dataDir: join(home, 'd'),
      home,
      uid: 501,
    })
    await installService(plan, recorder().run)
    const runs: string[] = []
    const result = await controlService(plan, 'start', (argv) => {
      runs.push(argv.join(' '))
      return argv[1] === 'bootstrap'
        ? { status: 5, stderr: 'already loaded' }
        : { status: 0, stderr: '' }
    })
    expect(result.ok).toBe(true)
    expect(runs).toEqual([
      `launchctl bootstrap gui/501 ${plan.path}`,
      'launchctl kickstart gui/501/dev.adea.cli',
    ])
  })

  test('a failing step is reported with the manager’s own words', async () => {
    const home = scratch()
    const plan = servicePlan({
      platform: 'linux',
      command,
      dataDir: join(home, 'd'),
      home,
    })
    await installService(plan, recorder().run)
    const result = await controlService(plan, 'restart', () => ({
      status: 1,
      stderr: 'no bus',
    }))
    expect(result).toEqual({
      ok: false,
      lines: ['systemctl --user restart adea.service failed: no bus'],
    })
  })

  test('logs read the journal on Linux and the log file elsewhere, last lines only', () => {
    const home = scratch()
    const linux = servicePlan({
      platform: 'linux',
      command,
      dataDir: join(home, 'd'),
      home,
    })
    const asked: string[] = []
    const fromJournal = serviceLogs(linux, 2, (argv) => {
      asked.push(argv.join(' '))
      return { status: 0, stdout: 'a\nb\nc\n' }
    })
    expect(asked).toEqual(['journalctl --user -u adea.service --no-pager -o cat -n 2'])
    expect(fromJournal).toEqual({ ok: true, lines: ['b', 'c'] })
    const mac = servicePlan({
      platform: 'darwin',
      command,
      dataDir: join(home, 'd'),
      home,
      uid: 501,
    })
    expect(serviceLogs(mac, 5)).toEqual({ ok: true, lines: [] })
    mkdirSync(join(home, 'd', 'cli'), { recursive: true })
    writeFileSync(join(home, 'd', 'cli', 'serve.log'), 'one\ntwo\nthree\n')
    expect(serviceLogs(mac, 2)).toEqual({ ok: true, lines: ['two', 'three'] })
  })
})
