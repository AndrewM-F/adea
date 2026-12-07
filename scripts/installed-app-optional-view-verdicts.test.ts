// The pure verdicts of the installed-app optional-view rows (#536). The browser driver is
// exercised in scripts/browser/installed-app-optional-view-rows.test.ts and, against the product,
// in apps/web/e2e/installed-optional-view-rows.spec.ts.
import { describe, expect, test } from 'bun:test'

import {
  INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS,
  OPTIONAL_VIEW_IDS,
  assessRail,
  enabledOptionalViews,
  isAgentSimRequest,
} from './installed-app/installed-app-optional-view-verdicts'

describe('pure verdicts', () => {
  test('an Agent Sim request is Sim payload, a Sim route or another origin', () => {
    const origin = 'http://127.0.0.1:4100/'
    expect(isAgentSimRequest('http://127.0.0.1:4100/assets/index-abc.js', origin)).toBe(false)
    expect(
      isAgentSimRequest('http://127.0.0.1:4100/@fs/x/node_modules/cn/dist/engine.js', origin)
    ).toBe(false)
    expect(isAgentSimRequest('data:image/png;base64,AA', origin)).toBe(false)
    expect(isAgentSimRequest('not a url', origin)).toBe(false)
    expect(isAgentSimRequest('http://127.0.0.1:4100/assets/agent-sim/room.json', origin)).toBe(true)
    expect(isAgentSimRequest('http://127.0.0.1:4100/api/scene-editor/load', origin)).toBe(true)
    expect(isAgentSimRequest('http://127.0.0.1:4100/assets/engine.js', origin)).toBe(true)
    expect(isAgentSimRequest('http://127.0.0.1:4100/models/CHAIR.GLB', origin)).toBe(true)
    expect(isAgentSimRequest('https://sim.example.com/', origin)).toBe(true)
    expect(isAgentSimRequest('http://127.0.0.1:4101/', origin)).toBe(true)
  })

  test('the rail verdict is about the set, and an empty rail is a failure', () => {
    expect(assessRail(['dev', 'agent'], ['agent', 'dev']).status).toBe('pass')
    expect(assessRail([], ['agent', 'dev']).status).toBe('fail')
    const extra = assessRail(['agent', 'dev', 'virtual'], ['agent', 'dev'])
    expect(extra.status).toBe('fail')
    expect(extra.actual).toContain('not expected virtual')
    expect(assessRail(['agent'], ['agent', 'dev']).actual).toContain('missing dev')
  })

  test('a stored record enables an optional view only when it lists it and does not hide it', () => {
    expect(enabledOptionalViews(null)).toEqual([])
    expect(enabledOptionalViews('{')).toBe('unreadable')
    expect(
      enabledOptionalViews(
        JSON.stringify({ version: 1, order: ['agent', 'virtual', 'kanban'], hidden: ['kanban'] })
      )
    ).toEqual(['virtual'])
  })
})

test('the row list names each row once and covers every optional view by name', () => {
  expect(new Set(INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS).size).toBe(
    INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS.length
  )
  expect(OPTIONAL_VIEW_IDS).toEqual(['virtual', 'kanban', 'source-control'])
})
