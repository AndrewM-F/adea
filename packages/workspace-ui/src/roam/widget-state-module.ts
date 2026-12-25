/**
 * The script a widget's page runs for its shared data (`pi.state`). Roam's page asks its viewer for
 * it: the script leaves a factory on `globalThis.__piWidgetState`, and the page hands the factory a
 * channel. It shows the shared state with this frame's own unconfirmed changes on top, and turns a
 * change made on a copy into the smallest set of operations Roam takes (set, delete, splice), so two
 * people changing different parts, or both adding to one list, both keep their change.
 *
 * Kept as text: it runs inside the sandboxed frame, never in the app.
 */
export const WIDGET_STATE_MODULE = `globalThis.__piWidgetState = ({ post, listen }) => {
  const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const diff = (before, after, path, ops) => {
    if (same(before, after)) return
    if (plain(before) && plain(after)) {
      for (const key of Object.keys(before))
        if (!Object.hasOwn(after, key)) ops.push(['d', [...path, key]])
      for (const key of Object.keys(after)) {
        if (Object.hasOwn(before, key)) diff(before[key], after[key], [...path, key], ops)
        else ops.push(['s', [...path, key], after[key]])
      }
      return
    }
    if (Array.isArray(before) && Array.isArray(after)) {
      if (before.length === after.length) {
        for (let at = 0; at < after.length; at += 1) diff(before[at], after[at], [...path, at], ops)
        return
      }
      let start = 0
      while (start < before.length && start < after.length && same(before[start], after[start])) start += 1
      let end = 0
      while (
        end < before.length - start &&
        end < after.length - start &&
        same(before[before.length - 1 - end], after[after.length - 1 - end])
      )
        end += 1
      ops.push(['p', path, start, before.length - start - end, after.slice(start, after.length - end)])
      return
    }
    ops.push(['s', path, after])
  }
  const apply = (value, ops) => {
    const root = { root: copy(value) }
    for (const [verb, path, ...rest] of ops) {
      const full = ['root', ...path]
      let holder = root
      for (const key of full.slice(0, -1)) {
        if (holder === null || typeof holder !== 'object' || !Object.hasOwn(holder, key)) throw new Error('gone')
        holder = holder[key]
      }
      const last = full.at(-1)
      if (holder === null || typeof holder !== 'object') throw new Error('gone')
      if (verb === 's') holder[last] = copy(rest[0])
      else if (verb === 'd') delete holder[last]
      else if (!Array.isArray(holder[last])) throw new Error('gone')
      else holder[last].splice(rest[0], rest[1], ...copy(rest[2]))
    }
    return root.root
  }
  let server
  let revision = 0
  let shown
  let count = 0
  let showing = 0
  const own = []
  const watchers = new Set()
  const waiting = []
  const pending = () => own.filter((one) => one.revision === undefined).length
  const show = () => {
    if (server === undefined) return
    for (let at = own.length - 1; at >= 0; at -= 1)
      if (own[at].revision !== undefined && own[at].revision <= revision) own.splice(at, 1)
    let value = server
    for (const one of own) {
      try {
        value = apply(value, one.ops)
      } catch {}
    }
    shown = value
    const now = (showing += 1)
    for (const watcher of [...watchers]) {
      if (now !== showing) return
      try {
        watcher(shown, { pending: pending() })
      } catch (error) {
        console.error(error)
      }
    }
  }
  listen((message) => {
    if (message.kind === 'state') {
      server = message.value
      revision = message.revision
      show()
      for (const resolve of waiting.splice(0)) resolve(shown)
    }
    if (message.kind === 'changed') {
      const at = own.findIndex((one) => one.id === message.id)
      if (at < 0) return
      const one = own[at]
      if (message.ok === true) {
        one.revision = message.revision
        one.resolve()
      } else {
        own.splice(at, 1)
        one.reject(new Error(String(message.error)))
      }
      show()
    }
  })
  const get = () => (shown === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(shown))
  const change = async (edit) => {
    if (shown === undefined) await get()
    const draft = copy(shown)
    edit(draft)
    const ops = []
    diff(shown, copy(draft), [], ops)
    if (ops.length === 0) return
    const id = String((count += 1))
    const settled = new Promise((resolve, reject) => own.push({ id, ops, revision: undefined, resolve, reject }))
    post({ kind: 'change', id, ops })
    show()
    return settled
  }
  return {
    get value() {
      return shown
    },
    get pending() {
      return pending()
    },
    get,
    watch(watcher) {
      watchers.add(watcher)
      if (shown !== undefined) watcher(shown, { pending: pending() })
      return () => watchers.delete(watcher)
    },
    change,
  }
}`
