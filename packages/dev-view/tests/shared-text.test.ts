import { describe, expect, test } from 'bun:test'

import { ChangeSet, Text } from '@codemirror/state'

import { SharedText, replacement, type SharedTextEvent } from '../src/editor/shared-text'

/** An owner that numbers changes the way the bridge does, with delivery in the test's hands. */
class Owner {
  text: Text
  version = 0
  readonly clients = new Map<string, ((event: SharedTextEvent) => void)[]>()
  readonly queues = new Map<string, SharedTextEvent[]>()
  constructor(markdown: string) {
    this.text = Text.of(markdown.split('\n'))
  }
  join(name: string, client: SharedText) {
    this.queues.set(name, [])
    this.clients.set(name, [(event) => client.receive(event)])
    client.receive({
      kind: 'opened',
      session: name,
      version: this.version,
      markdown: this.text.toString(),
      writable: true,
    })
  }
  push = async (edit: { session: string; version: number; id: string; changes: unknown }) => {
    if (edit.version !== this.version) return { accepted: false, version: this.version }
    this.take(edit.changes, edit.session, edit.id)
    return { accepted: true, version: this.version }
  }
  take(json: unknown, from?: string, id?: string) {
    this.text = ChangeSet.fromJSON(json).apply(this.text)
    this.version += 1
    for (const [name, queue] of this.queues)
      queue.push({
        kind: 'changes',
        version: this.version,
        changes: json,
        ...(name === from && id ? { id } : {}),
      })
  }
  deliver(name: string, count = Number.POSITIVE_INFINITY) {
    const queue = this.queues.get(name)!
    for (const event of queue.splice(0, count)) for (const to of this.clients.get(name)!) to(event)
  }
}

/** Lets every answer already on its way arrive: they are promises, and no timer is involved. */
const tick = () => new Promise((resolve) => setImmediate(resolve))
const insert = (shared: SharedText, at: number, text: string) =>
  shared.edit(ChangeSet.of({ from: at, insert: text }, shared.text.length))

/** An editor: it holds its own text and only hears about changes that were not made in it. */
function editor(shared: SharedText) {
  const view = { text: shared.text, refused: [] as string[] }
  shared.listen({
    changes: (changes) => {
      view.text = changes.apply(view.text)
    },
    refused: (reason) => view.refused.push(reason),
  })
  return view
}

describe('a text several people edit', () => {
  test('random edits from three people end with one text everywhere', async () => {
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % below
    }
    for (let round = 0; round < 40; round += 1) {
      const owner = new Owner('# Plan\n\nOne line.')
      const people = ['ann', 'bo', 'cy'].map((name) => {
        const shared = new SharedText({ push: owner.push })
        const view = editor(shared)
        owner.join(name, shared)
        return { name, shared, view }
      })
      for (let step = 0; step < 60; step += 1) {
        const person = people[random(3)]!
        const { length } = person.shared.text
        if (random(3) === 0) owner.deliver(person.name, 1 + random(3))
        else {
          const from = random(length + 1)
          const to = random(4) === 0 ? Math.min(length, from + random(6)) : from
          const changes = ChangeSet.of(
            { from, to, insert: Text.of([`${person.name}${step}`, ''].slice(0, 1 + random(2))) },
            length
          )
          person.view.text = changes.apply(person.view.text)
          person.shared.edit(changes)
        }
        if (random(2) === 0) await tick()
      }
      for (let settle = 0; settle < 200; settle += 1) {
        for (const { name } of people) owner.deliver(name)
        await tick()
        if (people.every(({ shared }) => shared.at)) break
      }
      for (const { shared, view } of people) {
        expect(shared.text.toString()).toBe(owner.text.toString())
        expect(view.text.toString()).toBe(owner.text.toString())
      }
    }
  })

  test('an edit is saved only once the owner says so', async () => {
    const owner = new Owner('')
    const shared = new SharedText({ push: owner.push })
    owner.join('ann', shared)
    expect(shared.saved).toBe(true)
    insert(shared, 0, 'Hi')
    await tick()
    owner.deliver('ann')
    expect(shared.at).toEqual({ session: 'ann', version: 1 })
    expect(shared.saved).toBe(false)
    shared.receive({ kind: 'saved', version: 1 })
    expect(shared.saved).toBe(true)
  })

  test('a refused edit is taken back, and others’ changes stay', async () => {
    const owner = new Owner('Text')
    const shared = new SharedText({
      push: async () => {
        throw Object.assign(new Error('no'), { code: 'forbidden' })
      },
    })
    owner.join('ann', shared)
    const view = editor(shared)
    const typed = ChangeSet.of({ from: 4, insert: ' mine' }, 4)
    view.text = typed.apply(view.text)
    shared.edit(typed)
    owner.take(ChangeSet.of({ from: 0, insert: 'Their ' }, 4).toJSON())
    owner.deliver('ann')
    expect(shared.text.toString()).toBe('Their Text mine')
    await tick()
    expect(shared.text.toString()).toBe('Their Text')
    expect(view.text.toString()).toBe('Their Text')
    expect(view.refused).toEqual(['forbidden'])
  })

  test.each([
    ['arrived', 'Text sent', 'Text sent typed'],
    ['did not arrive', 'Text', 'Text sent typed'],
    ['arrived beside another change', 'New\nText sent', 'New\nText sent typed'],
    ['did not arrive, another change did', 'New\nText', 'New\nText sent typed'],
  ])(
    'after a lost connection, an edit that %s is not lost or doubled',
    async (_, now, expected) => {
      const pushes: unknown[] = []
      let lost = true
      const shared = new SharedText({
        push: async (edit) => {
          pushes.push(edit.changes)
          if (lost) throw Object.assign(new Error('gone'), { code: 'unavailable' })
          return { accepted: true, version: 1 }
        },
      })
      const view = editor(shared)
      const opened = (session: string, markdown: string) =>
        shared.receive({ kind: 'opened', session, version: 0, markdown, writable: true })
      opened('one', 'Text')
      for (const text of [' sent', ' typed']) {
        const changes = ChangeSet.of({ from: view.text.length, insert: text }, view.text.length)
        view.text = changes.apply(view.text)
        shared.edit(changes)
      }
      await tick()
      expect(shared.saved).toBe(false)
      lost = false
      opened('two', now)
      expect(shared.text.toString()).toBe(expected)
      expect(view.text.toString()).toBe(expected)
      const last = ChangeSet.fromJSON(pushes.at(-1))
      expect(last.apply(Text.of(now.split('\n'))).toString()).toBe(expected)
    }
  )

  test.each([
    ['never arrived', false],
    ['arrived, only its answer was lost', true],
  ])('an edit that %s goes on by itself while the document stays open', async (_, arrives) => {
    const owner = new Owner('Text')
    let lost = true
    const shared = new SharedText(
      {
        push: async (edit) => {
          if (!lost) return owner.push(edit)
          lost = false
          if (arrives) await owner.push(edit)
          throw Object.assign(new Error('lost'), { code: 'unavailable' })
        },
      },
      undefined,
      1
    )
    owner.join('ann', shared)
    insert(shared, 4, ' sent')
    await new Promise((resolve) => setTimeout(resolve, 20))
    for (let turn = 0; turn < 3; turn += 1) {
      owner.deliver('ann')
      await tick()
    }
    expect(owner.text.toString()).toBe('Text sent')
    expect(shared.text.toString()).toBe('Text sent')
    expect(shared.at).toBeDefined()
  })

  test('an edit the owner took but had not stored is sent again when it comes back without it', async () => {
    const owner = new Owner('Text')
    const shared = new SharedText({ push: (edit) => owner.push(edit) })
    owner.join('ann', shared)
    const view = editor(shared)
    for (const text of [' one', ' two']) {
      const changes = ChangeSet.of({ from: view.text.length, insert: text }, view.text.length)
      view.text = changes.apply(view.text)
      shared.edit(changes)
      await tick()
      owner.deliver('ann')
    }
    expect(shared.saved).toBe(false)
    const next = new Owner('Text')
    owner.push = next.push
    next.join('ann', shared)
    await tick()
    next.deliver('ann')
    expect(view.text.toString()).toBe('Text one two')
    expect(next.text.toString()).toBe('Text one two')
  })

  test('others’ cursors are placed after the edits made here', async () => {
    const shared = new SharedText({ push: () => new Promise(() => {}) })
    const seen: number[] = []
    shared.listen({ cursors: (cursors) => seen.push(...cursors.map(({ head }) => head)) })
    shared.receive({ kind: 'opened', session: 's', version: 0, markdown: 'abc', writable: true })
    insert(shared, 0, '12')
    const cursor = { client: 1, kind: 'person' as const, name: 'Bo', anchor: 3, head: 3 }
    shared.receive({ kind: 'cursors', version: 0, cursors: [cursor] })
    shared.receive({ kind: 'cursors', version: 4, cursors: [cursor] })
    expect(seen).toEqual([5])
  })

  test('replacement is the smallest single change', () => {
    const from = Text.of(['aXc'])
    expect(replacement(from, Text.of(['aYYc'])).toJSON()).toEqual([1, [1, 'YY'], 1])
    expect(replacement(from, from).empty).toBe(true)
    expect(
      replacement(Text.of(['aa']), Text.of(['aaa']))
        .apply(Text.of(['aa']))
        .toString()
    ).toBe('aaa')
  })
})
