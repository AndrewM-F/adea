import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { createRoamAttachments } = await import('../../src/roam/attachments')
const { RoamAttachmentRow } = await import('../../src/roam/attachment-row')
const { readFile } = await import('../../src/roam/file-transfer')
const { fakeRoam, settle } = await import('./roam-files-fake')
type FilesOps = import('@adea-ai/types/roam/files').RoamFilesOps

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const HERE = { workspace: 'session-1', machine: 'machine-1' }
const file = (name: string, text: string, type = '') => new File([text], name, { type })

/** A machine that keeps what was uploaded. */
function uploads(
  refuse: (name: string) => boolean = () => false,
  arrives: () => Promise<void> = settle
) {
  const open = new Map<string, { name: string; machine: string; data: string }>()
  const landed = new Map<string, string>()
  const asked = new Map<string, number>()
  let ids = 0
  let most = 0
  const fake = fakeRoam<FilesOps>({
    'files.attach': ({ name, machine }) => {
      const upload = `u${++ids}`
      open.set(upload, { name, machine, data: '' })
      most = Math.max(most, open.size)
      return { upload, path: `/uploads/${upload}-${name}`, chunk: 4 }
    },
    'files.uploadChunk': async ({ upload, offset, data }) => {
      await arrives()
      const at = open.get(upload)!
      if (refuse(at.name)) throw new RoamError('unavailable')
      expect(offset).toBe(at.data.length)
      at.data += atob(data)
      return { sent: at.data.length }
    },
    'files.uploadFinish': ({ upload }) => {
      const at = open.get(upload)!
      // A slow machine: the first two answers say that the file is still landing.
      if ((asked.get(upload) ?? 0) < 2) {
        asked.set(upload, (asked.get(upload) ?? 0) + 1)
        return { kind: 'saving' }
      }
      open.delete(upload)
      const path = `/uploads/${upload}-${at.name}`
      landed.set(path, at.data)
      return { kind: 'saved', path, size: at.data.length }
    },
    'files.uploadCancel': ({ upload }) => ({ cancelled: open.delete(upload) }),
  })
  return { ...fake, open, landed, most: () => most }
}

const attachments = (
  roam: ReturnType<typeof uploads>['roam'],
  onNotice?: (text: string) => void,
  place: () => typeof HERE | undefined = () => HERE
) =>
  createRoot((stop) => {
    dispose = stop
    return createRoamAttachments({ roam, place, ...(onNotice ? { onNotice } : {}) })
  })

test('files upload in pieces and are sent as mentions of where they landed, in order', async () => {
  const machine = uploads()
  const staged = attachments(machine.roam)
  staged.add([file('notes.md', 'hello there'), file('empty.txt', '')])
  const parts = await staged.ready()
  expect(parts).toEqual([
    {
      kind: 'mention',
      type: 'pi.files.file',
      subject: { machine: 'machine-1', path: '/uploads/u1-notes.md' },
      label: 'notes.md',
    },
    {
      kind: 'mention',
      type: 'pi.files.file',
      subject: { machine: 'machine-1', path: '/uploads/u2-empty.txt' },
      label: 'empty.txt',
    },
  ])
  expect(machine.landed.get('/uploads/u1-notes.md')).toBe('hello there')
  await settle()
  expect(staged.items().map((item) => item.status)).toEqual(['ready', 'ready'])
})

test('a failed upload holds the message until it is tried again or taken off', async () => {
  let broken = true
  const machine = uploads(() => broken)
  const staged = attachments(machine.roam)
  staged.add([file('a.txt', 'aaaaa')])
  await expect(staged.ready()).rejects.toThrow('unavailable')
  await settle()
  const [item] = staged.items()
  expect(item).toMatchObject({ status: 'failed', retryable: true })
  expect(item!.reason).toBe('The machine did not answer. Try again.')
  expect(machine.open.size).toBe(0)

  broken = false
  staged.retry(item!.id)
  expect(await staged.ready()).toHaveLength(1)

  broken = true
  staged.add([file('b.txt', 'bbbbb')])
  await expect(staged.ready()).rejects.toThrow()
  await settle()
  staged.remove(staged.items()[1]!.id)
  await settle()
  expect(await staged.ready()).toHaveLength(1)
})

test('a removed file stops uploading and is not sent', async () => {
  const arrival = Promise.withResolvers<void>()
  const machine = uploads(undefined, () => arrival.promise)
  const staged = attachments(machine.roam)
  const pieces = () => machine.made.filter(({ op }) => op === 'files.uploadChunk').length
  staged.add([file('long.txt', 'x'.repeat(400))])
  while (pieces() === 0) await settle()
  staged.remove(staged.items()[0]!.id)
  arrival.resolve()
  // The piece on its way still arrives; the upload then ends, cancelled or (wrongly) landed.
  while (machine.open.size > 0) await settle()
  expect(pieces()).toBe(1)
  expect(staged.items()).toEqual([])
  expect(await staged.ready()).toEqual([])
  expect(machine.open.size).toBe(0)
  expect(machine.landed.size).toBe(0)
})

test('only four files upload at once', async () => {
  const machine = uploads()
  const staged = attachments(machine.roam)
  staged.add(Array.from({ length: 9 }, (_, index) => file(`${index}.txt`, 'some text')))
  expect(await staged.ready()).toHaveLength(9)
  expect(machine.most()).toBe(4)
})

test('a file over the limit is refused before any bytes go, and nothing is offered without a machine', async () => {
  const machine = uploads()
  const staged = attachments(machine.roam)
  const large = file('large.bin', 'x')
  Object.defineProperty(large, 'size', { value: 25 * 1024 * 1024 + 1 })
  staged.add([large])
  await settle()
  expect(staged.items()[0]).toMatchObject({
    status: 'failed',
    reason: 'Over 25 MB',
    retryable: false,
  })
  expect(machine.made).toEqual([])
  await expect(staged.ready()).rejects.toThrow('Over 25 MB')
  dispose?.()

  const notices: string[] = []
  const nowhere = attachments(
    machine.roam,
    (text) => notices.push(text),
    () => undefined
  )
  nowhere.add([file('a.txt', 'a')])
  expect(nowhere.items()).toEqual([])
  expect(notices).toEqual(['No machine is ready for files.'])
})

test('switching machine does not move a file that is already staged', async () => {
  const machine = uploads(() => true)
  const [place, setPlace] = createSignal(HERE)
  const staged = attachments(machine.roam, undefined, place)
  staged.add([file('a.txt', 'aaa')])
  await staged.ready().catch(() => {})
  await settle()
  setPlace({ workspace: 'session-1', machine: 'machine-2' })
  await settle()
  staged.retry(staged.items()[0]!.id)
  await settle()
  expect(
    machine.made.filter(({ op }) => op === 'files.attach').map(({ input }) => input.machine)
  ).toEqual(['machine-1', 'machine-1'])
})

test('the row shows each file, why one failed, and takes it off', async () => {
  const machine = uploads((name) => name === 'bad.txt')
  const staged = attachments(machine.roam)
  const stop = dispose
  const unmount = render(() => <RoamAttachmentRow attachments={staged} />, document.body)
  dispose = () => {
    unmount()
    stop?.()
  }
  expect(document.body.textContent).toBe('')
  staged.add([file('good.txt', 'good'), file('bad.txt', 'bad')])
  await staged.ready().catch(() => {})
  await settle()
  expect(document.querySelectorAll('[data-roam-attachment]')).toHaveLength(2)
  expect(document.body.textContent).toContain('The machine did not answer. Try again.')
  expect(document.querySelectorAll('[aria-label="Try bad.txt again"]')).toHaveLength(1)
  expect(document.querySelectorAll('[aria-label="Try good.txt again"]')).toHaveLength(0)
  document.querySelector<HTMLButtonElement>('[aria-label="Remove bad.txt"]')!.click()
  await settle()
  expect(document.querySelectorAll('[data-roam-attachment]')).toHaveLength(1)
})

test('a download is whole or an error, and a reconnect starts it again', async () => {
  const send = (events: readonly any[], error?: InstanceType<typeof RoamError>) =>
    fakeRoam<FilesOps>({}, (watch) => {
      for (const event of events) watch.handlers.onEvent(event)
      watch.handlers.onEnd?.(error)
    })
  const start = { kind: 'start', size: 6, type: 'text/plain' }
  const one = { kind: 'data', offset: 0, data: btoa('abc') }
  const two = { kind: 'data', offset: 3, data: btoa('def') }
  const done = { kind: 'done', size: 6 }
  const read = (fake: ReturnType<typeof send>) => readFile(fake.roam, { ...HERE, path: '/a' })

  expect(await (await read(send([start, one, two, done]))).text()).toBe('abcdef')
  expect(await (await read(send([start, one, start, one, two, done]))).text()).toBe('abcdef')
  await expect(read(send([start, one]))).rejects.toThrow('unavailable')
  await expect(read(send([start, one, done]))).rejects.toThrow('unavailable')
  await expect(read(send([start, two, one, done]))).rejects.toThrow('unavailable')
  await expect(read(send([start, one, two, two, done]))).rejects.toThrow('unavailable')
  await expect(read(send([], new RoamError('too_large')))).rejects.toThrow('too_large')

  const stopped = fakeRoam<FilesOps>({})
  const controller = new AbortController()
  const going = readFile(stopped.roam, { ...HERE, path: '/a' }, { signal: controller.signal })
  controller.abort()
  await expect(going).rejects.toThrow('cancelled')
  await settle()
  expect(stopped.live('files.download')).toEqual([])
})
