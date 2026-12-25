import { expect, test } from 'bun:test'
import type { ApiAgentProfileSettings } from '@adea-ai/api-client'
import { draftOfSettings, draftOnto } from '../../src/agent-profile-model'

const settings = (over: Partial<ApiAgentProfileSettings>) =>
  ({
    instructions: null,
    skills: [],
    model: null,
    effort: null,
    runsOn: { kind: 'any' },
    ...over,
  }) as unknown as ApiAgentProfileSettings
const skills = (...ids: string[]) =>
  ids.map((id) => ({ id, name: id })) as unknown as ApiAgentProfileSettings['skills']

test('what the person changed goes on top of what someone else saved; the rest is theirs', () => {
  const from = settings({ instructions: 'Old', skills: skills('a', 'b') })
  const onto = settings({ instructions: 'Old', skills: skills('b', 'c'), effort: 'high' })
  const typed = { ...draftOfSettings(from), instructions: 'Mine', skillIds: ['a', 'd'] }
  expect(draftOnto(typed, from, onto)).toMatchObject({
    instructions: 'Mine',
    // They turned c on and a off; the person turned d on and b off.
    skillIds: ['c', 'd'],
    effort: 'high',
  })
})

test('a setting the person left alone takes the latest', () => {
  const from = settings({ instructions: 'Old' })
  const onto = settings({ instructions: 'Theirs', skills: skills('a') })
  expect(draftOnto({ ...draftOfSettings(from), effort: 'low' }, from, onto)).toMatchObject({
    instructions: 'Theirs',
    skillIds: ['a'],
    effort: 'low',
  })
})
