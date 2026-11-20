// The harness and model remembered from Dev chat's Customize, and the Settings row that turns the
// memory off. The DOM is registered before the modules load, as the other component tests do.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const {
  LAUNCH_SELECTION_KEY,
  launchSelectionMemory,
  parseLaunchSelectionMemory,
  rememberedLaunchEffort,
  rememberLaunchEffort,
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
  // Off forgets everything, including the per-harness levels; on starts clean.
  setRememberLaunchSelection(false)
  setRememberLaunchSelection(true)
  rememberLaunchSelection({})
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('the remembered pick', () => {
  test('is on by default with nothing remembered', () => {
    expect(launchSelectionMemory()).toEqual({ remember: true, last: {}, efforts: {} })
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
      efforts: {},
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
    expect(launchSelectionMemory()).toEqual({ remember: false, last: {}, efforts: {} })
    rememberLaunchSelection({ harnessId: 'claude-code' })
    expect(launchSelectionMemory().last).toEqual({})
    expect(JSON.parse(localStorage.getItem(LAUNCH_SELECTION_KEY)!)).toEqual({
      remember: false,
      last: {},
      efforts: {},
    })
    setRememberLaunchSelection(true)
    expect(launchSelectionMemory().remember).toBe(true)
  })

  test('a damaged stored value is the default', () => {
    expect(parseLaunchSelectionMemory('not json')).toEqual({
      remember: true,
      last: {},
      efforts: {},
    })
    expect(parseLaunchSelectionMemory('{"last":{"harnessId":7}}')).toEqual({
      remember: true,
      last: {},
      efforts: {},
    })
  })
})

describe('the remembered reasoning level', () => {
  test("is kept per harness, so one harness's level never leaks into another", () => {
    rememberLaunchEffort('claude-code', 'max')
    rememberLaunchEffort('codex', 'low')
    expect(rememberedLaunchEffort('claude-code')).toBe('max')
    expect(rememberedLaunchEffort('codex')).toBe('low')
    expect(rememberedLaunchEffort('pi')).toBeUndefined()
    // Picking a harness or model leaves the levels alone.
    rememberLaunchSelection({ harnessId: 'codex', modelId: 'gpt' })
    expect(rememberedLaunchEffort('claude-code')).toBe('max')
    expect(JSON.parse(localStorage.getItem(LAUNCH_SELECTION_KEY)!).efforts).toEqual({
      'claude-code': 'max',
      codex: 'low',
    })
  })

  test('a level the harness does not take is not kept, and choosing the default clears it', () => {
    rememberLaunchEffort('codex', 'extreme')
    rememberLaunchEffort('opencode', 'high')
    expect(launchSelectionMemory().efforts).toEqual({})
    rememberLaunchEffort('pi', 'xhigh')
    expect(rememberedLaunchEffort('pi')).toBe('xhigh')
    rememberLaunchEffort('pi', undefined)
    expect(rememberedLaunchEffort('pi')).toBeUndefined()
    // With nothing left to remember, nothing is stored.
    expect(localStorage.getItem(LAUNCH_SELECTION_KEY)).toBeNull()
  })

  test('survives a reload, drops a level its harness no longer takes, and turning it off forgets them', () => {
    expect(
      parseLaunchSelectionMemory(
        '{"remember":true,"last":{},"efforts":{"claude-code":"high","codex":"extreme","pi":7,"x":"low"}}'
      ).efforts
    ).toEqual({ 'claude-code': 'high' })
    rememberLaunchEffort('claude-code', 'xhigh')
    setRememberLaunchSelection(false)
    expect(rememberedLaunchEffort('claude-code')).toBeUndefined()
    rememberLaunchEffort('claude-code', 'low')
    expect(launchSelectionMemory().efforts).toEqual({})
    setRememberLaunchSelection(true)
    expect(rememberedLaunchEffort('claude-code')).toBeUndefined()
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
    flush()
    expect(launchSelectionMemory()).toEqual({ remember: false, last: {}, efforts: {} })
    expect(toggle.checked).toBe(false)
    toggle.click()
    expect(launchSelectionMemory().remember).toBe(true)
  })
})
