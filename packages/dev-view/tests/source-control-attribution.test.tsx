// Evidence-based line attribution in the Source Control diff (#405): a line is the agent's only
// when an authoritative ACP edit of that file recorded its exact text, yours only when an Adea
// editor save recorded it, and unknown otherwise; later evidence wins; other files, hints and
// terminal guesses never count. The DOM is registered before the components load because
// Solid's browser build decides what it is when imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const model = await import('../src/source-control/attribution-model')
const { loadAgentEvidence } = await import('../src/source-control/attribution-evidence')
const { until } = await import('./until')

const digest = (line: string) =>
  createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16)
const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

let seq = 0
function filesChanged(
  files: readonly { path: string; lines: readonly string[] }[],
  patch: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  seq += 1
  return {
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 's1',
    harnessRunId: 'run-1',
    generation: 2,
    seq: String(seq),
    occurredAt: '2026-12-15T10:00:00.000Z',
    receivedAt: '2026-12-15T10:00:00.000Z',
    source: 'acp',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind: 'files.changed',
    payload: {
      schemaVersion: 1,
      changeSetId: `acp-diff-${seq}`,
      files: files.map((file) => ({
        path: file.path,
        change: 'modified',
        addedLineDigests: file.lines.map(digest).join(''),
      })),
    },
    ...patch,
  }
}

describe('the evidence rules', () => {
  test('agent evidence is authoritative ACP file evidence only', () => {
    const own = filesChanged([{ path: 'src/app.ts', lines: ['  run(2)'] }])
    const hint = filesChanged([{ path: 'src/app.ts', lines: ['  run(2)'] }], {
      confidence: 'untrusted_hint',
    })
    const terminal = filesChanged([{ path: 'src/app.ts', lines: ['  run(2)'] }], {
      source: 'terminal_fallback',
    })
    const evidence = model.evidenceFromEvents([own, hint, terminal])
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({
      runtimeSessionId: 's1',
      harnessRunId: 'run-1',
      path: 'src/app.ts',
    })
  })

  test('a line is attributed only to evidence for its own file, and later evidence wins', () => {
    const agent = model.evidenceFromEvents([
      filesChanged([{ path: 'src/app.ts', lines: ['  run(2)', '  shared()'] }]),
      filesChanged([{ path: 'src/other.ts', lines: ['  other()'] }], { runtimeSessionId: 's2' }),
    ])
    const human = [
      {
        path: 'src/app.ts',
        at: '2026-12-15T11:00:00.000Z',
        digests: new Set([digest('  shared()')]),
      },
    ]
    const line = (text: string, paths = ['src/app.ts']) =>
      model.attributeLine({ text, digest: digest(text), paths, agent, human })
    expect(line('  run(2)')).toEqual({ kind: 'agent', sessions: ['s1'], runs: ['run-1'] })
    // The person saved the same text later: theirs.
    expect(line('  shared()')).toEqual({ kind: 'human' })
    // Another file's evidence never applies, but a rename's old path does.
    expect(line('  other()')).toEqual({ kind: 'unknown', why: 'no_evidence' })
    expect(line('  other()', ['src/renamed.ts', 'src/other.ts'])).toMatchObject({
      kind: 'agent',
      sessions: ['s2'],
    })
    // An edited line, or one too common to tell apart, stays unknown.
    expect(line('  run(3)')).toEqual({ kind: 'unknown', why: 'no_evidence' })
    expect(line('  }')).toEqual({ kind: 'unknown', why: 'too_common' })
    expect(model.attributionLabel(line('  run(2)'), () => 'Fix login')).toBe(
      'Written by the agent in Fix login'
    )
  })

  test('path-scoped evidence preserves rename, tie, and unrelated-file attribution', () => {
    const text = '  run(2)'
    const agent = model.evidenceFromEvents([
      filesChanged([{ path: 'old.ts', lines: [text] }], { runtimeSessionId: 's2' }),
      filesChanged([{ path: 'unrelated.ts', lines: [text] }], { runtimeSessionId: 's3' }),
      filesChanged([{ path: 'new.ts', lines: [text] }], { runtimeSessionId: 's1' }),
    ])
    const human = [
      { path: 'unrelated.ts', at: '2026-12-16T11:00:00.000Z', digests: new Set([digest(text)]) },
      { path: 'new.ts', at: '2026-12-15T10:00:00.000Z', digests: new Set([digest(text)]) },
      { path: 'old.ts', at: 'invalid', digests: new Set([digest(text)]) },
    ]
    for (const paths of [['new.ts', 'old.ts'], ['old.ts'], ['new.ts'], ['missing.ts']]) {
      const input = { text, digest: digest(text), paths }
      const scoped = model.attributionEvidenceForPaths(paths, agent, human)
      expect(model.attributeLine({ ...input, ...scoped })).toEqual(
        model.attributeLine({ ...input, agent, human })
      )
    }
    const scoped = model.attributionEvidenceForPaths(['new.ts', 'old.ts'], agent, human)
    expect(scoped.agent.map((record) => record.runtimeSessionId)).toEqual(['s2', 's1'])
    expect(scoped.human.map((record) => record.path)).toEqual(['new.ts', 'old.ts'])
  })

  test('WebCrypto digests match the host digests', async () => {
    expect(await model.lineDigest('  run(2)  ')).toBe(digest('  run(2)'))
  })

  test('editor saves record only the lines they added, bounded and expiring', async () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
      key: (index: number) => [...map.keys()][index] ?? null,
      get length() {
        return map.size
      },
    }
    const key = model.humanLedgerKey(scope, 'wt-a')
    const now = new Date('2026-12-15T12:00:00.000Z')
    expect(
      await model.recordEditorSave({
        storage,
        key,
        path: 'a.ts',
        before: 'keep()\n',
        after: 'keep()\n',
        now,
      })
    ).toBe(false)
    expect(
      await model.recordEditorSave({
        storage,
        key,
        path: 'a.ts',
        before: 'keep()\n',
        after: 'keep()\nmine()\n',
        now,
      })
    ).toBe(true)
    const evidence = model.loadHumanEvidence(storage, key, now)
    expect(evidence).toHaveLength(1)
    expect([...evidence[0]!.digests]).toEqual([digest('mine()')])
    expect(
      model.loadHumanEvidence(storage, key, new Date(now.getTime() + model.HUMAN_LEDGER_TTL_MS + 1))
    ).toEqual([])
    map.set(key, '{broken')
    expect(model.loadHumanEvidence(storage, key, now)).toEqual([])
  })

  test('a full ledger lets its oldest saves go and keeps recording new ones', async () => {
    const entries = new Map<string, string>()
    const storage = {
      getItem: (name: string) => entries.get(name) ?? null,
      setItem: (name: string, value: string) => void entries.set(name, value),
    }
    const start = Date.UTC(2026, 0, 1)
    const save = (index: number) =>
      model.recordEditorSave({
        storage,
        key: 'ledger',
        path: `src/file-${index % 100}.ts`,
        before: '',
        after: Array.from({ length: 500 }, (_, line) => `const v${index}_${line} = 1`).join('\n'),
        now: new Date(start + index * 60_000),
      })
    for (let index = 0; index < 90; index += 1) expect(await save(index)).toBe(true)
    expect(entries.get('ledger')!.length).toBeLessThanOrEqual(512 * 1024)
    const kept = model.loadHumanEvidence(storage, 'ledger', new Date(start + 90 * 60_000))
    const paths = kept.map((record) => record.path)
    expect(paths).toContain('src/file-89.ts')
    expect(paths).not.toContain('src/file-0.ts')
  })

  test("a worktree's first save drops the ledgers of worktrees whose saves have all expired", async () => {
    localStorage.clear()
    const start = new Date('2026-12-15T12:00:00.000Z')
    const later = new Date(start.getTime() + model.HUMAN_LEDGER_TTL_MS + 1)
    const save = (worktree: string, now: Date) =>
      model.recordEditorSave({
        storage: localStorage,
        key: model.humanLedgerKey(scope, worktree),
        path: 'a.ts',
        before: '',
        after: 'mine()\n',
        now,
      })
    for (let index = 0; index < 20; index += 1) await save(`old-${index}`, start)
    await save('recent', new Date(start.getTime() + 1000))
    localStorage.setItem('other', 'kept')
    await save('new', later)
    expect(Object.keys(localStorage).toSorted()).toEqual(
      [
        model.humanLedgerKey(scope, 'new'),
        model.humanLedgerKey(scope, 'recent'),
        'other',
      ].toSorted()
    )
    localStorage.clear()
  })
})

const rootIdentity = { mtimeNs: '1', size: '1' }
const path = (relativePath: string) => ({ worktreeId: 'wt-a', rootIdentity, relativePath })
const HUNKS = [
  {
    path: path('src/app.ts'),
    oldStart: 10,
    oldLines: 3,
    newStart: 10,
    newLines: 5,
    lines: [
      { kind: 'context', text: 'function main() {' },
      { kind: 'delete', text: '  run(1)' },
      { kind: 'add', text: '  run(2)' },
      { kind: 'add', text: '  log("done")' },
      { kind: 'add', text: '  exit(0)' },
      { kind: 'context', text: '}' },
    ],
  },
  {
    path: path('src/app.ts'),
    oldStart: 40,
    oldLines: 1,
    newStart: 42,
    newLines: 2,
    lines: [
      { kind: 'context', text: 'export {}' },
      { kind: 'add', text: '// written in a terminal' },
    ],
  },
]

type Command = { operation: string; body: Record<string, unknown> }
const ok = (value: unknown) => ({ ok: true, value })

function fakeRuntime(
  history: (
    sessionId: string
  ) => readonly RuntimeEvent[] | undefined | Promise<readonly RuntimeEvent[] | undefined>
) {
  const calls: Command[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: Command) => {
      calls.push(command)
      const body = command.body
      if (command.operation === 'dev.worktree.list')
        return ok({
          items: [{ id: 'wt-a', generation: 1, lifecycle: 'ready', archived: false, rootIdentity }],
        })
      if (command.operation === 'dev.git.status')
        return ok({
          worktreeId: 'wt-a',
          headRef: 'feat',
          headSha: 'a'.repeat(40),
          indexSha: 'b'.repeat(40),
          entries: [{ path: path('src/app.ts'), staged: '.', unstaged: 'M', untracked: false }],
        })
      if (command.operation === 'dev.git.history') return ok({ items: [] })
      if (command.operation === 'dev.git.diff')
        return ok({ items: body.mode === 'worktree' ? HUNKS : [] })
      if (command.operation === 'dev.session.history') {
        const items = await history(body.runtimeSessionId as string)
        if (!items)
          return { ok: false, error: { code: 'not_found', retryable: false, message: 'gone' } }
        // A page of the whole retained history: its items run up to its exclusive boundary.
        const numbers = items.map((item) => Number(item.seq))
        const last = numbers.length > 0 ? Math.max(...numbers) : 0
        return ok({
          runtimeSessionId: body.runtimeSessionId,
          generation: body.expectedGeneration,
          beforeSequence: String(last + 1),
          retainedFromSequence: numbers.length > 0 ? String(Math.min(...numbers)) : null,
          retainedThroughSequence: numbers.length > 0 ? String(last) : null,
          historyStart: numbers.length > 0 ? 'retention_boundary' : 'generation_start',
          items,
        })
      }
      return { ok: false, error: { code: 'unsupported', message: command.operation } }
    },
  } as unknown as DevRuntimeService
  return { runtime, calls }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('the Source Control diff shows recorded origins', () => {
  test('agent, your edit and unknown lines; a filter; a link to the session', async () => {
    const opened: string[] = []
    const { runtime, calls } = fakeRuntime((id) =>
      id === 's1'
        ? [filesChanged([{ path: 'src/app.ts', lines: ['  run(2)', '  log("done")'] }])]
        : undefined
    )
    // The person saved `log("done")` in Adea's editor after the agent wrote it.
    await model.recordEditorSave({
      storage: localStorage,
      key: model.humanLedgerKey(scope, 'wt-a'),
      path: 'src/app.ts',
      before: '',
      after: '  log("done")\n',
      now: new Date('2026-12-15T11:00:00.000Z'),
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <SourceControlPane
            runtime={runtime}
            worktreeId="wt-a"
            reviewSessions={[
              {
                id: 's1',
                title: 'Fix login',
                generation: 2,
                state: 'completed',
                worktreeId: 'wt-a',
              },
              // A session on another worktree is never read.
              { id: 's9', title: 'Elsewhere', generation: 1, state: 'active', worktreeId: 'wt-b' },
              // One whose history cannot be read contributes nothing.
              { id: 's3', title: 'Gone', generation: 1, state: 'active', worktreeId: 'wt-a' },
            ]}
            onOpenSession={(id) => opened.push(id)}
          />
        ),
        container
      )
    )
    await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
    container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
    const line = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('[data-review-line]')].find((element) =>
        element.textContent?.endsWith(text)
      )
    await until(() => line('+  run(2)')?.dataset.attribution === 'agent', 'the agent line')
    expect(line('+  log("done")')?.dataset.attribution).toBe('human')
    expect(line('+  exit(0)')?.dataset.attribution).toBe('unknown')
    expect(line('+// written in a terminal')?.dataset.attribution).toBe('unknown')
    expect(line(' function main() {')?.dataset.attribution).toBeUndefined()
    expect(line('+  run(2)')?.textContent).toContain('Agent (Fix login): ')
    const reads = calls.filter((call) => call.operation === 'dev.session.history')
    expect(reads.map((call) => call.body.runtimeSessionId).toSorted()).toEqual(['s1', 's3'])
    expect(container.textContent).toContain('Some session history was not read')

    // Filtering to agent lines hides the hunk that has none.
    const select = container.querySelector<HTMLSelectElement>(
      '[aria-label="Show lines by origin"]'
    )!
    select.value = 'agent'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const hunks = () => [...container.querySelectorAll<HTMLElement>('.dev-sc__diff-hunk')]
    await until(() => hunks()[1]?.hidden === true, 'the hunk without agent lines to hide')
    expect(hunks()[0]?.hidden).toBe(false)

    const link = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Fix login · 1 line'
    )!
    link.click()
    expect(opened).toEqual(['s1'])
  })

  // Device run 2026-12-18 (#395): with the "Agent lines" filter on, a line the person had just
  // saved in Adea's editor read "Origin unknown": the save's evidence landed after the diff was
  // attributed, and nothing attributed it again.
  test('a save recorded after the diff was read relabels the person’s line as theirs', async () => {
    const { runtime } = fakeRuntime(() => [])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <SourceControlPane
            runtime={runtime}
            worktreeId="wt-a"
            reviewSessions={[
              { id: 's1', title: 'Fix login', generation: 2, state: 'active', worktreeId: 'wt-a' },
            ]}
          />
        ),
        container
      )
    )
    await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
    container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
    const line = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('[data-review-line]')].find((element) =>
        element.textContent?.endsWith(text)
      )
    await until(() => line('+  exit(0)')?.dataset.attribution === 'unknown', 'the first read')
    await model.recordEditorSave({
      storage: localStorage,
      key: model.humanLedgerKey(scope, 'wt-a'),
      path: 'src/app.ts',
      before: '',
      after: '  exit(0)\n',
      now: new Date(),
    })
    await until(() => line('+  exit(0)')?.dataset.attribution === 'human', 'the person’s line')
    expect(line('+  exit(0)')?.textContent).toContain('Your edit: ')
    expect(line('+  exit(0)')?.textContent).not.toContain('Origin unknown')
  })

  test('an older attribution read cannot replace the newer cached evidence', async () => {
    const stale = Promise.withResolvers<readonly RuntimeEvent[]>()
    const fresh = filesChanged([{ path: 'src/app.ts', lines: ['  run(2)'] }])
    let historyReads = 0
    const { runtime } = fakeRuntime(() => (++historyReads === 1 ? stale.promise : [fresh]))
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <SourceControlPane
            runtime={runtime}
            worktreeId="wt-a"
            reviewSessions={[
              { id: 's1', title: 'Fix login', generation: 2, state: 'active', worktreeId: 'wt-a' },
            ]}
          />
        ),
        container
      )
    )
    await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
    container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
    await until(() => historyReads === 1, 'the older read')
    const key = model.humanLedgerKey(scope, 'wt-a')
    const save = (text: string) =>
      model.recordEditorSave({
        storage: localStorage,
        key,
        path: 'src/app.ts',
        before: '',
        after: text,
        now: new Date(),
      })
    const line = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('[data-review-line]')].find((element) =>
        element.textContent?.endsWith(text)
      )
    try {
      await save('  exit(0)\n')
      await until(() => line('+  run(2)')?.dataset.attribution === 'agent', 'the newer read')
      stale.resolve([])
      // Let the older history reply and its continuations settle before refreshing from cache.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await save('  log("done")\n')
      await until(
        () => line('+  log("done")')?.dataset.attribution === 'human',
        'the cache refresh'
      )
      expect(line('+  run(2)')?.dataset.attribution).toBe('agent')
      expect(historyReads).toBe(2)
    } finally {
      stale.resolve([])
    }
  })

  test('the evidence read is bounded to the worktree sessions it is given', async () => {
    const { runtime, calls } = fakeRuntime(() => [])
    const sessions = Array.from({ length: 10 }, (_, index) => ({
      runtimeSessionId: `s${index}`,
      generation: 1,
    }))
    const read = await loadAgentEvidence({ service: runtime, scope, sessions })
    expect(read.partial).toBe(true)
    expect(calls.filter((call) => call.operation === 'dev.session.history')).toHaveLength(8)
  })
})
