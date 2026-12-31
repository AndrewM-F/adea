// Settings › Machines › Execution › Projects: this computer's runtime keeps a binding for every
// project ever opened here (other workspaces, deleted projects, throwaway ones). The table lists
// only the projects a workspace has, by name, never by id.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { ProjectSummary } from '@adea-ai/types'
import type { Project } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const { projectOverrideRows, workspaceProjectNames } = await import('../../src/machine-settings')

const binding = (id: string, extra: Partial<Project> = {}) =>
  ({ id, repoIds: [], lifecycle: 'ready', version: 1, ...extra }) as unknown as Project
const summary = (id: string, name: string, lifecycleState = 'active') =>
  ({ id, name, lifecycleState }) as unknown as ProjectSummary
const settled = (data: readonly ProjectSummary[]) => ({
  isLoading: false,
  isSuccess: true,
  data,
})

const ADEA = '11111111-1111-4111-8111-111111111111'
const SITE = '22222222-2222-4222-8222-222222222222'
const DELETED = '33333333-3333-4333-8333-333333333333'
const ARCHIVED = '44444444-4444-4444-8444-444444444444'

describe('project override rows', () => {
  test('only bindings a workspace lists are rows, named and sorted by name', () => {
    const names = workspaceProjectNames([
      settled([summary(SITE, 'Website'), summary(ARCHIVED, 'Old', 'archived')]),
      settled([summary(ADEA, 'Adea')]),
    ])!
    const rows = projectOverrideRows(
      [binding(SITE), binding(DELETED), binding(ARCHIVED), binding(ADEA)],
      names
    )
    expect(rows.map((row) => [row.project.id, row.name])).toEqual([
      [ADEA, 'Adea'],
      [SITE, 'Website'],
    ])
  })

  test('nothing is listed until every workspace has answered', () => {
    expect(
      workspaceProjectNames([
        settled([summary(ADEA, 'Adea')]),
        { isLoading: true, isSuccess: false, data: undefined },
      ])
    ).toBeUndefined()
  })

  test('a workspace that fails hides its projects instead of showing their ids', () => {
    const names = workspaceProjectNames([
      settled([summary(ADEA, 'Adea')]),
      { isLoading: false, isSuccess: false, data: undefined },
    ])!
    const rows = projectOverrideRows([binding(ADEA), binding(SITE)], names)
    expect(rows.map((row) => row.name)).toEqual(['Adea'])
  })

  test('the host names fill in, and a blank name is not a label', () => {
    const names = workspaceProjectNames(
      [],
      new Map([
        [SITE, 'Website'],
        [ADEA, '  '],
      ])
    )!
    expect(
      projectOverrideRows([binding(ADEA), binding(SITE)], names).map((row) => row.name)
    ).toEqual(['Website'])
  })
})

test('a large binding list is looked up once per binding and keeps name order', () => {
  const bindings = Array.from({ length: 200 }, (_, index) =>
    binding(`project-${String(index).padStart(3, '0')}`)
  )
  const named = new Map(
    bindings.map((project, index) => [project.id, `Project ${String(index % 17)}`])
  )
  let lookups = 0
  const names = {
    get(id: string) {
      lookups += 1
      return named.get(id)
    },
  } as unknown as ReadonlyMap<string, string>

  const rows = projectOverrideRows([...bindings, binding('unlisted')], names)

  expect(lookups).toBe(bindings.length + 1)
  expect(rows).toHaveLength(bindings.length)
  expect(rows.map((row) => row.name)).toEqual(
    bindings
      .map((project) => named.get(project.id)!)
      .toSorted((left, right) => left.localeCompare(right))
  )
})
