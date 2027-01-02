// Large-fixture regression for the Source Control pane: 2,000 changed files
// and 60 commits must keep the list, history, selection, origin filter and
// stage actions exact, while unchanged refreshes keep row DOM in place and
// changed status updates touch only the changed row.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { changeEntries, changeLabel } = await import('../src/source-control/source-control-model')
const { sentenceCase } = await import('../src/source-control/remote-model')
const { until, promisesSettled } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }
const ok = (value: unknown) => ({ ok: true, value })

type Spec = { path: string; staged: string; unstaged: string; untracked: boolean }

const baseEntries: Spec[] = Array.from({ length: 2_000 }, (_, index) => {
  const path = `dir-${index % 40}/sub-${index % 7}/file-${index}.txt`
  if (index % 37 === 0) return { path, staged: 'U', unstaged: 'U', untracked: false }
  if (index % 11 === 0) return { path, staged: '?', unstaged: '?', untracked: true }
  if (index % 5 === 0) return { path, staged: 'M', unstaged: '.', untracked: false }
  if (index % 3 === 0) return { path, staged: 'M', unstaged: 'M', untracked: false }
  return { path, staged: '.', unstaged: 'M', untracked: false }
})

const commits = Array.from({ length: 60 }, (_, index) => ({
  sha: (index + 1).toString(16).padStart(40, 'a'),
  parents: index % 7 === 0 ? ['p1', 'p2'] : ['p1'],
  authorName: index % 3 === 0 ? 'A. Mahoney-Fernandes' : 'octocat',
  authoredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0) - index * 37 * 60_000).toISOString(),
  subject: `Commit subject number ${index}`,
}))

function pathOf(worktreeId: string, relativePath: string) {
  return { worktreeId, rootIdentity, relativePath }
}

function statusReply(worktreeId: string) {
  return ok({
    worktreeId,
    headRef: 'feat',
    headSha: 'a'.repeat(40),
    indexSha: 'b'.repeat(64),
    entries: baseEntries.map((entry) => ({
      path: pathOf(worktreeId, entry.path),
      staged: entry.staged,
      unstaged: entry.unstaged,
      untracked: entry.untracked,
    })),
  })
}

function diffHunks(relativePath: string, worktreeId: string) {
  const hunkNumbers = Array.from({ length: 12 }, (_, hunk) => hunk)
  return hunkNumbers.map((hunk) => ({
    path: pathOf(worktreeId, relativePath),
    oldStart: hunk * 100 + 1,
    oldLines: 30,
    newStart: hunk * 100 + 1,
    newLines: 31,
    lines: Array.from({ length: 30 }, (_, line) => ({
      kind: line === 0 ? 'add' : line === 1 ? 'delete' : 'context',
      text: `line ${line} of hunk ${hunk}`,
    })),
  }))
}

function runtimeFixture() {
  const calls: { operation: string; body: any }[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    events: () => ({ on: () => () => undefined }),
    execute: async (command: { operation: string; body: any }) => {
      calls.push(command)
      const { operation, body } = command
      if (operation === 'dev.worktree.list')
        return ok({
          items: [
            {
              id: 'wt-a',
              generation: 1,
              lifecycle: 'ready',
              archived: false,
              rootIdentity,
            },
          ],
        })
      if (operation === 'dev.git.status') return statusReply(body.worktreeId)
      if (operation === 'dev.git.history') return ok({ items: commits })
      if (operation === 'dev.git.diff') {
        if (!body.path) return ok({ items: [] })
        return ok({
          items: body.mode === 'worktree' ? diffHunks(body.path.relativePath, body.worktreeId) : [],
        })
      }
      if (operation === 'dev.git.stage' || operation === 'dev.git.unstage') {
        const stage = operation === 'dev.git.stage'
        const names = new Set<string>(body.paths.map((path: any) => path.relativePath))
        for (const entry of baseEntries) {
          if (!names.has('.') && !names.has(entry.path)) continue
          if (stage) {
            entry.staged = entry.untracked ? 'A' : 'M'
            entry.unstaged = '.'
            entry.untracked = false
          } else {
            entry.staged = '.'
            entry.unstaged = 'M'
            entry.untracked = false
          }
        }
        return ok({ indexSha: 'c'.repeat(64) })
      }
      return { ok: false, error: { code: 'unsupported', message: operation } }
    },
  } as unknown as DevRuntimeService
  return {
    runtime,
    calls,
    count: (operation: string) => calls.filter((call) => call.operation === operation).length,
    lastBody: (operation: string) =>
      calls.filter((call) => call.operation === operation).at(-1)?.body,
  }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

async function mount(fixture: ReturnType<typeof runtimeFixture>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(
    render(() => <SourceControlPane runtime={fixture.runtime} worktreeId="wt-a" />, host)
  )
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-sc-row]')]
  await until(
    () =>
      host.querySelector('.dev-sc__count')?.textContent === '2000+' &&
      rows().length > 0 &&
      host.querySelectorAll('.dev-sc__commit-row').length === 60,
    'the large fixture'
  )
  await promisesSettled()
  return {
    host,
    rows,
    row: (path: string) => rows().find((row) => row.getAttribute('title')?.endsWith(`: ${path}`))!,
    named: (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!,
  }
}

describe('the Source Control pane at scale', () => {
  test('keeps large-list behavior, reuses unchanged rows, and updates one changed row', async () => {
    const fixture = runtimeFixture()
    const pane = await mount(fixture)
    const expected = changeEntries({
      entries: baseEntries.map((entry) => ({ ...entry, path: pathOf('wt-a', entry.path) })),
    })

    // Conflicts lead, then git order; the window holds the first 80 rows.
    expect(expected).toHaveLength(2_000)
    const mounted = pane.rows()
    expect(mounted).toHaveLength(80)
    for (let index = 0; index < mounted.length; index += 1) {
      const row = mounted[index]!
      const item = expected[index]!
      const li = row.closest('li')!
      expect(li.getAttribute('data-status')).toBe(item.code)
      expect(li.getAttribute('aria-posinset')).toBe(String(index + 1))
      expect(li.getAttribute('aria-setsize')).toBe('2000')
      expect(row.getAttribute('title')).toBe(`${sentenceCase(changeLabel(item))}: ${item.path}`)
      expect(
        pane.host.querySelector(
          `[aria-label="${item.check === 'checked' ? 'Unstage' : 'Stage'} ${item.path}"]`
        )
      ).not.toBeNull()
    }
    expect(pane.host.querySelector('.dev-sc__count')?.textContent).toBe('2000+')
    expect(pane.host.querySelectorAll('.dev-sc__commit-row')).toHaveLength(60)
    expect(pane.host.querySelector('.dev-sc__commit-row')?.textContent).toContain(
      'Commit subject number 0'
    )

    // An unchanged refresh keeps the row DOM nodes and the history rows in place.
    const targetPath = baseEntries[1]!.path
    const otherPath = baseEntries[2]!.path
    const targetRow = pane.row(targetPath)
    const targetLi = targetRow.closest('li')!
    const otherLi = pane.row(otherPath).closest('li')!
    const historyRow = pane.host.querySelector('.dev-sc__commit-row')!
    const statusReads = fixture.count('dev.git.status')
    const historyReads = fixture.count('dev.git.history')
    const refresh = pane.named('Refresh changes')
    refresh.click()
    await until(() => fixture.count('dev.git.status') > statusReads, 'the unchanged status read')
    await promisesSettled()
    expect(fixture.count('dev.git.history')).toBe(historyReads + 1)
    expect(pane.row(targetPath)).toBe(targetRow)
    expect(targetRow.closest('li')).toBe(targetLi)
    expect(pane.row(otherPath).closest('li')).toBe(otherLi)
    expect(pane.host.querySelector('.dev-sc__commit-row')).toBe(historyRow)

    // One file changes side: its row updates in place, other rows stay untouched.
    const changedIndex = 1
    expect(baseEntries[changedIndex]!.path).toBe(targetPath)
    baseEntries[changedIndex] = {
      path: targetPath,
      staged: 'D',
      unstaged: '.',
      untracked: false,
    }
    const beforeUpdate = fixture.count('dev.git.status')
    refresh.click()
    await until(
      () =>
        fixture.count('dev.git.status') > beforeUpdate &&
        pane.named(`Unstage ${targetPath}`) !== null,
      'the changed row'
    )
    await promisesSettled()
    expect(pane.row(targetPath)).toBe(targetRow)
    expect(targetRow.closest('li')).toBe(targetLi)
    expect(targetLi.getAttribute('data-status')).toBe('D')
    expect(pane.named(`Stage ${targetPath}`)).toBeNull()
    expect(pane.row(otherPath).closest('li')).toBe(otherLi)

    // Opening a large diff renders every hunk line and its numbering bar, and
    // the origin filter hides/shows hunks without rebuilding the list.
    const diffPath = baseEntries[4]!.path
    pane.row(diffPath).click()
    await until(
      () =>
        pane.host.querySelectorAll('.dev-sc__diff [data-review-line]').length === 360 &&
        pane.host.textContent!.includes('@@ -1,30 +1,31 @@'),
      'the large diff'
    )
    const firstHunk = pane.host.querySelector<HTMLElement>('.dev-sc__diff-hunk')
    expect(firstHunk?.querySelector('.dev-sc__diff-line--meta')?.textContent).toBe(
      '@@ -1,30 +1,31 @@'
    )
    expect(firstHunk?.hidden).toBe(false)
    const filter = pane.named('Show lines by origin') as HTMLSelectElement
    filter.value = 'agent'
    filter.dispatchEvent(new Event('change', { bubbles: true }))
    await until(
      () =>
        [...pane.host.querySelectorAll<HTMLElement>('.dev-sc__diff-hunk')].every(
          (hunk) => hunk.hidden
        ) && pane.host.textContent!.includes('No lines of this origin'),
      'the filtered hunks'
    )
    filter.value = 'all'
    filter.dispatchEvent(new Event('change', { bubbles: true }))
    await until(
      () =>
        [...pane.host.querySelectorAll<HTMLElement>('.dev-sc__diff-hunk')].every(
          (hunk) => !hunk.hidden
        ),
      'all hunks back'
    )
    expect(pane.row(diffPath)).toBeDefined()
    expect(pane.row(targetPath)).toBe(targetRow)

    // Stage and unstage a mounted row through the real status read.
    const stagePath = baseEntries[2]!.path
    const stageRow = pane.row(stagePath)
    const stageLi = stageRow.closest('li')!
    pane.named(`Stage ${stagePath}`).click()
    await until(() => pane.named(`Unstage ${stagePath}`) !== null, 'the staged row')
    await promisesSettled()
    expect(
      (fixture.lastBody('dev.git.stage') as { paths: { relativePath: string }[] }).paths.map(
        (path) => path.relativePath
      )
    ).toEqual([stagePath])
    expect(pane.row(stagePath).closest('li')).toBe(stageLi)
    pane.named(`Unstage ${stagePath}`).click()
    await until(() => pane.named(`Stage ${stagePath}`) !== null, 'the unstaged row')
    await promisesSettled()
    expect(
      (fixture.lastBody('dev.git.unstage') as { paths: { relativePath: string }[] }).paths.map(
        (path) => path.relativePath
      )
    ).toEqual([stagePath])
    expect(pane.row(otherPath).closest('li')).toBe(otherLi)
  })
})
