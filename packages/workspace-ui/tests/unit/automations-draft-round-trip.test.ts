// Opening an automation in the editor and saving it keeps every part of it, also the parts the
// editor does not show: a save replaces the whole definition on the agent host.
import { expect, test } from 'bun:test'

import { draftFromSpec, draftProblems, specFromDraft } from '../../src/automations-model'
import type { AutomationSpec } from '../../src/platform'

const spec: AutomationSpec = {
  name: 'Release check',
  description: 'Looks at the release before it goes out.',
  inputs: [
    { name: 'branch', type: 'string', required: false, description: 'The branch to look at' },
    { name: 'retries', type: 'number', required: false },
  ],
  steps: [
    {
      id: 'ci',
      title: 'CI is green',
      kind: 'check',
      check: { id: 'ci.status', inputs: { project: 'adea', ref: 'main' } },
      maxAttempts: 2,
    },
    {
      id: 'review',
      title: 'Review the changes',
      kind: 'agent',
      prompt: 'Review {{inputs.branch}}.',
      maxAttempts: 3,
      output: {
        fields: [
          { name: 'ready', type: 'boolean', required: true, description: 'Safe to release' },
          { name: 'notes', type: 'string', required: false },
        ],
      },
      continueIf: 'ready',
    },
    {
      id: 'approve',
      title: 'Approve',
      kind: 'approval',
      prompt: 'Release it?',
      maxAttempts: 1,
      timeout: { afterMinutes: 90, onTimeout: 'reject' },
      reasonRequiredOn: ['reject'],
    },
  ],
  schedule: {
    cron: '30 9 * * 1-5',
    timeZone: 'Europe/London',
    overlap: 'queue',
    expireAfterMinutes: 45,
  },
  maxConcurrentRuns: 2,
}

test('an automation opened in the editor saves back unchanged', () => {
  const draft = draftFromSpec(spec, 'Asia/Kolkata')
  expect(draftProblems(draft)).toEqual([])
  expect(specFromDraft(draft)).toEqual(spec)
})

test('renaming a step keeps its id, so later steps that read its output still find it', () => {
  const draft = draftFromSpec(spec, 'Asia/Kolkata')
  draft.steps[1]!.title = 'Read the diff'
  draft.steps.push({ ...draft.steps[1]!, id: '', continueIf: '', outputs: [], prompt: 'Sum up.' })
  const saved = specFromDraft(draft)
  expect(saved.steps.map((step) => step.id)).toEqual(['ci', 'review', 'approve', 'read-the-diff'])
})
