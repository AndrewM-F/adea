/*
 * One text several people edit at once, as one editor holds it. The owner numbers every change and
 * takes an edit only on top of its newest number, so this side keeps three layers: the text both
 * sides agree on (`base`), the edit on its way (`sent`) and what was typed since (`typed`). Someone
 * else's change is moved over the last two before it is shown, and they are moved over it, so all
 * sides end with one text. Nothing here is stored: the owner has the only copy.
 */
import { ChangeSet, Text } from '@codemirror/state'

export type SharedCursor = Readonly<{
  client: number
  kind: 'person' | 'agent'
  name?: string
  anchor: number
  head: number
}>

/** What the owner tells about an open text. A second `opened` replaces the first (a new connection). */
export type SharedTextEvent =
  | Readonly<{
      kind: 'opened'
      session: string
      version: number
      markdown: string
      writable: boolean
    }>
  /** `id` names this side's own edit coming back; without it the change is someone else's. */
  | Readonly<{ kind: 'changes'; version: number; changes: unknown; id?: string }>
  | Readonly<{ kind: 'cursors'; version: number; cursors: readonly SharedCursor[] }>
  | Readonly<{ kind: 'writable'; writable: boolean }>
  | Readonly<{ kind: 'saved'; version: number }>
  | Readonly<{ kind: 'refused'; reason: string }>

export type SharedTextPort = Readonly<{
  /** Rejects with `{ code }`: `forbidden`, `invalid` and `too_large` are final; others may have arrived. */
  push(
    edit: Readonly<{ session: string; version: number; id: string; changes: unknown }>
  ): Promise<Readonly<{ accepted: boolean; version: number }>>
}>

export type SharedTextListener = Readonly<{
  /** A change to show that was not made here. */
  changes?(changes: ChangeSet): void
  /** Others' cursors, placed in the text as shown. */
  cursors?(cursors: readonly SharedCursor[]): void
  /** `writable`, `saved` or the text changed. */
  changed?(): void
  /** An edit was refused for good and taken back. */
  refused?(reason: string): void
}>

type Sent = { readonly id: string; changes: ChangeSet }

const FINAL = new Set(['forbidden', 'invalid', 'too_large'])
const LOST = new Set(['unavailable', 'not_found', 'off'])
const RETRY_MS = 1000

const read = (text: string) => Text.of(text.split('\n'))

/** The one replacement that turns `from` into `to`. */
export function replacement(from: Text, to: Text): ChangeSet {
  const a = from.toString()
  const b = to.toString()
  const shorter = Math.min(a.length, b.length)
  let start = 0
  while (start < shorter && a[start] === b[start]) start += 1
  let end = 0
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1
  if (start === a.length && a.length === b.length) return ChangeSet.empty(a.length)
  return ChangeSet.of(
    { from: start, to: a.length - end, insert: read(b.slice(start, b.length - end)) },
    a.length
  )
}

/** How much text a change removes and adds. */
function size(changes: ChangeSet): number {
  let total = 0
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    total += toA - fromA + inserted.length
  })
  return total
}

export class SharedText {
  readonly #port: SharedTextPort
  readonly #newId: () => string
  #listener: SharedTextListener = {}
  #session: string | undefined
  #version = 0
  #base = Text.empty
  #text = Text.empty
  #sent: Sent | undefined
  #typed: ChangeSet | undefined
  /** The number a refused push must wait for. */
  #behind = 0
  /** The number this side's last edit got, and the newest the owner has stored. */
  #mine = 0
  #stored = 0
  #writable = false
  #waiting: (() => void)[] = []

  constructor(port: SharedTextPort, newId: () => string = () => crypto.randomUUID()) {
    this.#port = port
    this.#newId = newId
  }

  listen(listener: SharedTextListener): void {
    this.#listener = listener
  }

  /** The text as shown, with every edit made here. */
  get text(): Text {
    return this.#text
  }
  get open(): boolean {
    return this.#session !== undefined
  }
  get writable(): boolean {
    return this.#writable
  }
  /** Where a position in `text` can be named to the owner: only while nothing is on its way. */
  get at(): Readonly<{ session: string; version: number }> | undefined {
    if (this.#session === undefined || this.#sent || this.#typed) return undefined
    return { session: this.#session, version: this.#version }
  }
  /** Every edit made here is stored. */
  get saved(): boolean {
    return !this.#sent && !this.#typed && this.#stored >= this.#mine
  }

  /** Resolves once nothing made here is on its way. */
  settled(): Promise<void> {
    if (this.at) return Promise.resolve()
    return new Promise((resolve) => this.#waiting.push(resolve))
  }

  /** An edit the editor already shows. */
  edit(changes: ChangeSet): void {
    if (changes.empty) return
    this.#text = changes.apply(this.#text)
    this.#typed = this.#typed ? this.#typed.compose(changes) : changes
    this.#send()
    this.#changed()
  }

  receive(event: SharedTextEvent): void {
    switch (event.kind) {
      case 'opened':
        this.#opened(event)
        break
      case 'changes':
        this.#took(event)
        break
      case 'cursors':
        if (event.version !== this.#version) return
        this.#listener.cursors?.(
          event.cursors.map((cursor) => ({
            ...cursor,
            anchor: this.#shown(cursor.anchor),
            head: this.#shown(cursor.head),
          }))
        )
        return
      case 'writable':
        this.#writable = event.writable
        break
      case 'saved':
        this.#stored = Math.max(this.#stored, event.version)
        break
      case 'refused':
        this.#listener.refused?.(event.reason)
        break
    }
    this.#changed()
  }

  #changed(): void {
    if (this.at) for (const resolve of this.#waiting.splice(0)) resolve()
    this.#listener.changed?.()
  }

  #shown(position: number): number {
    let at = Math.min(position, this.#base.length)
    if (this.#sent) at = this.#sent.changes.mapPos(at, 1)
    if (this.#typed) at = this.#typed.mapPos(at, 1)
    return at
  }

  #opened(event: Extract<SharedTextEvent, { kind: 'opened' }>): void {
    const next = read(event.markdown)
    const first = this.#session === undefined
    // An edit that was on its way over the old connection may have arrived. The new text says so:
    // it is the edit's own result, or nearer to it than to the text before.
    if (!first && this.#sent) {
      const after = this.#sent.changes.apply(this.#base)
      const arrived =
        !next.eq(this.#base) && size(replacement(after, next)) < size(replacement(this.#base, next))
      if (arrived) this.#base = after
      else this.#typed = this.#unsent()
      this.#sent = undefined
    }
    this.#session = event.session
    this.#version = event.version
    this.#behind = 0
    this.#mine = 0
    this.#stored = event.version
    this.#writable = event.writable
    this.#others(replacement(this.#base, next))
    this.#send()
  }

  #took(event: Extract<SharedTextEvent, { kind: 'changes' }>): void {
    const changes = ChangeSet.fromJSON(event.changes)
    this.#version = event.version
    if (this.#sent && event.id === this.#sent.id) {
      this.#base = this.#sent.changes.apply(this.#base)
      this.#sent = undefined
      this.#mine = event.version
    } else this.#others(changes)
    this.#send()
  }

  /** Someone else's change to `base`, shown under the edits made here. */
  #others(changes: ChangeSet): void {
    if (changes.empty) return
    this.#base = changes.apply(this.#base)
    let shown = changes
    if (this.#sent) {
      const over = this.#sent.changes.map(shown)
      shown = shown.map(this.#sent.changes, true)
      this.#sent.changes = over
    }
    if (this.#typed) {
      const over = this.#typed.map(shown)
      shown = shown.map(this.#typed, true)
      this.#typed = over
    }
    if (shown.empty) return
    this.#text = shown.apply(this.#text)
    this.#listener.changes?.(shown)
  }

  #unsent(): ChangeSet | undefined {
    if (!this.#sent) return this.#typed
    return this.#typed ? this.#sent.changes.compose(this.#typed) : this.#sent.changes
  }

  #send(): void {
    if (this.#sent || !this.#typed || this.#session === undefined) return
    if (this.#version < this.#behind) return
    if (this.#typed.empty) {
      this.#typed = undefined
      return
    }
    const sent: Sent = { id: this.#newId(), changes: this.#typed }
    this.#sent = sent
    this.#typed = undefined
    const session = this.#session
    this.#port
      .push({ session, version: this.#version, id: sent.id, changes: sent.changes.toJSON() })
      .then(
        ({ accepted, version }) => {
          // Accepted: it counts once it comes back in its place among the others' changes.
          if (accepted || this.#sent !== sent) return
          this.#behind = version
          this.#again(sent)
        },
        (error: unknown) => {
          if (this.#sent !== sent) return
          const code = (error as { code?: unknown } | undefined)?.code
          if (typeof code === 'string' && FINAL.has(code)) this.#takeBack(code)
          // Whether it arrived is unknown; the new connection's `opened` tells.
          else if (typeof code === 'string' && LOST.has(code)) return
          else setTimeout(() => this.#again(sent), RETRY_MS)
        }
      )
  }

  /** Sends an edit that was not taken once more, with what was typed since. */
  #again(sent: Sent): void {
    if (this.#sent !== sent) return
    this.#typed = this.#unsent()
    this.#sent = undefined
    this.#send()
    this.#changed()
  }

  /** Shows the agreed text again: what was made here since cannot be kept. */
  #takeBack(reason: string): void {
    const unsent = this.#unsent()
    this.#sent = undefined
    this.#typed = undefined
    if (unsent && !unsent.empty) {
      const back = unsent.invert(this.#base)
      this.#text = this.#base
      this.#listener.changes?.(back)
    }
    this.#listener.refused?.(reason)
    this.#changed()
  }
}
