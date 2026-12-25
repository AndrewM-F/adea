// What a skills install that was killed or could not finish leaves behind must not block the next
// one, nor undo what a person did since.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { skillDigest } from '../shell/src/dev-runtime/skills/digest'
import { readSkillTree } from '../shell/src/dev-runtime/skills/inventory'
import { createSkillLifecycle } from '../shell/src/dev-runtime/skills/lifecycle'
import { withLockMutex, writeFileAtomic } from '../shell/src/dev-runtime/skills/lock-writer'

let base: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'adea-skills-recovery-'))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

test('a lock left by a process killed while holding it does not block installs for good', async () => {
  const lock = join(base, 'skills-lock.json')
  writeFileSync(`${lock}.lock`, '')
  const before = new Date(Date.now() - 60_000)
  utimesSync(`${lock}.lock`, before, before)
  expect(await withLockMutex(lock, async () => existsSync(`${lock}.lock`))).toBe(true)
  expect(readdirSync(base)).toEqual([])
})

test('a lock another skills command holds now is waited for', async () => {
  const lock = join(base, 'skills-lock.json')
  const order: string[] = []
  const held = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const first = withLockMutex(lock, async () => {
    entered.resolve()
    order.push('first')
    await held.promise
    order.push('first done')
  })
  await entered.promise
  const second = withLockMutex(lock, async () => void order.push('second'))
  held.resolve()
  await Promise.all([first, second])
  expect(order).toEqual(['first', 'first done', 'second'])
  expect(readdirSync(base)).toEqual([])
})

test.skipIf(process.platform === 'win32')(
  'a lock file the disk has no room for leaves the old one and no partial copy',
  async () => {
    const lock = join(base, 'skills-lock.json')
    await writeFileAtomic(lock, 'old')
    // No file can grow past 16 KB there: the write stops part-way, as on a full disk.
    const script = `
      import { writeFileAtomic } from '../shell/src/dev-runtime/skills/lock-writer'
      await writeFileAtomic(${JSON.stringify(lock)}, 'x'.repeat(40000))
        .then(() => console.log('saved'), (error) => console.log(error.code))
    `
    const child = Bun.spawnSync(
      ['bash', '-c', `trap '' XFSZ; ulimit -f 16; exec "$0" -e "$1"`, process.execPath, script],
      { cwd: import.meta.dir }
    )
    expect(child.stdout.toString()).toBe('EFBIG\n')
    expect(readFileSync(lock, 'utf8')).toBe('old')
    expect(readdirSync(base)).toEqual(['skills-lock.json'])
  }
)

test('a skill installed again is not removed by an older install that could not be undone fully', async () => {
  const skill = join(base, 'home', '.claude', 'skills', 'hello')
  const install = () => {
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: hello\n---\n')
  }
  install()
  const files = await readSkillTree(skill)
  if (files === 'budget') throw new Error('unexpected')
  // The interrupted install placed the skill and wrote a lock that somebody changed since.
  const lock = join(base, 'home', '.skill-lock.json')
  writeFileSync(lock, 'changed since')
  writeFileSync(`${lock}.tmp`, 'half')
  const journal = join(base, 'dev-runtime', 'skills', 'journal')
  mkdirSync(journal, { recursive: true })
  writeFileSync(
    join(journal, 'plan.jsonl'),
    [
      { format: 'adea-skills-apply', version: 1 },
      { t: 'place', path: skill, tmp: join(base, 'tmp'), digest: skillDigest(files) },
      { t: 'lock', path: lock, tmp: `${lock}.tmp`, previous: null, next: 'written then' },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join('')
  )
  const start = () =>
    createSkillLifecycle({
      dataDir: base,
      home: join(base, 'home'),
      env: {},
      previews: {} as never,
      inventory: (() => undefined) as never,
    }).recover()

  expect(await start()).toEqual({ rolledBack: 0, finished: 0, failed: [lock] })
  expect(existsSync(skill)).toBe(false)
  expect(existsSync(`${lock}.tmp`)).toBe(false)
  install()
  expect(await start()).toEqual({ rolledBack: 0, finished: 0, failed: [lock] })
  expect(existsSync(join(skill, 'SKILL.md'))).toBe(true)
  // Once the lock is as that install left it, the rest is undone and the journal goes.
  writeFileSync(lock, 'written then')
  expect(await start()).toEqual({ rolledBack: 1, finished: 0, failed: [] })
  expect(existsSync(join(skill, 'SKILL.md'))).toBe(true)
  expect(readdirSync(journal)).toEqual([])
})
