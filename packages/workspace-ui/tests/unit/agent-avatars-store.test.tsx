// Agent image storage and rendering: local-only validation, newest-last cap, per-Agent signal
// granularity, exact DOM/a11y attributes, and image failure retry.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush, For } = await import('solid-js')
const {
  AGENT_AVATARS_STORAGE_KEY,
  AgentAvatarMark,
  agentAvatarSrc,
  externalAgentIcon,
  externalAgentMarkProvider,
  normalizeAgentAvatars,
  readAgentAvatars,
  setAgentAvatar,
  uploadedAgentAvatar,
  writeAgentAvatars,
} = await import('../../src/agent-avatars')

const disposers: Array<() => void> = []
const touched = new Set<string>()
const remember = (agentId: string, photo: string) => {
  touched.add(agentId)
  return setAgentAvatar(agentId, photo)
}

// Clear stored and in-memory uploads left behind by tests that share this module registry.
for (const agentId of Object.keys(readAgentAvatars())) setAgentAvatar(agentId, '')
localStorage.removeItem(AGENT_AVATARS_STORAGE_KEY)
flush()

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  for (const agentId of touched) setAgentAvatar(agentId, '')
  touched.clear()
  flush()
})
afterAll(async () => {
  const leftovers = Object.keys(readAgentAvatars())
  for (const agentId of leftovers) setAgentAvatar(agentId, '')
  localStorage.removeItem(AGENT_AVATARS_STORAGE_KEY)
  flush()
  await GlobalRegistrator.unregister()
})

const PHOTO_A = 'data:image/webp;base64,UklGRg=='
const PHOTO_B = 'data:image/png;base64,UklGRw=='
const VALID_PHOTO = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/
const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/
const PHOTO_MAX = 350_000

/** The storage update this implementation replaces, used as the equivalence oracle. */
function referenceNormalize(value: Record<string, unknown>) {
  const kept: Record<string, string> = {}
  for (const [agentId, photo] of Object.entries(value).slice(-200))
    if (
      VALID_ID.test(agentId) &&
      typeof photo === 'string' &&
      photo.length <= PHOTO_MAX &&
      VALID_PHOTO.test(photo)
    )
      kept[agentId] = photo
  return kept
}

function referenceSet(current: Record<string, string>, agentId: string, photo: string) {
  const next: Record<string, string> = { ...current }
  delete next[agentId]
  if (photo) next[agentId] = photo
  return referenceNormalize(next)
}

function mount(element: () => unknown) {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => element() as never, root)
  flush()
  disposers.push(() => {
    dispose()
    root.remove()
  })
  return root
}

describe('Agent avatar store and rendering', () => {
  test('changing one Agent image recomputes and updates only that row, keeping DOM and focus', () => {
    const ids = ['alpha', 'beta', 'gamma']
    const computations: Record<string, number> = { alpha: 0, beta: 0, gamma: 0 }
    const Probe = (props: { id: string }) => {
      const src = () => {
        computations[props.id] = (computations[props.id] ?? 0) + 1
        return agentAvatarSrc({ id: props.id })
      }
      return (
        <div data-probe={props.id}>
          <AgentAvatarMark src={src()} class="size-4" />
        </div>
      )
    }
    const root = mount(() => <For each={ids}>{(id) => <Probe id={id} />}</For>)
    const guard = document.createElement('div')
    guard.tabIndex = 0
    root.append(guard)
    guard.focus()
    const rows = ids.map((id) => root.querySelector(`[data-probe="${id}"]`)!)
    const alphaImg = rows[0]!.querySelector('img')
    for (const id of ids) computations[id] = 0

    remember('beta', PHOTO_A)
    flush()
    expect(computations).toEqual({ alpha: 0, beta: 1, gamma: 0 })
    expect(root.querySelector('[data-probe="alpha"]')).toBe(rows[0])
    expect(root.querySelector('[data-probe="gamma"]')).toBe(rows[2])
    expect(rows[1]!.querySelector('img')?.getAttribute('src')).toBe(PHOTO_A)
    expect(rows[0]!.querySelector('img')).toBe(alphaImg)
    expect(document.activeElement).toBe(guard)

    const betaImg = rows[1]!.querySelector('img')!
    for (const id of ids) computations[id] = 0
    remember('beta', PHOTO_B)
    flush()
    expect(computations).toEqual({ alpha: 0, beta: 1, gamma: 0 })
    expect(rows[1]!.querySelector('img')).toBe(betaImg)
    expect(betaImg.getAttribute('src')).toBe(PHOTO_B)
    expect(document.activeElement).toBe(guard)

    for (const id of ids) computations[id] = 0
    remember('beta', '')
    flush()
    expect(computations).toEqual({ alpha: 0, beta: 1, gamma: 0 })
    expect(rows[1]!.querySelector('img')).toBeNull()
    expect(rows[1]!.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    expect(document.activeElement).toBe(guard)
    remember('alpha', '')
    remember('gamma', '')
  })

  test('the mark keeps exact image, external-mark and bot DOM/a11y attributes and retries new images', () => {
    const [src, setSrc] = createSignal<string | undefined>(PHOTO_A)
    const root = mount(() => (
      <>
        <AgentAvatarMark src={src()} class="size-5" />
        <AgentAvatarMark src="/third-party/grok-bot-avatar.svg" class="size-5" />
        <AgentAvatarMark class="size-5" />
      </>
    ))
    const image = root.querySelector('img[data-agent-avatar]')!
    expect(image.getAttribute('src')).toBe(PHOTO_A)
    expect(image.getAttribute('alt')).toBe('')
    expect(image.getAttribute('decoding')).toBe('async')
    expect(image.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(image.getAttribute('class')).toBe('rounded-full object-cover size-5')

    const mark = root.querySelector<HTMLElement>('[data-external-agent-mark]')!
    expect(mark.getAttribute('data-external-agent-mark')).toBe('grok_bot')
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(mark.getAttribute('data-agent-avatar')).toBe('')
    expect(mark.getAttribute('class')).toBe('inline-block shrink-0 bg-foreground size-5')

    const bots = root.querySelectorAll('svg[aria-hidden="true"]')
    expect(bots.length).toBe(1)
    expect(bots[0]!.getAttribute('class')).toContain('lucide-bot')
    expect(bots[0]!.getAttribute('class')).toContain('size-5')

    image.dispatchEvent(new Event('error'))
    flush()
    expect(root.querySelector('img[data-agent-avatar]')).toBeNull()
    expect(root.querySelectorAll('svg[aria-hidden="true"]').length).toBe(2)

    setSrc(PHOTO_B)
    flush()
    const retried = root.querySelector('img[data-agent-avatar]')!
    expect(retried.getAttribute('src')).toBe(PHOTO_B)
    expect(root.querySelectorAll('svg[aria-hidden="true"]').length).toBe(1)
  })

  test('external icons and marks map only the built-in provider assets and ignore prototype keys', () => {
    expect(externalAgentMarkProvider('/third-party/grok-bot-avatar.svg')).toBe('grok_bot')
    expect(externalAgentMarkProvider('/third-party/grok-bot-mark.svg')).toBe('grok_bot')
    expect(externalAgentMarkProvider('/third-party/openai-dot-avatar.svg')).toBe('openai_dot')
    expect(externalAgentMarkProvider('/third-party/openai-dot-mark.svg')).toBe('openai_dot')
    expect(externalAgentMarkProvider('/third-party/other.svg')).toBeUndefined()
    expect(externalAgentMarkProvider('__proto__')).toBeUndefined()
    expect(externalAgentMarkProvider('constructor')).toBeUndefined()
    expect(externalAgentIcon({ external: { provider: 'grok_bot' } })).toBe(
      '/third-party/grok-bot-avatar.svg'
    )
    expect(externalAgentIcon({ external: { provider: 'openai_dot' } })).toBe(
      '/third-party/openai-dot-avatar.svg'
    )
    expect(externalAgentIcon({ external: { provider: '__proto__' as never } })).toBeUndefined()
    expect(externalAgentIcon(undefined)).toBeUndefined()
    expect(uploadedAgentAvatar('toString')).toBe('')
    expect(agentAvatarSrc({ id: 'toString' })).toBeUndefined()
  })

  test('invalid storage and failed writes stay local and private', () => {
    expect(
      normalizeAgentAvatars({
        good: PHOTO_A,
        remote: 'https://example.test/avatar.png',
        'bad id!': PHOTO_A,
        script: 'data:text/html;base64,AAAA',
        huge: `data:image/png;base64,${'A'.repeat(PHOTO_MAX)}`,
      })
    ).toEqual({ good: PHOTO_A })
    expect(readAgentAvatars({ getItem: () => '{not json' } as never)).toEqual({})
    const refusing = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {
        throw new Error('private mode')
      },
    }
    expect(writeAgentAvatars({ agent: PHOTO_A }, refusing)).toBe(false)
    expect(writeAgentAvatars({}, refusing)).toBe(false)
    const memory = new Map<string, string>()
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    }
    expect(writeAgentAvatars({ agent: PHOTO_A }, storage)).toBe(true)
    expect(readAgentAvatars(storage)).toEqual({ agent: PHOTO_A })
    expect(writeAgentAvatars({}, storage)).toBe(true)
    expect(memory.has(AGENT_AVATARS_STORAGE_KEY)).toBe(false)
  })

  test('every setAgentAvatar update matches the newest-last capped normalization reference', () => {
    expect(readAgentAvatars()).toEqual({})
    const tracked = ['agent-1', '1', 'toString', '__proto__', 'agent-199']
    for (const id of tracked) expect(uploadedAgentAvatar(id)).toBe('')
    const photos = [
      PHOTO_A,
      PHOTO_B,
      '',
      'https://example.test/remote.png',
      'data:text/html;base64,AAAA',
    ]
    const specialIds = ['agent-1', '1', '10', '__proto__', 'toString', 'bad id!', 'x'.repeat(129)]
    let expected: Record<string, string> = {}
    for (let step = 0; step < 230; step += 1) {
      const id =
        step % 19 === 0 ? specialIds[(step / 19) % specialIds.length]! : `agent-${step % 214}`
      const photo = photos[step % photos.length]!
      expected = referenceSet(expected, id, photo)
      const stored = remember(id, photo)
      expect(stored).toBe(true)
      flush()
      const actual = readAgentAvatars()
      expect(actual).toEqual(expected)
      expect(Object.keys(actual)).toEqual(Object.keys(expected))
      for (const trackedId of tracked)
        expect(uploadedAgentAvatar(trackedId)).toBe(
          Object.hasOwn(expected, trackedId) ? expected[trackedId]! : ''
        )
    }
    expect(Object.keys(expected).length).toBeLessThanOrEqual(200)
  })
})
