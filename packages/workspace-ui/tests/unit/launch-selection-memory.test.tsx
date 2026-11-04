// The harness and model remembered from Dev chat's Customize, and the Settings row that turns the
// memory off. The DOM is registered before the modules load, as the other component tests do.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const {
  LAUNCH_SELECTION_KEY,
  launchSelectionMemory,
  parseLaunchSelectionMemory,
  rememberLaunchSelection,
  setRememberLaunchSelection,
  subscribeLaunchSelectionMemory,
} = await import('../../src/launch-selection-memory')
const { LaunchSelectionSetting } = await import('../../src/launch-selection-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  localStorage.clear()
  setRememberLaunchSelection(true)
  rememberLaunchSelection({})
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('the remembered pick', () => {
  test('is on by default with nothing remembered', () => {
    expect(launchSelectionMemory()).toEqual({ remember: true, last: {} })
    expect(localStorage.getItem(LAUNCH_SELECTION_KEY)).toBeNull()
  })

  test('keeps the harness and model that were picked, announces the change, and survives a reload', () => {
    let calls = 0
    const stop = subscribeLaunchSelectionMemory(() => (calls += 1))
    rememberLaunchSelection({ harnessId: 'claude-code', modelId: 'sonnet' })
    expect(launchSelectionMemory().last).toEqual({ harnessId: 'claude-code', modelId: 'sonnet' })
    expect(parseLaunchSelectionMemory(localStorage.getItem(LAUNCH_SELECTION_KEY))).toEqual({
      remember: true,
      last: { harnessId: 'claude-code', modelId: 'sonnet' },
    })
    expect(calls).toBe(1)
    stop()
  })

  test('a model is never kept without its harness', () => {
    rememberLaunchSelection({ modelId: 'sonnet' })
    expect(launchSelectionMemory().last).toEqual({})
    rememberLaunchSelection({ harnessId: 'codex' })
    expect(launchSelectionMemory().last).toEqual({ harnessId: 'codex' })
  })

  test('turning it off forgets the pick and keeps later picks out', () => {
    rememberLaunchSelection({ harnessId: 'codex', modelId: 'gpt' })
    setRememberLaunchSelection(false)
    expect(launchSelectionMemory()).toEqual({ remember: false, last: {} })
    rememberLaunchSelection({ harnessId: 'claude-code' })
    expect(launchSelectionMemory().last).toEqual({})
    expect(JSON.parse(localStorage.getItem(LAUNCH_SELECTION_KEY)!)).toEqual({
      remember: false,
      last: {},
    })
    setRememberLaunchSelection(true)
    expect(launchSelectionMemory().remember).toBe(true)
  })

  test('a damaged stored value is the default', () => {
    expect(parseLaunchSelectionMemory('not json')).toEqual({ remember: true, last: {} })
    expect(parseLaunchSelectionMemory('{"last":{"harnessId":7}}')).toEqual({
      remember: true,
      last: {},
    })
  })
})

describe('the Settings row', () => {
  test('shows the switch and turns the memory off and on', () => {
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(render(() => <LaunchSelectionSetting />, host))
    const toggle = host.querySelector<HTMLInputElement>(
      'input[aria-label="Remember harness and model"]'
    )!
    expect(toggle.checked).toBe(true)
    rememberLaunchSelection({ harnessId: 'codex' })
    toggle.click()
    expect(launchSelectionMemory()).toEqual({ remember: false, last: {} })
    expect(toggle.checked).toBe(false)
    toggle.click()
    expect(launchSelectionMemory().remember).toBe(true)
  })
})
