// The words a conversation gives an agent's calls: their kinds, titles, and what a group's summary
// and a turn's change summary are drawn from.
import { describe, expect, test } from 'bun:test'
import { summarizeWork } from '@adea-ai/ui/components/composites/work-summary'

import {
  classifyToolCall,
  commandIntent,
  parseCallInput,
  patchStats,
  summarizeChanges,
  summaryEntries,
  titleWords,
  workTitle,
  type WorkStep,
} from '../src/chat/model/work-log'

const json = (value: unknown) => JSON.stringify(value, null, 2)
const classify = (name: string | undefined, input?: unknown, family?: 'tool' | 'subagent') =>
  classifyToolCall({
    ...(name !== undefined ? { name } : {}),
    ...(input !== undefined ? { input: typeof input === 'string' ? input : json(input) } : {}),
    ...(family ? { family } : {}),
  })
const done = (name: string | undefined, input?: unknown): WorkStep => ({
  facts: classify(name, input),
  status: 'completed',
})

describe('classifyToolCall', () => {
  test('reads the kind from the name and the shape of the input', () => {
    expect(classify('Bash', { command: 'bun test', description: 'Run tests' }).kind).toBe('command')
    expect(classify('exec_command', { cmd: ['bash', '-lc', 'git status'] }).command).toBe(
      'git status'
    )
    expect(classify('`bun run lint`').command).toBe('bun run lint')
    expect(classify('bash', 'bun test packages/db').command).toBe('bun test packages/db')
    expect(classify('Read', { file_path: '/repo/src/a.ts' })).toMatchObject({
      kind: 'read',
      paths: ['/repo/src/a.ts'],
    })
    expect(classify('Grep', { pattern: 'TODO', path: 'src' })).toMatchObject({
      kind: 'search',
      query: 'TODO',
      target: 'src',
    })
    expect(classify('Glob', { pattern: '**/*.ts' })).toMatchObject({
      kind: 'list',
      glob: '**/*.ts',
    })
    expect(classify('WebSearch', { query: 'solid 2 release' })).toMatchObject({
      kind: 'web-search',
      query: 'solid 2 release',
    })
    expect(classify('WebFetch', { url: 'https://example.com/docs', prompt: 'x' })).toMatchObject({
      kind: 'web-fetch',
      url: 'https://example.com/docs',
    })
    expect(classify('mcp__linear__create_issue', { title: 'Bug' })).toMatchObject({
      kind: 'mcp',
      server: 'linear',
      tool: 'create_issue',
    })
    expect(classify('workspace.search', { q: 'notes' })).toMatchObject({ kind: 'search' })
    expect(classify('workspace.open_note', { id: 3 })).toMatchObject({
      kind: 'mcp',
      server: 'workspace',
    })
    expect(classify('view_image', { path: 'shot.png' }).kind).toBe('image')
    expect(classify('AskUserQuestion', { questions: [] }).kind).toBe('question')
    expect(classify('frobnicate', { level: 3 }).kind).toBe('tool')
    expect(classify(undefined).kind).toBe('tool')
  })

  test('an edit carries its line counts and a diff', () => {
    const facts = classify('Edit', {
      file_path: 'src/a.ts',
      old_string: 'one\ntwo\nthree',
      new_string: 'one\n2\nthree\nfour',
    })
    expect(facts.kind).toBe('edit')
    expect(facts.change).toMatchObject({ action: 'edited', additions: 2, deletions: 1 })
    expect(facts.change?.patch).toContain('-two')
    expect(facts.change?.patch).toContain('+four')
    expect(classify('Write', { file_path: 'b.ts', content: 'a\nb\n' }).change).toMatchObject({
      action: 'wrote',
      additions: 2,
    })
    const patched = classify('apply_patch', {
      input: '*** Begin Patch\n*** Add File: new.ts\n+export {}\n*** End Patch',
    })
    expect(patched).toMatchObject({ kind: 'edit', paths: ['new.ts'] })
    expect(patched.change).toMatchObject({ action: 'created', additions: 1, deletions: 0 })
    expect(
      classify('shell', {
        command: ['apply_patch', '*** Begin Patch\n*** Update File: x.ts\n-a\n+b\n*** End Patch'],
      })
    ).toMatchObject({ kind: 'edit', change: { additions: 1, deletions: 1 } })
  })

  test("an indented edit keeps its first line's indent, so only what changed counts", () => {
    const change = classify('Edit', {
      file_path: 'a.ts',
      old_string: '    if (a) {\n      b()\n',
      new_string: '    if (a) {\n      c()\n',
    }).change
    expect(change).toMatchObject({ additions: 1, deletions: 1 })
    expect(change?.patch).toContain('\n     if (a) {\n')
    expect(
      classify('MultiEdit', {
        file_path: 'a.ts',
        edits: [{ old_string: '  a\n  b', new_string: '  a\n  c' }],
      }).change
    ).toMatchObject({ additions: 1, deletions: 1 })
  })

  test("an edit's replacement is read from oldText and newText too", () => {
    const one = { oldText: 'one\ntwo', newText: 'one\n2' }
    for (const input of [
      { path: 'a.ts', ...one },
      { path: 'a.ts', edits: [one] },
    ]) {
      const change = classify('edit', input).change
      expect(change).toMatchObject({ action: 'edited', additions: 1, deletions: 1 })
      expect(change?.patch).toContain('\n one\n')
      expect(change?.patch).toContain('\n+2')
    }
  })

  test('a plan update counts its steps; a subagent names itself', () => {
    const plan = classify('TodoWrite', {
      todos: [
        { content: 'Read', status: 'completed' },
        { content: 'Write', status: 'in_progress' },
        { content: 'Test', status: 'pending' },
      ],
    })
    expect(plan.plan).toMatchObject({ done: 1, total: 3, current: 'Write' })
    expect(
      classify('Task', { subagent_type: 'reviewer', description: 'Review the diff', prompt: '…' })
    ).toMatchObject({ kind: 'subagent', agent: 'reviewer', task: 'Review the diff' })
    expect(classify('reviewer', undefined, 'subagent')).toMatchObject({
      kind: 'subagent',
      agent: 'reviewer',
    })
  })

  test('a cut input still yields the fields the title needs', () => {
    expect(parseCallInput('{\n  "command": "bun test",\n  "description": "Run the te')).toEqual({
      command: 'bun test',
    })
    expect(classify('Bash', '{\n  "command": "bun test",\n  "descr').command).toBe('bun test')
  })
})

const said = (command: string) => workTitle(classify('Bash', { command }), 'completed').text

test('a tool may have any name, even one every object carries', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty'])
    expect(workTitle(classify(name, { a: 1 }), 'completed').text).toBe(`Used ${name}`)
})

describe('commandIntent', () => {
  test('a command that only reads explores', () => {
    expect(commandIntent('cat src/a.ts src/b.ts')).toMatchObject({
      intent: 'read',
      paths: ['src/a.ts', 'src/b.ts'],
    })
    expect(commandIntent('cd app && rg "useThing" src | head -20')).toMatchObject({
      intent: 'search',
      query: 'useThing',
      target: 'src',
    })
    expect(commandIntent('ls -la')).toMatchObject({ intent: 'list' })
    expect(commandIntent('bun test')).toBeUndefined()
    expect(commandIntent('cat a > b')).toBeUndefined()
  })
})

describe('workTitle', () => {
  test('says what a call did in its tense', () => {
    const bash = classify('Bash', { command: 'bun test' })
    expect(workTitle(bash, 'completed').text).toBe('Ran `bun test`')
    expect(workTitle(bash, 'running')).toMatchObject({
      verb: 'Running',
      subject: 'bun test',
      code: true,
    })
    expect(
      workTitle(classify('Read', { paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] }), 'completed').text
    ).toBe('Read src/a.ts +2 more')
    expect(
      workTitle(
        classify('Edit', { file_path: 'pkg/src/a.ts', old_string: 'x', new_string: 'y\nz' }),
        'completed'
      ).text
    ).toBe('Edited a.ts +2 -1')
    expect(workTitle(classify('Grep', { pattern: 'TODO', path: 'src' }), 'running').text).toBe(
      'Searching for `TODO` in src'
    )
    expect(workTitle(classify('WebSearch', { query: 'bun' }), 'completed').text).toBe(
      'Searched the web for bun'
    )
    expect(workTitle(classify('WebFetch', { url: 'https://a.dev/x' }), 'completed').text).toBe(
      'Fetched a.dev/x'
    )
    expect(workTitle(classify('mcp__linear__create_issue', {}), 'completed').text).toBe(
      'Used Linear: create_issue'
    )
    expect(workTitle(classify('reviewer', undefined, 'subagent'), 'running').text).toBe(
      'Running subagent reviewer'
    )
    expect(workTitle(classify('cat', 'src/a.ts'), 'completed').text).toBe('Read src/a.ts')
    expect(workTitle(classify('Bash', { command: 'cat src/a.ts' }), 'completed').text).toBe(
      'Read src/a.ts'
    )
  })
})

describe('summaryEntries', () => {
  test('the shared summary words a run the way the model classified it', () => {
    const steps = [
      done('Read', { file_path: 'a.ts' }),
      done('Read', { file_path: 'b.ts' }),
      done('Read', { file_path: 'a.ts' }),
      done('Grep', { pattern: 'x' }),
      done('Bash', { command: 'bun test' }),
      done('Bash', { command: 'cat c.ts' }),
      done('Bash', { command: 'bun run lint' }),
      done('Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }),
      { facts: classify('think'), status: 'completed' } satisfies WorkStep,
    ]
    const entries = summaryEntries(steps)
    // A thought is not a call; a command that only reads is a read of its file.
    expect(entries.map((entry) => entry.kind)).toEqual([
      'read',
      'read',
      'read',
      'search',
      'command',
      'read',
      'command',
      'edit',
    ])
    expect(entries[5]).toMatchObject({ kind: 'read', path: 'c.ts', status: 'success' })
    expect(entries[7]).toMatchObject({ path: 'a.ts', additions: 1, deletions: 1 })
    expect(summarizeWork(entries).phrase).toBe(
      'Explored 3 files, 1 search, ran 2 commands, edited 1 file'
    )
  })

  test('statuses map to the trace, a live step carries its own title, a stopped one claims none', () => {
    const [running, failed, stopped] = summaryEntries([
      { facts: classify('Bash', { command: 'bun test' }), status: 'running' },
      { facts: classify('Bash', { command: 'x' }), status: 'failed' },
      { facts: classify('Bash', { command: 'y' }), status: 'stopped' },
    ])
    expect(running).toMatchObject({ status: 'running', title: 'Running bun test' })
    expect(failed?.status).toBe('error')
    expect(stopped?.status).toBeUndefined()
    expect(titleWords(workTitle(classify('Bash', { command: 'ls' }), 'completed'))).toBe(
      'Listed files'
    )
  })
})

describe('commandIntent', () => {
  test("a search's pattern is not the value of the flag before it", () => {
    expect(said('grep -n -A 5 foo src/a.ts')).toBe('Searched for `foo` in src/a.ts')
    expect(said("rg -g '*.ts' foo src")).toBe('Searched for `foo` in src')
    expect(said('rg --type ts foo')).toBe('Searched for `foo`')
    expect(said('grep -rn -e foo src')).toBe('Searched for `foo` in src')
    expect(said('rg --files src')).toBe('Listed src')
    expect(said('grep -rnE foo src')).toBe('Searched for `foo` in src')
  })

  test('a find that deletes or runs a program is not a listing', () => {
    expect(said('find . -name "*.log" -delete')).toBe('Ran `find . -name "*.log" -delete`')
    expect(said('find tmp -exec rm {} +')).toBe('Ran `find tmp -exec rm {} +`')
    expect(said('fd -e log -x rm')).toBe('Ran `fd -e log -x rm`')
    expect(said('find . -name "*.log"')).toBe('Listed .')
  })
})

describe('summarizeChanges', () => {
  test('one row per file with its line counts summed', () => {
    const summary = summarizeChanges([
      done('Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }),
      done('Edit', { file_path: 'a.ts', old_string: 'c', new_string: 'd\ne' }),
      done('Write', { file_path: 'b.ts', content: 'x\ny\n' }),
      done('Bash', { command: 'bun test' }),
    ])
    expect(summary?.map((file) => [file.path, file.additions, file.deletions])).toEqual([
      ['a.ts', 3, 2],
      ['b.ts', 2, 0],
    ])
    expect(summarizeChanges([done('Bash', { command: 'ls' })])).toBeUndefined()
  })

  test('a changed line that starts with -- or ++ counts', () => {
    expect(patchStats('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old\n+++i\n same')).toEqual({
      additions: 1,
      deletions: 1,
    })
    expect(
      patchStats('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n+++ b/y\n@@ -1 +0,0 @@\n--- gone')
    ).toEqual({ additions: 1, deletions: 2 })
  })

  test('patch stats leave the headers out', () => {
    expect(patchStats('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n+c')).toEqual({
      additions: 2,
      deletions: 1,
    })
  })
})
