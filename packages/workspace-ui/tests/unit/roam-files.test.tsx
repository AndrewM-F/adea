import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { RoamFilesPane } = await import('../../src/roam/files-pane')
const { RoamMentionList, createRoamMentionPicker } = await import('../../src/roam/mention-picker')
const { fakeRoam, settle } = await import('./roam-files-fake')
const { forgetRoamLeft } = await import('../../src/roam/left')
type FilesOps = import('@adea-ai/types/roam/files').RoamFilesOps
type MentionsOps = import('@adea-ai/types/roam/mentions').RoamMentionsOps
type Machine = import('@adea-ai/types/roam/files').RoamMachine
type Reach = import('@adea-ai/types/roam/files').RoamReach

let dispose: (() => void) | undefined
afterEach(() => {
  forgetRoamLeft()
  clearRecordedToasts()
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const text = () => document.body.textContent ?? ''
const press = async (name: string) => {
  const button = document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)
  if (!button) throw new Error(`No control named ${name}`)
  button.click()
  await settle()
}
const row = async (name: string) => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>('[data-roam-files] li button'),
  ].find((each) => each.textContent?.includes(name))
  if (!found) throw new Error(`No row named ${name}: ${text()}`)
  found.click()
  await settle()
}

const DESK: Machine = {
  machine: 'desk',
  name: 'Desk',
  access: 'use',
  agentsWork: true,
  status: 'ready',
}
const OWNER: Reach = { home: '/home/sam', access: 'use', folders: [] }
const READER: Reach = { home: null, access: 'read', folders: ['/work/app', '/uploads'] }
const entry = (path: string, kind: 'file' | 'directory' | 'symlink' = 'file', size = 12) => ({
  name: path.slice(path.lastIndexOf('/') + 1),
  path,
  kind,
  size,
  modified: 1,
})

type World = {
  machines?: readonly Machine[]
  reach?: Reach
  folders?: Record<string, readonly ReturnType<typeof entry>[] | 'failed'>
  files?: Record<string, string | 'download'>
  links?: Record<string, ReturnType<typeof entry> | 'failed'>
  upload?: (input: any) => unknown
  why?: 'unavailable'
  found?: readonly []
}

function mount(world: World, onMention?: (part: unknown) => void, runs?: () => number) {
  const { machines = [DESK], reach = OWNER, folders = {}, files = {}, links = {}, found } = world
  const fake = fakeRoam<FilesOps>(
    {
      'files.read': ({ path }) => {
        const content = files[path]
        if (content === undefined) throw new RoamError('not_found')
        return content === 'download'
          ? { kind: 'download', size: 9 }
          : { kind: 'text', text: content, size: content.length }
      },
      'files.search': ({ query }) => ({
        files: found ?? [{ path: `src/${query}.ts`, kind: 'file' }],
        partial: !found,
      }),
      'files.upload': (input) => world.upload?.(input),
      'files.uploadChunk': () => ({ sent: 1 }),
      'files.uploadFinish': () => ({ kind: 'saved', path: '/x', size: 1 }),
      'files.uploadCancel': () => ({ cancelled: true }),
    },
    ({ op, input, handlers }) => {
      if (op === 'files.machines') handlers.onEvent(machines)
      else if (op === 'files.reach') handlers.onEvent(reach)
      else if (op === 'files.list') {
        const entries = folders[input.path] ?? 'failed'
        handlers.onEvent({ kind: 'reading' })
        handlers.onEvent(
          entries === 'failed'
            ? { kind: 'failed', why: world.why ?? 'not_found' }
            : { kind: 'read', total: entries.length, entries: entries.slice(0, input.limit) }
        )
      } else if (op === 'files.shown') {
        const link = links[input.path]
        handlers.onEvent(
          link === 'failed'
            ? { kind: 'failed', why: 'forbidden' }
            : { kind: 'found', entry: link ?? entry(input.path) }
        )
      }
    }
  )
  dispose = render(
    () => (
      <RoamFilesPane
        roam={fake.roam}
        workspace="session-1"
        runs={runs?.()}
        {...(onMention ? { onMention } : {})}
      />
    ),
    document.body
  )
  return fake
}

test('an owner browses from home, opens a folder and goes back up', async () => {
  const fake = mount({
    folders: {
      '/home/sam': [entry('/home/sam/src', 'directory'), entry('/home/sam/a.txt')],
      '/home/sam/src': [entry('/home/sam/src/app.ts')],
    },
  })
  await settle()
  expect(text()).toContain('a.txt')
  await row('src')
  expect(text()).toContain('app.ts')
  expect(text()).not.toContain('a.txt')
  expect(fake.live('files.list')).toHaveLength(1)
  await press('Up one folder')
  expect(text()).toContain('a.txt')
  expect(fake.watches.every(({ input }) => input.workspace === 'session-1')).toBe(true)
})

test('a reader starts in their folder, cannot go above it, and is offered no upload', async () => {
  const fake = mount({
    reach: READER,
    folders: { '/work/app': [entry('/work/app/readme.md')], '/uploads': [] },
  })
  await settle()
  expect(text()).toContain('readme.md')
  expect(document.querySelector('[aria-label="Upload files here"]')).toBeNull()
  await press('Up one folder')
  expect(text()).toContain('Folders')
  expect(text()).toContain('uploads')
  const up = document.querySelector('[aria-label="Up one folder"]')!
  expect(up.hasAttribute('disabled') || up.getAttribute('aria-disabled') === 'true').toBe(true)
  await row('uploads')
  expect(text()).toContain('Empty folder')
  expect(
    fake.watches.filter(({ op }) => op === 'files.list').map(({ input }) => input.path)
  ).toEqual(['/work/app', '/uploads'])
})

test('a refused folder says so and is never shown as empty', async () => {
  mount({ folders: { '/home/sam': 'failed' } })
  await settle()
  expect(text()).toContain('This folder cannot be read')
  expect(text()).not.toContain('Empty folder')
})

test('a machine that stops answering is named, and the folder and the file are read again on request', async () => {
  const folders: World['folders'] = { '/home/sam': 'failed' }
  const files: World['files'] = {}
  mount({ folders, files, why: 'unavailable' })
  await settle()
  expect(text()).toContain('Desk did not answer.')
  const again = async () => {
    const button = [...document.querySelectorAll('button')].find(
      (each) => each.textContent?.trim() === 'Try again'
    )
    button!.click()
    await settle()
  }
  folders['/home/sam'] = [entry('/home/sam/a.txt')]
  await again()
  await row('a.txt')
  expect(text()).toContain('This file or folder is not there.')
  await press('Back to the folder')

  Object.defineProperty(files, '/home/sam/a.txt', {
    configurable: true,
    get() {
      throw new RoamError('unavailable')
    },
  })
  await row('a.txt')
  expect(text()).toContain('The machine did not answer. Try again.')
  Object.defineProperty(files, '/home/sam/a.txt', { value: 'back again' })
  await again()
  expect(text()).toContain('back again')
})

test('the folder and the open file are read again when a run ends', async () => {
  const files = { '/home/sam/a.txt': 'before' }
  const [runs, setRuns] = createSignal(0)
  const fake = mount(
    { folders: { '/home/sam': [entry('/home/sam/a.txt')] }, files },
    undefined,
    runs
  )
  await settle()
  const asked = (op: string) => fake.watches.filter((each) => each.op === op && each.input.refresh)
  expect(asked('files.list')).toHaveLength(0)
  setRuns(1)
  await settle()
  expect(asked('files.list')).toHaveLength(1)
  expect(asked('files.shown')).toHaveLength(0)

  await row('a.txt')
  expect(text()).toContain('before')
  expect(asked('files.shown')).toHaveLength(0)
  setRuns(2)
  await settle()
  expect(asked('files.shown').map(({ input }) => input.path)).toEqual(['/home/sam/a.txt'])
  // Nothing about the file changed, so it stays as it is.
  expect(fake.made.filter(({ op }) => op === 'files.read')).toHaveLength(1)
})

test('an offline machine is asked for nothing', async () => {
  const fake = mount({ machines: [{ ...DESK, status: 'unavailable' }] })
  await settle()
  expect(text()).toContain('Desk is offline')
  expect(fake.watches.map(({ op }) => op)).toEqual(['files.machines'])
})

test('access that ends takes the open file and the listing off the screen', async () => {
  const fake = mount({
    reach: READER,
    folders: { '/work/app': [entry('/work/app/plan.txt')] },
    files: { '/work/app/plan.txt': 'private plan' },
  })
  await settle()
  await row('plan.txt')
  expect(text()).toContain('private plan')
  fake.end('files.reach', new RoamError('forbidden'))
  await settle()
  expect(text()).not.toContain('private plan')
  expect(text()).not.toContain('plan.txt')
  expect(text()).toContain('Files are not available')
  expect(text()).toContain('You no longer have access to these files.')
  expect(fake.live('files.shown')).toEqual([])
})

test('a file whose own access ends is dropped while the folder stays', async () => {
  const fake = mount({
    folders: { '/home/sam': [entry('/home/sam/plan.txt')] },
    files: { '/home/sam/plan.txt': 'private plan' },
  })
  await settle()
  await row('plan.txt')
  fake.end('files.shown', new RoamError('forbidden'))
  await settle()
  expect(text()).not.toContain('private plan')
  expect(text()).toContain('You do not have access to this file or folder.')
})

const clean = () => {
  const view = document.querySelector('[data-roam-file]')!
  expect(view.querySelector('script, iframe, img[src="x"], [onerror]')).toBeNull()
  expect((window as { pwned?: number }).pwned).toBeUndefined()
}

test('a file never becomes HTML, as Markdown or as source', async () => {
  const evil = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>\n\n# Title\n'
  mount({
    folders: { '/home/sam': [entry('/home/sam/evil.md'), entry('/home/sam/evil.html')] },
    files: { '/home/sam/evil.md': evil, '/home/sam/evil.html': evil },
  })
  await settle()
  await row('evil.md')
  expect(document.querySelector('[data-preview-kind="markdown"]')).not.toBeNull()
  clean()
  await press('Show the source')
  expect(text()).toContain('onerror')
  clean()
  await press('Back to the folder')
  await row('evil.html')
  expect(document.querySelector('[data-preview-kind]')).toBeNull()
  expect(text()).toContain('onerror')
  clean()
})

test('a link opens what it leads to, and one that leads outside is refused', async () => {
  mount({
    folders: {
      '/home/sam': [entry('/home/sam/good', 'symlink'), entry('/home/sam/out', 'symlink')],
    },
    links: { '/home/sam/good': entry('/home/sam/real.txt'), '/home/sam/out': 'failed' },
    files: { '/home/sam/real.txt': 'the real text' },
  })
  await settle()
  await row('out')
  expect(recordedTitles()).toEqual(['This link leads to something you cannot open.'])
  expect(document.querySelector('[data-roam-file]')).toBeNull()
  await row('good')
  expect(text()).toContain('the real text')
})

test('a name that is taken is replaced only after the person says so', async () => {
  const asked: any[] = []
  mount({
    folders: { '/home/sam': [entry('/home/sam/a.txt')] },
    upload: (input) => {
      asked.push(input)
      if (!input.replace) throw new RoamError('conflict')
      return { upload: 'u1', path: '/home/sam/a.txt', chunk: 100 }
    },
  })
  await settle()
  const input = document.querySelector<HTMLInputElement>('[aria-label="Files to upload"]')!
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.txt')], configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(asked).toEqual([
    { workspace: 'session-1', machine: 'desk', folder: '/home/sam', name: 'a.txt', size: 1 },
  ])
  expect(text()).toContain('Replace this file?')
  const replace = [...document.querySelectorAll('button')].find(
    (each) => each.textContent?.trim() === 'Replace'
  )!
  replace.click()
  await settle()
  expect(asked[1]).toMatchObject({ name: 'a.txt', replace: true })
})

test('one name that is taken, or one file that fails, does not drop the files after it', async () => {
  const asked: string[] = []
  mount({
    folders: { '/home/sam': [entry('/home/sam/a.txt')] },
    upload: ({ name, replace }) => {
      asked.push(replace ? `${name} replaced` : name)
      if (name === 'big.bin') throw new RoamError('too_large')
      if (name.startsWith('taken') && !replace) throw new RoamError('conflict')
      return { upload: 'u1', path: `/home/sam/${name}`, chunk: 100 }
    },
  })
  await settle()
  const input = document.querySelector<HTMLInputElement>('[aria-label="Files to upload"]')!
  const names = ['taken1.txt', 'big.bin', 'taken2.txt', 'last.txt']
  const files = names.map((name) => new File(['x'], name))
  Object.defineProperty(input, 'files', { value: files, configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  const answer = async (label: string) => {
    const found = [...document.querySelectorAll('button')].find(
      (each) => each.textContent?.trim() === label
    )
    if (!found) throw new Error(`Nothing asks to ${label}`)
    found.click()
    await settle()
  }
  await answer('Replace')
  await answer('Keep the old file')
  expect(asked).toEqual(['taken1.txt', 'taken1.txt replaced', 'big.bin', 'taken2.txt', 'last.txt'])
  expect(recordedTitles().join()).toContain('big.bin: This file is too large.')
})

test('a machine whose access ended does not speak for the next one', async () => {
  const away: Machine = { ...DESK, machine: 'lab', name: 'Lab' }
  const fake = fakeRoam<FilesOps>({}, ({ op, input, handlers }) => {
    if (op === 'files.machines') handlers.onEvent([DESK, away])
    if (op === 'files.reach' && input.machine === 'desk') handlers.onEvent(OWNER)
  })
  const [machine, setMachine] = createSignal('desk')
  dispose = render(
    () => <RoamFilesPane roam={fake.roam} workspace="session-1" machine={machine()} />,
    document.body
  )
  await settle()
  fake.end('files.reach', new RoamError('forbidden'))
  await settle()
  expect(text()).toContain('You no longer have access to these files.')
  setMachine('lab')
  await settle()
  expect(text()).not.toContain('You no longer have access to these files.')
})

test('finding a file asks once for the last text and says when matches may be missing', async () => {
  const fake = mount({ folders: { '/home/sam': [] } })
  await settle()
  const field = document.querySelector<HTMLInputElement>('[aria-label="Find a file"]')!
  for (const value of ['a', 'ap', 'app']) {
    field.value = value
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle()
  }
  await settle(250)
  expect(fake.made.map(({ op, input }) => [op, input.query])).toEqual([['files.search', 'app']])
  expect(text()).toContain('src/app.ts')
  expect(text()).toContain('some matches may be missing')
})

test('a search that finds nothing says so to a screen reader', async () => {
  mount({ folders: { '/home/sam': [] }, found: [] })
  await settle()
  const field = document.querySelector<HTMLInputElement>('[aria-label="Find a file"]')!
  field.value = 'nothing'
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle(250)
  expect(document.querySelector('[role="status"]')?.textContent).toContain('No matches')
})

const FILE = {
  kind: 'mention',
  type: 'pi.files.file',
  subject: { machine: 'desk', path: '/a/app.ts' },
  label: 'app.ts',
} as const
const PERSON = {
  kind: 'mention',
  type: 'pi.party',
  subject: { kind: 'person', person: 'p1' },
  label: 'Vera',
} as const

function mentions(search: (input: any) => unknown) {
  const [query, setQuery] = createSignal<string | undefined>()
  const picked: unknown[] = []
  const fake = fakeRoam<MentionsOps>({ 'mentions.search': search })
  let picker!: ReturnType<typeof createRoamMentionPicker>
  dispose = render(() => {
    picker = createRoamMentionPicker({
      roam: fake.roam,
      query,
      workspace: () => 'session-1',
      location: () => ({ machine: 'desk', folder: '/a' }),
      onPick: (part) => picked.push(part),
    })
    return <RoamMentionList picker={picker} />
  }, document.body)
  const key = async (name: string) => {
    const used = picker.onKeyDown(new KeyboardEvent('keydown', { key: name, cancelable: true }))
    await settle()
    return used
  }
  return { ...fake, picker, picked, setQuery, key }
}

test('mentions: the keys move and pick across groups, and the part goes out unchanged', async () => {
  const list = mentions(() => ({
    suggestions: [
      { group: 'files', part: FILE, score: 5 },
      { group: 'people', part: PERSON, score: 1 },
    ],
    failed: ['sessions'],
  }))
  await settle()
  expect(await list.key('Enter')).toBe(false)
  list.setQuery('a')
  await settle(200)
  expect(list.made[0]!.input).toEqual({
    workspace: 'session-1',
    query: 'a',
    location: { machine: 'desk', folder: '/a' },
  })
  expect(text()).toContain('Could not read: Sessions')
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(2)
  expect(document.getElementById(list.picker.activeId()!)?.textContent).toContain('Vera')
  expect(await list.key('ArrowDown')).toBe(true)
  expect(await list.key('Enter')).toBe(true)
  expect(list.picked).toEqual([FILE])
  expect(list.picker.open()).toBe(false)
  expect(await list.key('Enter')).toBe(false)
})

test('mentions: Enter is never taken for an answer to an older query', async () => {
  const answers: ((value: unknown) => void)[] = []
  const list = mentions(() => new Promise((resolve) => answers.push(resolve)))
  await settle()
  list.setQuery('v')
  await settle(200)
  answers[0]!({ suggestions: [{ group: 'people', part: PERSON, score: 1 }], failed: [] })
  await settle()
  list.setQuery('vx')
  await settle()
  expect(await list.key('Enter')).toBe(false)
  expect(list.picked).toEqual([])
  await settle(200)
  answers[1]!({ suggestions: [], failed: [] })
  await settle()
  expect(list.picker.open()).toBe(false)
})

test('mentions: Escape closes the list until the next mention', async () => {
  const list = mentions(() => ({
    suggestions: [{ group: 'people', part: PERSON, score: 1 }],
    failed: [],
  }))
  await settle()
  list.setQuery('v')
  await settle(200)
  expect(await list.key('Escape')).toBe(true)
  expect(list.picker.open()).toBe(false)
  list.setQuery(undefined)
  await settle()
  list.setQuery('v')
  await settle(200)
  expect(list.picker.open()).toBe(true)
})

test('the folder and the open file are there again after another session was shown', async () => {
  const world: World = {
    folders: {
      '/home/sam': [entry('/home/sam/src', 'directory')],
      '/home/sam/src': [entry('/home/sam/src/a.txt'), entry('/home/sam/src/b.txt')],
    },
    files: { '/home/sam/src/a.txt': 'hello' },
  }
  mount(world)
  await settle()
  await row('src')
  await row('a.txt')
  dispose?.()
  document.body.innerHTML = ''
  mount(world)
  await settle()
  expect(text()).toContain('hello')
  await press('Back to the folder')
  expect(text()).toContain('b.txt')

  // Access that changed meanwhile wins.
  await row('a.txt')
  dispose?.()
  document.body.innerHTML = ''
  mount({ ...world, reach: READER })
  await settle()
  expect(text()).not.toContain('hello')
})

const focusRow = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-roam-files] li button')]
    .find((each) => each.textContent?.includes(name))!
    .focus()

test('the keyboard goes along into a folder, into a file and back to the list', async () => {
  mount({
    folders: {
      '/home/sam': [entry('/home/sam/src', 'directory'), entry('/home/sam/a.txt')],
      '/home/sam/src': [entry('/home/sam/src/app.ts'), entry('/home/sam/src/b.ts')],
    },
    files: { '/home/sam/src/app.ts': 'export {}' },
  })
  await settle()
  focusRow('src')
  await row('src')
  expect(document.activeElement?.textContent).toContain('app.ts')
  await row('app.ts')
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Back to the folder')
  await press('Back to the folder')
  expect(document.querySelector('[data-roam-files]')!.contains(document.activeElement)).toBe(true)
})
