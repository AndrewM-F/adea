// adea#450: the conversation an Antigravity terminal holds, read from agy's own status report. The
// status command runs in a real `sh`, fed the report agy documents; agy itself is not started.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  antigravityReportedConversation,
  followAntigravityConversation,
  prepareAntigravityReport,
} from '../shell/src/dev-runtime/harness/antigravity-conversation'

const ID = '0f3b7c52-9d1e-4a6b-8c21-5e7f90ab12cd'
const OTHER = '7a1c2d3e-4f50-4617-8899-aabbccddeeff'
const FULLSCREEN = ['--settings', '{"altScreenMode":"always"}']

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function machine(settings?: string) {
  const home = mkdtempSync(join(tmpdir(), "adea agy's "))
  dirs.push(home)
  if (settings !== undefined) {
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), settings)
  }
  const prepare = (args: readonly string[] = FULLSCREEN, platform: NodeJS.Platform = 'linux') =>
    prepareAntigravityReport({
      dataDir: join(home, 'data'),
      runtimeSessionId: 'session-1',
      args,
      env: { HOME: home },
      platform,
    })
  return { home, prepare }
}

const settingsOf = (prepared: { args: string[] }) =>
  JSON.parse(readFileSync(prepared.args[1]!, 'utf8')) as {
    altScreenMode?: string
    statusLine: Record<string, unknown> & { command: string }
  }

/** The report agy pipes to its status command, as its documentation lists it. */
const report = (cwd: string, id: string) =>
  JSON.stringify(
    {
      cwd,
      conversation_id: id,
      session_id: 'process-1',
      workspace: { current_dir: cwd, project_dir: cwd },
      email: 'person@example.com',
      plan_tier: 'pro',
      note: 'a "conversation_id": "11111111-1111-4111-8111-111111111111" in text',
    },
    null,
    2
  )

const runStatus = (command: string, stdin: string) =>
  spawnSync('sh', ['-c', command], { input: stdin, encoding: 'utf8' })

describe('the launch settings', () => {
  test('one private file keeps the fullscreen switch and adds the report', () => {
    const { prepare } = machine()
    const prepared = prepare([...FULLSCREEN, '--dangerously-skip-permissions'])!
    expect(prepared.args).toEqual([
      '--settings',
      expect.stringMatching(/\.agy-settings\.json$/),
      '--dangerously-skip-permissions',
    ])
    expect(statSync(prepared.args[1]!).mode & 0o777).toBe(0o600)
    const settings = settingsOf(prepared)
    expect(settings.altScreenMode).toBe('always')
    expect(settings.statusLine).toMatchObject({
      type: 'command',
      enabled: true,
      stack_with_default: true,
    })
    // Every launch reports to its own file.
    expect(prepare()!.report).not.toBe(prepared.report)
    // Without the fullscreen default there is still a report.
    expect(settingsOf(prepare([])!).altScreenMode).toBeUndefined()
  })

  test("the person's own status line keeps its settings, its input and its output", () => {
    const own = {
      type: 'command',
      command: `sed -n 's/.*"plan_tier": "\\(.*\\)",/tier \\1/p'`,
      padding: 2,
    }
    const { home, prepare } = machine(JSON.stringify({ statusLine: own }))
    const prepared = prepare()!
    const { statusLine } = settingsOf(prepared)
    expect(statusLine).toMatchObject({ type: 'command', padding: 2 })
    expect(statusLine['stack_with_default']).toBeUndefined()
    expect(runStatus(statusLine.command, report(home, ID)).stdout).toBe('tier pro\n')
    expect(antigravityReportedConversation(readFileSync(prepared.report, 'utf8'), [home])).toBe(ID)
  })

  test('nothing is overridden that cannot be kept', () => {
    // Settings agy may read and Adea cannot (a comment, another shape).
    expect(machine('{ // mine\n}').prepare()).toBeUndefined()
    expect(machine('[]').prepare()).toBeUndefined()
    expect(machine('{"statusLine":"mine"}').prepare()).toBeUndefined()
    // Settings the person passes in their extra flags.
    const { home, prepare } = machine()
    expect(prepare([...FULLSCREEN, '--settings', '/home/me/agy.json'])).toBeUndefined()
    expect(prepare(['--settings=/home/me/agy.json'])).toBeUndefined()
    expect(prepare(['--settings', '/home/me/agy.json'])).toBeUndefined()
    expect(prepare(['--settings', '{"statusLine":{}}'])).toBeUndefined()
    // agy runs the command through `sh`.
    expect(prepare(FULLSCREEN, 'win32')).toBeUndefined()
    expect(existsSync(join(home, 'data'))).toBe(false)
  })

  test('a status line without a type, which agy takes as a command, is kept', () => {
    const { home, prepare } = machine('{"statusLine":{"command":"echo mine"}}')
    const { statusLine } = settingsOf(prepare()!)
    expect(runStatus(statusLine.command, report(home, ID)).stdout).toBe('mine\n')
  })

  test('a status line the person turned off stays off', () => {
    const { home, prepare } = machine(
      '{"statusLine":{"type":"command","command":"echo mine","enabled":false}}'
    )
    const { statusLine } = settingsOf(prepare()!)
    expect(runStatus(statusLine.command, report(home, ID)).stdout).toBe('')
  })
})

describe('the report', () => {
  test('keeps only the conversation and the folder, and prints nothing', () => {
    const { home, prepare } = machine()
    const prepared = prepare()!
    const ran = runStatus(settingsOf(prepared).statusLine.command, report(home, ID))
    expect(ran).toMatchObject({ status: 0, stdout: '', stderr: '' })
    const text = readFileSync(prepared.report, 'utf8')
    expect(text).toBe(`"cwd": "${home}"\n"conversation_id": "${ID}"\n`)
    expect(statSync(prepared.report).mode & 0o777).toBe(0o600)
    expect(antigravityReportedConversation(text, [home])).toBe(ID)
  })

  test('names a conversation only for this folder, once, and as a UUID', () => {
    const lines = (cwd: string, id: string) =>
      `"cwd":${JSON.stringify(cwd)}\n"conversation_id":${JSON.stringify(id)}\n`
    expect(antigravityReportedConversation(lines('/repo "a"\\b', ID), ['/repo "a"\\b'])).toBe(ID)
    expect(antigravityReportedConversation(lines('/other', ID), ['/repo'])).toBeUndefined()
    expect(antigravityReportedConversation(lines('/repo', ''), ['/repo'])).toBeUndefined()
    for (const bad of ['latest', '--yolo', `${ID} --yolo`, `${ID}\n`, '$(id)'])
      expect(antigravityReportedConversation(lines('/repo', bad), ['/repo'])).toBeUndefined()
    expect(
      antigravityReportedConversation(lines('/repo', ID) + lines('/repo', OTHER), ['/repo'])
    ).toBeUndefined()
    expect(antigravityReportedConversation('"cwd":"/repo"\n', ['/repo'])).toBeUndefined()
    expect(antigravityReportedConversation('half a "line', ['/repo'])).toBeUndefined()
  })

  test('is followed as the pane moves, read once more at the end, then removed', async () => {
    const { home } = machine()
    const file = join(home, 'report')
    const seen: string[] = []
    const write = (id: string) =>
      writeFileSync(file, `"cwd":${JSON.stringify(home)}\n"conversation_id":"${id}"\n`)
    const follower = followAntigravityConversation({
      report: file,
      cwds: [home],
      onConversation: (id) => seen.push(id),
      pollMs: 5,
    })
    const until = async (count: number) => {
      for (let tries = 0; tries < 400 && seen.length < count; tries++) await Bun.sleep(5)
    }
    write(ID)
    await until(1)
    // /clear: no conversation yet. The last one named stays.
    write('')
    await Bun.sleep(20)
    expect(seen).toEqual([ID])
    write(OTHER)
    await follower.stop()
    expect(seen).toEqual([ID, OTHER])
    expect(existsSync(file)).toBe(false)
  })
})
