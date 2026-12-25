// The files staged for one Roam message. A file uploads as soon as it is added; the message waits
// for all of them, and sends each as a mention of where it landed. Nothing is kept anywhere else.
import { ROAM_ATTACHMENT_BYTES_MAX } from '@adea-ai/types/roam/files'
import { roamFileMention, type RoamMentionPart } from '@adea-ai/types/roam/mentions'
import { createSignal, onCleanup, type Accessor } from 'solid-js'

import { fileErrorText, sendFile, type FilesConnection, type FilesPlace } from './file-transfer'

export type RoamAttachmentItem = Readonly<{
  id: string
  name: string
  size: number
  image: boolean
  /** 0 to 100 while it uploads. */
  progress: number
  status: 'uploading' | 'ready' | 'failed'
  /** Why it failed, in words. */
  reason?: string
  /** False when trying again cannot help. */
  retryable?: boolean
}>

export type RoamAttachments = Readonly<{
  items: Accessor<readonly RoamAttachmentItem[]>
  add(files: Iterable<File>): void
  remove(id: string): void
  retry(id: string): void
  /** The parts to send, in order, once every upload ended. Rejects when one failed. */
  ready(): Promise<readonly RoamMentionPart[]>
  /** Forgets the staged files after a send. The uploaded files stay where they are. */
  clear(): void
  /** Puts files back that a closed field had staged, before the ones added since. */
  restore(files: RoamKeptFiles): void
}>

/** A message carries at most this many files. */
export const ROAM_ATTACHMENTS_MAX = 20
/** Roam takes a few uploads at once and refuses more; the rest wait here. */
const AT_ONCE = 4

type Staged = {
  readonly file: File
  /** Fixed when the file was added: a later switch of machine never moves it. */
  readonly place: FilesPlace
  controller: AbortController
  landed: Promise<RoamMentionPart>
}

/** The staged files of a field that closed, for the next field of the same conversation. */
export type RoamKeptFiles = readonly (readonly [RoamAttachmentItem, Staged])[]

export function createRoamAttachments(
  options: Readonly<{
    roam: FilesConnection
    /** Where new files go; undefined while no machine is known. */
    place: Accessor<FilesPlace | undefined>
    onNotice?: (text: string) => void
    kept?: RoamKeptFiles
    /** Told what was staged when the field closes. */
    onLeave?: (files: RoamKeptFiles) => void
  }>
): RoamAttachments {
  const kept = options.kept ?? []
  const [items, setItems] = createSignal<readonly RoamAttachmentItem[]>(kept.map(([item]) => item))
  const staged = new Map<string, Staged>(kept.map(([{ id }, held]) => [id, held]))
  const waiting: (() => void)[] = []
  let running = 0

  const change = (id: string, next: Partial<RoamAttachmentItem>) =>
    setItems((all) => all.map((item) => (item.id === id ? { ...item, ...next } : item)))

  const turn = async () => {
    if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve))
    else running += 1
  }
  const pass = () => {
    const next = waiting.shift()
    // A waiting upload takes over this one's turn.
    if (next) next()
    else running -= 1
  }

  const upload = (id: string, file: File, place: FilesPlace): Staged => {
    const controller = new AbortController()
    const { signal } = controller
    const run = async () => {
      await turn()
      try {
        const path = await sendFile(
          options.roam,
          () => options.roam.call('files.attach', { ...place, name: file.name, size: file.size }),
          file,
          {
            signal,
            onProgress: (progress) => {
              if (!signal.aborted) change(id, { progress })
            },
          }
        )
        signal.throwIfAborted()
        change(id, { status: 'ready', progress: 100 })
        return roamFileMention(place.machine, path, file.name)
      } catch (error) {
        if (!signal.aborted)
          change(id, { status: 'failed', reason: fileErrorText(error), retryable: true })
        throw error
      } finally {
        pass()
      }
    }
    const landed = run()
    // `ready` reports the failure; the row shows it until then.
    landed.catch(() => {})
    return { file, place, controller, landed }
  }

  const drop = (id: string) => {
    staged.get(id)?.controller.abort()
    staged.delete(id)
  }

  onCleanup(() => {
    const left = items().flatMap((item) => {
      const held = staged.get(item.id)
      if (!held) return []
      return item.status === 'uploading'
        ? [[{ ...item, status: 'failed', reason: 'Not finished', retryable: true }, held] as const]
        : [[item, held] as const]
    })
    options.onLeave?.(left)
    for (const id of staged.keys()) drop(id)
  })

  return {
    items,
    add(files) {
      const place = options.place()
      if (!place) {
        options.onNotice?.('No machine is ready for files.')
        return
      }
      const added: RoamAttachmentItem[] = []
      for (const file of files) {
        if (staged.size >= ROAM_ATTACHMENTS_MAX) {
          options.onNotice?.(`A message can carry ${ROAM_ATTACHMENTS_MAX} files.`)
          break
        }
        const id = crypto.randomUUID()
        const about = {
          id,
          name: file.name,
          size: file.size,
          image: file.type.startsWith('image/'),
        }
        if (file.size > ROAM_ATTACHMENT_BYTES_MAX) {
          const reason = `Over ${ROAM_ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`
          const landed = Promise.reject<RoamMentionPart>(new Error(reason))
          landed.catch(() => {})
          staged.set(id, { file, place, controller: new AbortController(), landed })
          added.push({ ...about, progress: 0, status: 'failed', reason, retryable: false })
          continue
        }
        added.push({ ...about, progress: 0, status: 'uploading' })
        staged.set(id, upload(id, file, place))
      }
      setItems((all) => [...all, ...added])
    },
    remove(id) {
      drop(id)
      setItems((all) => all.filter((item) => item.id !== id))
    },
    retry(id) {
      const item = items().find((each) => each.id === id)
      const held = staged.get(id)
      if (!held || item?.status !== 'failed' || item.retryable !== true) return
      change(id, { status: 'uploading', progress: 0 })
      staged.set(id, upload(id, held.file, held.place))
    },
    ready: () => Promise.all([...staged.values()].map((each) => each.landed)),
    clear() {
      for (const id of staged.keys()) drop(id)
      setItems([])
    },
    restore(files) {
      const since = [...staged]
      staged.clear()
      for (const [{ id }, held] of files) staged.set(id, held)
      for (const [id, held] of since) staged.set(id, held)
      setItems((all) => [...files.map(([item]) => item), ...all])
    },
  }
}
