// What a command's exit code says, from its command line and what its harness reported.
import { describe, expect, test } from 'bun:test'

import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { commandEnds, exitMeaning, exitReport } from '../src/chat/model/command-exit'
import { callEnding, planTurnWork, type WorkEntry } from '../src/chat/model/work-view'
import { projectTranscriptEvents } from '../src/chat/presentation'

/** The words a failed command's line gets: its answer, `exit N`, or `failed`. */
const said = (command: string, code: number, output = '') => {
  const report = exitReport(`${output}\n\nCommand exited with code ${code}`)!
  const meaning = exitMeaning(commandEnds(command), report)
  return meaning === undefined ? 'failed' : meaning.words
}

// Nine commands of one real chat that all read "failed" (their middles are shortened).
const chat: readonly (readonly [command: string, code: number, output: string, words: string])[] = [
  [
    "cat package.json | head -170; sed -n '1,80p' bunfig.toml; rg -n 'oxfmt' scripts; ls -a | grep oxf",
    1,
    '{ "name": "adea" }',
    'No matches',
  ],
  [
    'realpath node_modules/@adea-ai/ui; rg -n "solid" package.json; ls node_modules/@adea-ai/ui/testing',
    2,
    "/w/ui\nls: cannot access 'node_modules/@adea-ai/ui/testing': No such file or directory",
    'Not found',
  ],
  [
    "python3 - <<'PY'\nfrom pathlib import Path\nprint('a' || \"it's\")\nPY\nbun fmt a.ts && bun lint a.ts",
    2,
    'Unknown rule',
    'failed',
  ],
  [
    "rg -n 'loading-indicators|preload' bunfig.toml package.json; bun test packages/a.test.ts",
    1,
    '2 errors',
    'failed',
  ],
  [
    "git show HEAD:a.ts | diff - a.ts | head -40; sed -n '1,20p' a.ts; rg -n 'const taskOf' src",
    1,
    '1c1',
    'No matches',
  ],
  [
    '(cd a && but status; glab mr list; git config --get core.hooksPath); (cd b && but status; glab mr list; git config --get core.hooksPath)',
    1,
    'No open merge requests',
    'Not set',
  ],
  ['mise run preflight --head test/roam', 1, '2 checks failed', 'failed'],
  ['mise run preflight --head feat/roam', 1, '1 check failed', 'failed'],
  [
    'for d in a b; do (cd "$d"; scripts/preflight --help; rg -n x .gitlab-ci.yml; grep -m2 ci-templates .gitlab-ci.yml); done',
    1,
    'Usage: preflight',
    'No matches',
  ],
]

test.each(chat)('%s', (command, code, output, words) => {
  expect(said(command, code, output)).toBe(words)
})

describe('exitMeaning', () => {
  test.each([
    // A search's 2 is an error, unless it says the path isn't there.
    ['rg foo src', 1, '', 'No matches'],
    ['rg "foo(" src', 2, 'regex parse error', 'failed'],
    ['rg foo nope', 2, 'rg: nope: No such file or directory (os error 2)', 'Not found'],
    ['git -C app grep -n foo', 1, '', 'No matches'],
    ['diff a b', 1, '1c1', 'Files differ'],
    ['diff a b', 2, 'diff: b: Is a directory', 'failed'],
    ['git diff --exit-code', 1, '', 'Files differ'],
    ['git diff --check', 2, 'trailing whitespace', 'failed'],
    ['git push', 1, 'rejected', 'failed'],
    ['git merge-base --is-ancestor a b', 1, '', 'Not an ancestor'],
    ['test -f a', 1, '', 'Not true'],
    ['[[ -f a && -f b ]]', 1, '', 'Not true'],
    ['command -v bun', 1, '', 'Not found'],
    ['cat nope.ts', 1, 'cat: nope.ts: No such file or directory', 'Not found'],
    // The last command decides; a wrapper is not the command.
    ['bun test; rg foo src', 1, '', 'No matches'],
    ['rg foo src; bun test', 1, '', 'failed'],
    ['bun test | grep fail', 1, '', 'No matches'],
    ['rg foo src || bun test', 1, '', 'failed'],
    ['cd app && rg foo', 1, '', 'No matches'],
    ['cd nope && rg foo', 1, 'bash: line 1: cd: nope: No such file or directory', 'failed'],
    ["/bin/zsh -lc 'cd app && rg foo src'", 1, '', 'No matches'],
    ['timeout 20 rg foo / 2>/dev/null', 1, '', 'No matches'],
    ['timeout 20 rg foo /', 124, '', 'failed'],
    ['if rg -q foo a; then bun test; else grep bar a; fi', 1, '', 'failed'],
    // Either side may have ended it: a check that may have failed is never hidden.
    ['rg -q foo a && bun test', 1, '', 'failed'],
    ['[ -f a ] && rg foo a', 1, '', 'exit 1'],
    ['set -euo pipefail; bun test; rg foo', 1, '', 'failed'],
    // Not known: only the code is said.
    ['./deploy-notes', 3, '', 'exit 3'],
    ['./scripts/run-tests.sh', 1, '', 'failed'],
    ['rg -l foo | xargs rg bar', 123, '', 'exit 123'],
    ['! rg foo', 1, '', 'exit 1'],
    ['cd a || exit 1; rg foo', 1, '', 'exit 1'],
    ['case $x in a) rg foo;; esac', 1, '', 'exit 1'],
    ["echo 'unclosed", 2, '', 'exit 2'],
    // The shell's own codes are failures whatever ran.
    ['./deploy-notes', 127, 'not found', 'failed'],
    ['rg foo', 137, '', 'failed'],
  ] as const)('%s (%i)', (command, code, output, words) => {
    expect(said(command, code, output)).toBe(words)
  })
})

describe('exitReport', () => {
  test.each([
    ['Claude Code', JSON.stringify('Exit code 1\nsome text')],
    ['Pi and Pi Roam', JSON.stringify('some text\n\nCommand exited with code 1')],
    ['Roam as the model reads it', '<harness>\n[error] Command exited with code 1\n</harness>'],
    ['Codex', JSON.stringify({ exit_code: 1, aggregated_output: 'some text' })],
    ['Codex in words', 'Wall time: 1 s\nProcess exited with code 1\nOutput:\nsome text'],
    ['Gemini', 'Command: rg foo\nOutput: (empty)\nExit Code: 1\nSignal: 0'],
  ])('%s', (_name, output) => {
    expect(exitReport(output)?.code).toBe(1)
  })

  test('a code in the middle of a sentence is not the command’s own', () => {
    expect(exitReport('error: script "lint" exited with code 1')).toBeUndefined()
    expect(exitReport(undefined)).toBeUndefined()
  })
})

const event = (id: string, phase: 'started' | 'failed', rest: Record<string, unknown>) =>
  projectTranscriptEvents([
    {
      schemaVersion: 1,
      eventId: id,
      runtimeSessionId: 's',
      harnessRunId: 'r',
      generation: 0,
      seq: id,
      occurredAt: '2026-12-29T09:00:00.000Z',
      receivedAt: '2026-12-29T09:00:00.000Z',
      source: 'native',
      sourceEventId: id,
      confidence: 'authoritative',
      classification: 'restricted_local',
      kind: `tool.${phase}`,
      payload: {
        schemaVersion: 1,
        callId: 'c',
        phase,
        name: 'bash',
        permissionEligibility: 'unknown',
        ...rest,
      },
    } as RuntimeEvent,
  ])[0]!.call!

const step = (id: string, command: string, code: number): WorkEntry => {
  const { ends } = event('1', 'started', { input: { type: 'inline', value: { command } } })
  const failed = event('2', 'failed', {
    // Longer than the chat keeps: the code is read before the end is cut.
    output: { type: 'inline', value: `${'x\n'.repeat(4_000)}\nCommand exited with code ${code}` },
  })
  return {
    type: 'call',
    id,
    key: id,
    call: {
      ...failed,
      ends: ends!,
      input: { type: 'inline', text: JSON.stringify({ command }), truncated: false },
    },
    eventIds: [id],
    children: [],
  }
}

test('the end of a long command line and of a long output still count', () => {
  const long = `python3 - <<'PY'\n${'x = 1\n'.repeat(2_000)}PY\nrg foo src`
  const entry = step('a', long, 1)
  expect(entry.type === 'call' && callEnding(entry.call)).toEqual({
    type: 'answer',
    words: 'No matches',
  })
})

test('an answer folds with the other steps; a failure and an unknown code keep a line', () => {
  const entries = [
    step('a', 'rg foo src', 1),
    step('b', 'grep bar src', 1),
    step('c', 'bun test', 1),
    step('d', './deploy-notes', 3),
  ]
  const shape = (detail: 'standard' | 'detailed') =>
    planTurnWork(entries, { detail, live: false }).map((node) =>
      node.type === 'step' ? `${node.key}${node.open ? ':open' : ''}` : node.type
    )
  expect(shape('standard')).toEqual(['group', 'c', 'd'])
  expect(shape('detailed')).toEqual(['a', 'b', 'c:open', 'd'])
})
