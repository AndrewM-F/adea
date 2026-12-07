// What Dev view's empty center shows (adea#189, #333-#335): the Dev view setup only for a
// workspace with no project, read at least once; the chat first run, unchanged, for projects that
// have no session yet; the plain empty state otherwise.
import { describe, expect, test } from 'bun:test'

import { centerEmptyChoice } from '../src/center-empty'

const project = (sessions: number) => ({ sessions: Array.from({ length: sessions }) })

describe('the empty center', () => {
  test('the chat first run is unaffected by the Dev view setup', () => {
    for (const onboarding of [false, true])
      expect(
        centerEmptyChoice({ onboarding, firstRun: true, loaded: true, projects: [project(0)] })
      ).toBe('first-run')
    expect(
      centerEmptyChoice({
        onboarding: true,
        firstRun: true,
        loaded: true,
        projects: [project(0), project(1)],
      })
    ).toBe('empty')
  })

  test('the setup shows only with no project, once the projects were read', () => {
    expect(
      centerEmptyChoice({ onboarding: true, firstRun: true, loaded: true, projects: [] })
    ).toBe('onboarding')
    expect(
      centerEmptyChoice({ onboarding: true, firstRun: true, loaded: false, projects: [] })
    ).toBe('empty')
    expect(
      centerEmptyChoice({ onboarding: false, firstRun: true, loaded: true, projects: [] })
    ).toBe('empty')
  })
})
