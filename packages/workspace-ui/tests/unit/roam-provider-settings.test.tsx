// Settings › Machines › Providers on Roam, over a connection held in memory.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { RoamProviderSettings } = await import('../../src/roam/provider-settings')
const { RoamProviderDialog } = await import('../../src/roam/provider-dialog')

const { askUsableRoamKey, hasUsableRoamKey } = await import('../../src/roam/usable-key')
const { roamProviderErrorText } = await import('../../src/roam/provider-words')

const disposers: Array<() => void> = []
const clear = () => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
  flush()
}
afterEach(clear)
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
  }
}
const text = () => document.body.textContent ?? ''
const button = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('button, a[role="button"], a')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent)?.trim() === label
  )
const type = async (selector: string, value: string) => {
  const field = document.querySelector<HTMLInputElement>(selector)!
  field.value = value
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  return field
}
const submit = async (label: string) => {
  document
    .querySelector(`form[aria-label="${label}"]`)!
    .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }))
  await settle()
}

const SECRET = ['typed', 'only', 'once'].join('-')
const CHOICES = [
  { type: 'groq', name: 'Groq', key: true, signIn: false },
  { type: 'openai', name: 'OpenAI', key: true, signIn: true },
  { type: 'openai-codex', name: 'OpenAI Codex', key: false, signIn: true },
]
const groq = {
  provider: 'p1',
  type: 'groq',
  name: 'Groq',
  method: 'api_key',
  set: true,
  signInAgain: false,
  configFile: false,
  can: { replace: true, remove: true },
}
const SAVED = [
  { credentialId: 'crd_1', type: 'groq', connectorRef: 'connector:groq' },
  { credentialId: 'crd_2', type: 'openai', connectorRef: 'connector:openai:work' },
]

function roam(answers: Record<string, (input: any) => unknown> = {}) {
  const calls: { op: string; input: any }[] = []
  const watches: { op: string; input: any; handlers: any; stopped: boolean }[] = []
  const known: Record<string, (input: any) => unknown> = {
    'providers.choices': () => CHOICES,
    'providers.saved': () => SAVED,
    'spend.state': () => ({ state: 'open' }),
    ...answers,
  }
  const connection = {
    call: async (op: string, input: any) => {
      calls.push({ op, input })
      return known[op]?.(input) ?? null
    },
    watch: (op: string, input: any, handlers: any) => {
      const watch = { op, input, handlers, stopped: false }
      watches.push(watch)
      return () => {
        watch.stopped = true
      }
    },
  }
  return {
    connection: connection as any,
    asked: (op: string) => calls.filter((each) => each.op === op).map(({ input }) => input),
    watch: (op: string) => watches.findLast((each) => each.op === op)!,
  }
}
const mount = async (view: () => any) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(view, host))
  await settle()
}
async function settings(providers: object[], answers = {}) {
  const on = roam(answers)
  await mount(() => <RoamProviderSettings connection={on.connection} />)
  on.watch('providers.watch').handlers.onEvent({ providers })
  await settle()
  return on
}
async function dialog(target: object, answers = {}) {
  const on = roam(answers)
  let closed = 0
  await mount(() => (
    <RoamProviderDialog
      connection={on.connection}
      target={target}
      present={[]}
      onClose={() => {
        closed += 1
      }}
    />
  ))
  return { ...on, closed: () => closed }
}

test('a key saved in Adea is copied only by a press, one provider at a time', async () => {
  const on = await settings([])
  expect(document.querySelectorAll('[data-roam-saved-key]')).toHaveLength(2)
  expect(on.asked('providers.copyKey')).toEqual([])
  expect(text()).toContain('Saved in ADEA as work')

  button('Copy the Groq key')!.focus()
  button('Copy the Groq key')!.click()
  button('Copy the OpenAI key')!.click()
  await settle()
  expect(on.asked('providers.copyKey')).toEqual([{ credentialId: 'crd_1' }])
  expect(recordedToasts.map(({ title }: any) => title)).toEqual(['Groq connected.'])

  on.watch('providers.watch').handlers.onEvent({ providers: [groq] })
  await settle()
  expect(document.querySelector('[data-roam-provider="groq"]')?.textContent).toContain('Connected')
  expect(document.querySelector('[data-roam-saved-key="groq"]')).toBeNull()
  expect(document.activeElement).not.toBe(document.body)
})

test('a saved key has the name Roam gives its provider, as in the picker', async () => {
  await settings([], {
    'providers.choices': () => [{ type: 'google', name: 'Google', key: true, signIn: false }],
    'providers.saved': () => [
      { credentialId: 'crd_3', type: 'google', connectorRef: 'connector:google' },
    ],
  })
  expect(document.querySelector('[data-roam-saved-key="google"]')?.textContent).toStartWith(
    'Google'
  )
  expect(text()).not.toContain('Google Gemini')
  expect(button('Copy the Google key')).toBeDefined()
})

test('signing in again is not called replacing a key', async () => {
  await dialog({ type: 'openai-codex', replace: 'p1', signIn: true })
  expect(text()).toContain('Sign in to OpenAI Codex again')
  expect(text()).not.toContain('Replace the')
  clear()
  await dialog({ type: 'groq', replace: 'p1' })
  expect(text()).toContain('Replace the Groq key')
})

const notStarted = async () => ({ on: true, state: 'failed', code: 'offline' }) as const

test('a Roam that did not start is said, not loaded without end', async () => {
  const on = roam()
  await mount(() => <RoamProviderSettings connection={on.connection} host={notStarted} />)
  expect(text()).toContain('Pi Roam isn’t running')
  expect(button('Open Machines')).toBeDefined()
})

const KEY_FILE = '/home/ada/.adea/roam/.default.secrets-key-1f/key'

const vaultRow = () => document.querySelector('[data-roam-vault]')?.textContent

test('keys that can’t be read say so, name the file to put back, and count as no key', async () => {
  const vault = { problem: 'missing', file: KEY_FILE }
  const on = await settings([])
  const emit = async (event: object) => {
    on.watch('providers.watch').handlers.onEvent(event)
    await settle()
  }
  await emit({ providers: [{ ...groq, unreadable: true }], vault })
  expect(vaultRow()).toContain('Saved keys can’t be read')
  expect(vaultRow()).toContain('is missing')
  expect(vaultRow()).toContain(KEY_FILE)
  expect(document.querySelector('[data-roam-provider="groq"]')?.textContent).toContain(
    'Can’t be read'
  )
  expect(text()).not.toContain('until you connect a provider')
  expect(hasUsableRoamKey([{ ...groq, unreadable: true }])).toBe(false)

  await emit({ providers: [groq], vault: { problem: 'unreadable', file: null } })
  expect(vaultRow()).toContain('only your own account')
  expect(vaultRow()).toContain('secrets-key')

  await emit({ providers: [groq], vault: null })
  expect(vaultRow()).toBeUndefined()
  expect(document.querySelector('[data-roam-provider="groq"]')?.textContent).toContain('Connected')
})

test.each([
  ['pi.secrets.key-missing', 'key file is missing'],
  ['pi.secrets.access-denied', 'can’t use its key file'],
])('a key that can’t be saved says why: %s', async (reason, words) => {
  const said = roamProviderErrorText(new RoamError('refused', reason))
  expect(said).toContain(words)
  expect(said).not.toContain('provider did not accept')
})

test('a provider says when it needs the person, and a config file is left alone', async () => {
  await settings([
    { ...groq, method: 'oauth', signInAgain: true },
    { ...groq, provider: 'p4', type: 'mistral', name: 'Mistral', signInAgain: true },
    { ...groq, provider: 'p2', type: 'xai', name: 'xAI', set: false },
    {
      ...groq,
      provider: 'p3',
      type: 'meta',
      name: 'Meta',
      configFile: true,
      can: { replace: false, remove: false },
    },
  ])
  expect(document.querySelector('[data-roam-provider="groq"]')?.textContent).toContain(
    'Sign in again'
  )
  for (const each of ['xai', 'mistral'])
    expect(document.querySelector(`[data-roam-provider="${each}"]`)?.textContent).toContain(
      'Needs a key'
    )
  expect(document.querySelector('[data-roam-provider="meta"]')?.textContent).toContain(
    'config file'
  )
  expect(button('More for Meta')).toBeUndefined()
  expect(button('More for Groq')).toBeDefined()
})

test('nothing is shown while Roam is off or on another device', async () => {
  for (const error of [
    new RoamError('off'),
    new RoamError('forbidden', 'this_computer_only'),
  ] as const) {
    const on = roam()
    await mount(() => <RoamProviderSettings connection={on.connection} />)
    on.watch('providers.watch').handlers.onEnd(error)
    await settle()
    expect(text()).toBe('')
    clear()
  }
})

test('a typed key is sent once and dropped, also when it is refused', async () => {
  let refuse = true
  const on = await dialog(
    { type: 'groq', replace: 'p1' },
    {
      'providers.setKey': () => {
        if (refuse) throw new RoamError('refused', 'more_than_key')
        return { provider: 'p1' }
      },
    }
  )
  await type('#roam-provider-key', ` ${SECRET} `)
  await submit('Connect a provider')
  expect(on.asked('providers.setKey')).toEqual([{ type: 'groq', replace: 'p1', key: SECRET }])
  expect(document.querySelector<HTMLInputElement>('#roam-provider-key')!.value).toBe('')
  expect(on.closed()).toBe(0)
  expect(JSON.stringify(recordedToasts)).toContain('needs more than a key')

  refuse = false
  await submit('Connect a provider')
  expect(on.asked('providers.setKey')).toHaveLength(1)
  await type('#roam-provider-key', SECRET)
  await submit('Connect a provider')
  expect(on.closed()).toBe(1)
  expect(JSON.stringify(recordedToasts)).not.toContain(SECRET)
})

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]:not([hidden])')]

test('a search finds a provider by any part of its name, and drops the one picked before', async () => {
  await dialog({})
  await type('#roam-provider-picker', 'codex')
  expect(options().map((each) => each.textContent?.trim())).toEqual(['OpenAI Codex'])
  options()[0]!.click()
  await settle()
  expect(button('Sign in with browser')).toBeDefined()
  await type('#roam-provider-picker', 'nobody')
  expect(options()).toEqual([])
  expect(text()).toContain('No provider matches.')
  expect(button('Sign in with browser')).toBeUndefined()
})

test('a sign-in opens the page the person chose to open, and finishes by itself', async () => {
  const on = await dialog({ type: 'openai-codex' })
  expect(document.querySelector('#roam-provider-key')).toBeNull()
  button('Sign in with browser')!.click()
  await settle()
  const { input, handlers } = on.watch('providers.signIn')
  expect(input).toEqual({ type: 'openai-codex' })
  const step = { state: 'working', attempt: 'a1', url: null, code: null, prompt: null }
  handlers.onEvent(step)
  await settle()
  expect(button('Open sign-in page')).toBeUndefined()
  handlers.onEvent({ ...step, url: 'https://provider.example/in', code: 'ABCD-1234' })
  await settle()
  expect(button('Open sign-in page')!.getAttribute('href')).toBe('https://provider.example/in')
  expect(document.querySelector<HTMLInputElement>('input[readonly]')!.value).toBe('ABCD-1234')
  handlers.onEvent({ state: 'signed_in', provider: 'p9' })
  await settle()
  expect(on.closed()).toBe(1)
  clear()
  expect(on.asked('providers.cancelSignIn')).toEqual([])
})

test('a sign-in page that is not a web address is not offered, and ends the attempt', async () => {
  const on = await dialog({ type: 'openai-codex' })
  button('Sign in with browser')!.click()
  await settle()
  const watch = on.watch('providers.signIn')
  const step = { state: 'working', attempt: 'a1', code: null, prompt: null }
  watch.handlers.onEvent({ ...step, url: 'app-link:open' })
  await settle()
  expect(button('Open sign-in page')).toBeUndefined()
  expect(text()).toContain('isn’t secure')
  expect(on.asked('providers.cancelSignIn')).toEqual([{ attempt: 'a1' }])
  expect(watch.stopped).toBe(true)
})

test('a question may be left empty where that is an answer', async () => {
  const on = await dialog({ type: 'openai-codex' })
  button('Sign in with browser')!.click()
  await settle()
  on.watch('providers.signIn').handlers.onEvent({
    state: 'working',
    attempt: 'a1',
    url: null,
    code: null,
    prompt: { prompt: 'q1', type: 'text', ask: 'enterpriseAddress', options: [] },
  })
  await settle()
  expect(text()).toContain('Company address')
  await submit('Sign in')
  expect(on.asked('providers.answerSignIn')).toEqual([{ prompt: 'q1', value: '' }])
})

test('an abandoned sign-in is ended in Roam, and a failed one can be tried again', async () => {
  const on = await dialog({ type: 'openai-codex' })
  button('Sign in with browser')!.click()
  await settle()
  const first = on.watch('providers.signIn')
  first.handlers.onEvent({ state: 'working', attempt: 'a1', url: null, code: null, prompt: null })
  first.handlers.onEnd(new RoamError('refused', 'portTaken'))
  await settle()
  expect(text()).toContain('Another app is using the address')
  button('Try again')!.click()
  await settle()
  const second = on.watch('providers.signIn')
  expect(second).not.toBe(first)
  second.handlers.onEvent({ state: 'working', attempt: 'a2', url: null, code: null, prompt: null })
  await settle()
  button('Back')!.click()
  await settle()
  expect(on.asked('providers.cancelSignIn')).toEqual([{ attempt: 'a2' }])
  expect(second.stopped).toBe(true)
})

test('a sign-in left before Roam answered is ended as soon as it does', async () => {
  const on = await dialog({ type: 'openai-codex' })
  button('Sign in with browser')!.click()
  await settle()
  const left = on.watch('providers.signIn')
  button('Back')!.click()
  await settle()
  expect(on.asked('providers.cancelSignIn')).toEqual([])
  if (!left.stopped)
    left.handlers.onEvent({ state: 'working', attempt: 'a1', url: null, code: null, prompt: null })
  await settle()
  expect(on.asked('providers.cancelSignIn')).toEqual([{ attempt: 'a1' }])
  expect(left.stopped).toBe(true)
  expect(on.closed()).toBe(0)
})

test('only a key that works now lets a chat run on Roam, and no answer counts as none', async () => {
  const ask = async (providers: object[], wanted?: string) => {
    const on = roam()
    const answer = askUsableRoamKey(on.connection, wanted)
    on.watch('providers.watch').handlers.onEvent({ providers })
    const usable = await answer
    await settle()
    expect(on.watch('providers.watch').stopped).toBe(true)
    return usable
  }
  expect(await ask([groq])).toBe(true)
  expect(await ask([groq], 'groq')).toBe(true)
  expect(await ask([groq], 'openai')).toBe(false)
  expect(await ask([])).toBe(false)
  expect(await ask([{ ...groq, set: false }])).toBe(false)
  expect(await ask([{ ...groq, signInAgain: true }])).toBe(false)

  const ended = roam()
  const answer = askUsableRoamKey(ended.connection)
  ended.watch('providers.watch').handlers.onEnd(new RoamError('off'))
  expect(await answer).toBe(false)
  expect(await askUsableRoamKey(roam().connection, undefined, 1)).toBe(false)
})

test('without a usable key Settings says that chats stay where they are', async () => {
  const on = await settings([{ ...groq, signInAgain: true }])
  expect(text()).toContain('Your chats keep running without Pi Roam')
  expect(text()).toContain('no Copy button')
  on.watch('providers.watch').handlers.onEvent({ providers: [groq] })
  await settle()
  expect(text()).not.toContain('Your chats keep running without Pi Roam')
})

test('without a saved key nothing is said about copying one', async () => {
  await settings([], { 'providers.saved': () => [] })
  expect(text()).toContain('Your chats keep running without Pi Roam')
  expect(text()).not.toContain('Copy')
})

const usableAt = async (state: string) => {
  const on = roam({ 'spend.state': () => ({ state }) })
  const answer = askUsableRoamKey(on.connection, 'groq')
  on.watch('providers.watch').handlers.onEvent({ providers: [] })
  return answer
}

test('at the spend cap a missing provider is not a missing key', async () => {
  expect(await usableAt('reached')).toBe(true)
  expect(await usableAt('open')).toBe(false)
  expect(await usableAt('counting')).toBe(false)

  const on = await settings([])
  expect(button('Copy the Groq key')).toBeDefined()
  const spent = { spentUsd: 51, capUsd: 50, unpricedTokens: 0 }
  on.watch('spend.watch').handlers.onEvent({ ...spent, state: 'reached' })
  await settle()
  expect(text()).toContain('$51.00 of the $50.00')
  expect(text()).not.toContain('Your chats keep running without Pi Roam')
  expect(button('Copy the Groq key')).toBeUndefined()
  window.location.hash = ''
  button('Raise the spend cap')!.click()
  expect(window.location.hash).toBe('#settings/machine-octy')
  on.watch('spend.watch').handlers.onEvent({ ...spent, capUsd: 100, state: 'open' })
  await settle()
  expect(text()).not.toContain('Spend cap reached')
})
