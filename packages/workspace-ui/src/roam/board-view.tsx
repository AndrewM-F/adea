/**
 * A shared board: people and agents draw on it together (`pi.canvas.board`). Everything drawn is an
 * SVG node in the reader's own theme; the same items are a list for keyboards and screen readers.
 */
import type {
  BoardColor,
  BoardEvent,
  BoardItem,
  BoardItemChange,
  BoardNewItem,
  BoardPlacement,
  BoardPoint,
  BoardRect,
  BoardStroke,
  BoardViewer,
  RoamCaller,
  RoamCanvasOps,
} from '@adea-ai/types/roam/canvas'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { cn } from '@adea-ai/ui/lib/utils'
import {
  ArrowUpRight,
  Circle,
  Eraser,
  Eye,
  List,
  LockKeyhole,
  Maximize,
  Minus,
  MousePointer2,
  Palette,
  Pencil,
  Plus,
  Redo2,
  SendHorizontal,
  Square,
  Trash2,
  Type,
  Undo2,
} from '@lucide/solid'
import { createMemo, createSignal, flush, For, onSettled, Show } from 'solid-js'

import { keepFocus, typeOn } from './keep-place'
import {
  boardItems,
  BoardHistory,
  ITEMS_PER_CALL,
  boundsOf,
  changeBefore,
  describeItem,
  itemAt,
  liveSketches,
  sameCaller,
  shapeItem,
  strokeItems,
  TEXT_MAX,
  textItem,
  textLines,
  TEXT_LINE,
  type BoardTool,
  type LiveSketch,
} from './board-model'
import { BOARD_FILL, BoardShape, BoardStrokeLine } from './board-shape'
import { roamNotice } from './roam-notice'
import { RoamPeople } from './roam-people'

const TOOLS = [
  { tool: 'select', label: 'Select and move', icon: MousePointer2 },
  { tool: 'pencil', label: 'Pen', icon: Pencil },
  { tool: 'rect', label: 'Rectangle', icon: Square },
  { tool: 'ellipse', label: 'Ellipse', icon: Circle },
  { tool: 'line', label: 'Arrow', icon: ArrowUpRight },
  { tool: 'text', label: 'Text', icon: Type },
  { tool: 'eraser', label: 'Eraser', icon: Eraser },
] as const satisfies readonly { tool: BoardTool; label: string; icon: unknown }[]
/** Our themes have no orange beside this yellow, so it is not offered; one drawn in Roam is shown. */
const COLORS: readonly { color: BoardColor; label: string }[] = [
  { color: 'ink', label: 'Ink' },
  { color: 'gray', label: 'Gray' },
  { color: 'red', label: 'Red' },
  { color: 'yellow', label: 'Yellow' },
  { color: 'green', label: 'Green' },
  { color: 'blue', label: 'Blue' },
  { color: 'violet', label: 'Violet' },
]
const STROKES: readonly { stroke: BoardStroke; label: string }[] = [
  { stroke: 'thin', label: 'Thin' },
  { stroke: 'medium', label: 'Medium' },
  { stroke: 'thick', label: 'Thick' },
]
/** How often the others are told of a cursor or a stroke under way, and of the part on screen. */
const MOTION_MS = 50
const LOOK_MS = 400
const ZOOM_MIN = 0.1
const ZOOM_MAX = 8

type Drag =
  | { kind: 'pencil'; id: string; points: BoardPoint[]; told: number }
  | { kind: 'rect' | 'ellipse' | 'line'; id: string; from: BoardPoint; to: BoardPoint }
  | {
      kind: 'move'
      items: readonly BoardItem[]
      from: BoardPoint
      to: BoardPoint
      told: boolean
    }
  | { kind: 'pan'; x: number; y: number; view: BoardRect }
  | { kind: 'eraser'; items: Set<string> }
  | { kind: 'edit'; item: BoardItem }

type Moved = Readonly<{ place: BoardPlacement; who?: RoamCaller }>

const newId = () => crypto.randomUUID()
/** Presence is told on a best effort: the next one replaces a lost one. */
const lossy = (sent: Promise<unknown>) => void sent.catch(() => {})
const placements = (items: readonly BoardItem[], dx: number, dy: number) =>
  items.map(({ id, x, y, w, h, rotation }) => ({ item: id, x: x + dx, y: y + dy, w, h, rotation }))

export type BoardViewProps = Readonly<{
  roam: RoamConnection<RoamCanvasOps>
  workspace: string
  board: string
  name: string
  /** The signed-in person, so their own cursor and sketches are not drawn twice. */
  person: string
  /** Whether a note to the session's agent may start a run here. */
  agentRuns: boolean
}>

export function BoardView(props: BoardViewProps) {
  const at = () => ({ workspace: props.workspace, board: props.board })
  const tab = crypto.randomUUID()

  const [items, setItems] = createSignal<readonly BoardItem[]>([])
  const [read, setRead] = createSignal(false)
  const [access, setAccess] = createSignal({ live: false, draw: false, clear: false })
  const [ended, setEnded] = createSignal<'revoked' | 'failed'>()
  const [here, setHere] = createSignal<readonly BoardViewer[]>([])
  const [cursors, setCursors] = createSignal<ReadonlyMap<string, BoardPoint>>(new Map())
  const [sketches, setSketches] = createSignal<readonly LiveSketch[]>([])
  /** Dragged by someone else, or dropped here and not answered yet (without `who`). */
  const [moved, setMoved] = createSignal<ReadonlyMap<string, Moved>>(new Map())
  /** Drawn here and not answered yet. */
  const [drafts, setDrafts] = createSignal<readonly BoardNewItem[]>([])

  const [tool, setTool] = createSignal<BoardTool>('select')
  const [drawColor, setColor] = createSignal<BoardColor>('ink')
  const [stroke, setStroke] = createSignal<BoardStroke>('medium')
  const [selected, setSelected] = createSignal<string>()
  const [preview, setPreview] = createSignal<BoardNewItem>()
  const [pen, setPen] = createSignal<readonly BoardPoint[]>([])
  const [offset, setOffset] = createSignal<BoardPoint>({ x: 0, y: 0 })
  const [writing, setWriting] =
    createSignal<Readonly<{ at: BoardPoint; item?: string; text: string }>>()
  const [asList, setAsList] = createSignal(false)
  const [clearing, setClearing] = createSignal(false)
  const [words, setWords] = createSignal('')
  const [note, setNote] = createSignal('')
  const [sending, setSending] = createSignal(false)
  const [size, setSize] = createSignal({ width: 800, height: 600 })
  const [view, setView] = createSignal({ x: 0, y: 0, zoom: 1 })
  const history = new BoardHistory()
  const [undoable, setUndoable] = createSignal({ undo: false, redo: false })
  const noteHistory = () => setUndoable({ undo: history.canUndo, redo: history.canRedo })

  const canDraw = () => access().draw && access().live && !ended()
  const style = () => ({ color: drawColor(), stroke: stroke(), fill: 'none' as const })
  const viewport = (): BoardRect => ({
    x: view().x,
    y: view().y,
    w: size().width / view().zoom,
    h: size().height / view().zoom,
  })
  const others = createMemo(() => here().filter((one) => one.tab !== tab))
  const selection = createMemo(() => items().find((item) => item.id === selected()))
  /** An item where it is seen: dragged here, dragged by someone else, or as stored. */
  const shown = (item: BoardItem): BoardItem => {
    const place = moved().get(item.id)?.place
    const base = place ? { ...item, ...place } : item
    if (item.id !== selected()) return base
    const { x, y } = offset()
    return x === 0 && y === 0 ? base : { ...base, x: base.x + x, y: base.y + y }
  }

  const received = (event: BoardEvent) => {
    if (event.kind === 'items') {
      setItems((before) => boardItems(before, event))
      if (!event.more) setRead(true)
      const touched = new Set([...event.gone, ...event.put.map(({ id }) => id)])
      setDrafts((before) => before.filter(({ id }) => !touched.has(id)))
      // A board told from the start: how what was under way went on is not known.
      setSketches((before) => (event.reset ? [] : before.filter((one) => !touched.has(one.item))))
      setMoved((before) =>
        event.reset ? new Map() : new Map([...before].filter(([id]) => !touched.has(id)))
      )
    } else if (event.kind === 'here') {
      setHere(event.here)
      // Someone who left mid-stroke never says that it ended.
      const isHere = (who: RoamCaller) => event.here.some(({ by }) => sameCaller(by, who))
      setSketches((before) => before.filter((one) => isHere(one.who)))
      setMoved((before) => new Map([...before].filter(([, { who }]) => !who || isHere(who))))
    } else if (event.kind === 'access') {
      // Also when it was live before: a watch that starts over is a new viewer in Roam.
      if (event.live) queueMicrotask(look)
      setAccess(event)
    } else {
      const { motion } = event
      if (motion.who.kind === 'person' && motion.who.person === props.person) return
      if (motion.kind === 'cursor') {
        const viewer = here().find((one) => sameCaller(one.by, motion.who))
        if (viewer)
          setCursors((before) => new Map(before).set(viewer.tab, { x: motion.x, y: motion.y }))
      } else if (motion.kind === 'transform')
        setMoved(
          (before) =>
            new Map([
              ...before,
              ...motion.placements.map(
                (place) => [place.item, { place, who: motion.who }] as const
              ),
            ])
        )
      else setSketches((before) => liveSketches(before, motion, motion.who))
    }
  }

  let surface: SVGSVGElement | undefined
  let drag: Drag | undefined
  let lastPress: { id: string; at: number } | undefined
  let lookTimer: ReturnType<typeof setTimeout> | undefined
  let lastPoint = 0
  let cursor: BoardPoint | null = null
  function look() {
    clearTimeout(lookTimer)
    lookTimer = undefined
    if (!ended())
      lossy(props.roam.call('canvas.look', { ...at(), tab, viewport: viewport(), cursor }))
  }
  const lookSoon = () => {
    lookTimer ??= setTimeout(look, LOOK_MS)
  }

  onSettled(() => {
    const stop = props.roam.watch(
      'canvas.watchBoard',
      { ...at(), tab },
      {
        onEvent: received,
        onEnd(error) {
          setEnded(
            error?.code === 'forbidden' || error?.code === 'not_found' ? 'revoked' : 'failed'
          )
          setHere([])
          setSketches([])
        },
      }
    )
    const resized = new ResizeObserver(([entry]) => {
      if (!entry) return
      const { width, height } = entry.contentRect
      if (width > 0 && height > 0) setSize({ width, height })
      lookSoon()
    })
    if (surface) resized.observe(surface)
    window.addEventListener('pointerdown', engage, true)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', engage, true)
      window.removeEventListener('keydown', key)
      stop()
      resized.disconnect()
      clearTimeout(lookTimer)
    }
  })

  const pointAt = (event: { clientX: number; clientY: number }): BoardPoint => {
    const box = surface!.getBoundingClientRect()
    const { x, y, zoom } = view()
    return { x: x + (event.clientX - box.left) / zoom, y: y + (event.clientY - box.top) / zoom }
  }

  /** Whether it is on the board. */
  const add = async (made: readonly BoardNewItem[]) => {
    if (made.length === 0) return true
    setDrafts((before) => [...before, ...made])
    try {
      const taken = await props.roam.call('canvas.add', { ...at(), items: made })
      history.did({ kind: 'add', items: taken })
      noteHistory()
      return true
    } catch (error) {
      setDrafts((before) => before.filter(({ id }) => !made.some((one) => one.id === id)))
      roamNotice('That was not added.', error)
      return false
    }
  }
  const erase = async (ids: readonly string[]) => {
    try {
      // Each call is its own step to undo, so one that fails leaves the earlier ones undoable.
      for (let from = 0; from < ids.length; from += ITEMS_PER_CALL) {
        const some = ids.slice(from, from + ITEMS_PER_CALL)
        const gone = await props.roam.call('canvas.erase', { ...at(), items: some })
        if (gone.length > 0) history.did({ kind: 'erase', items: gone })
        noteHistory()
        if (gone.includes(selected() ?? '')) setSelected(undefined)
      }
    } catch (error) {
      roamNotice('That was not erased.', error)
    }
  }
  /** The items changed; nothing when the change failed. */
  const change = async (changes: readonly BoardItemChange[]) => {
    const before = changeBefore(items(), changes)
    try {
      const taken = await props.roam.call('canvas.change', { ...at(), changes })
      const applied = (one: BoardItemChange) => taken.includes(one.item)
      if (taken.length > 0)
        history.did({
          kind: 'change',
          before: before.filter(applied),
          after: changes.filter(applied),
        })
      noteHistory()
      return taken
    } catch (error) {
      roamNotice('That was not changed.', error)
      return undefined
    }
  }
  const replay = async (direction: 'undo' | 'redo') => {
    const next = history[direction](items())
    noteHistory()
    if (!next) return
    try {
      if (next.kind === 'change') {
        if (next.changes.length > 0)
          await props.roam.call('canvas.change', { ...at(), changes: next.changes })
      } else await props.roam.call(`canvas.${next.kind}`, { ...at(), items: next.items })
    } catch (error) {
      // It is still to be undone, or redone.
      history[direction === 'undo' ? 'redo' : 'undo'](items())
      noteHistory()
      roamNotice(direction === 'undo' ? 'That was not undone.' : 'That was not redone.', error)
    }
  }
  const clear = async () => {
    setClearing(false)
    try {
      await props.roam.call('canvas.clear', at())
      history.forget()
      noteHistory()
    } catch (error) {
      roamNotice('The board was not cleared.', error)
    }
  }
  /** What was last sent without an answer: sent again it is the same request, and starts one run. */
  let unanswered: Readonly<{ id: string; what: string }> | undefined
  const send = async () => {
    const text = note().trim()
    const message = { ...at(), region: viewport(), ...(text ? { note: text } : {}) }
    const what = JSON.stringify([message, items()])
    if (unanswered?.what !== what) unanswered = { id: newId(), what }
    setSending(true)
    try {
      await props.roam.call('canvas.send', { ...message, requestId: unanswered.id })
      unanswered = undefined
      setNote('')
    } catch (error) {
      roamNotice('The board was not sent to the agent.', error)
    } finally {
      setSending(false)
    }
  }

  const sketch = (value: RoamCanvasOps['canvas.sketch']['input']['sketch']) =>
    lossy(props.roam.call('canvas.sketch', { ...at(), sketch: value }))

  const down = (event: PointerEvent) => {
    if (!surface || drag || writing()) return
    const from = pointAt(event)
    const pan = event.button === 1 || !canDraw()
    if (event.button !== 0 && !pan) return
    surface.setPointerCapture(event.pointerId)
    if (tool() === 'text' && !pan) return
    if (pan) drag = { kind: 'pan', x: event.clientX, y: event.clientY, view: viewport() }
    else if (tool() === 'pencil') {
      drag = { kind: 'pencil', id: newId(), points: [from], told: 0 }
      setPen([from])
    } else if (tool() === 'eraser') {
      drag = { kind: 'eraser', items: new Set() }
      wipe(from)
    } else if (tool() === 'select') {
      const hit = itemAt(items().map(shown), from, 6 / view().zoom)
      // A second press on the same words edits them; touch has no double click of its own.
      const again = hit && lastPress?.id === hit.id && event.timeStamp - lastPress.at < 400
      lastPress = hit && { id: hit.id, at: event.timeStamp }
      setSelected(hit?.id)
      // The words open on release: the press itself would take the focus from their field.
      if (hit && again && hit.body.kind === 'text') drag = { kind: 'edit', item: hit }
      else
        drag = hit
          ? { kind: 'move', items: [hit], from, to: from, told: false }
          : { kind: 'pan', x: event.clientX, y: event.clientY, view: viewport() }
    } else {
      const kind = tool() as 'rect' | 'ellipse' | 'line'
      drag = { kind, id: newId(), from, to: from }
    }
  }
  const wipe = (point: BoardPoint) => {
    if (drag?.kind !== 'eraser') return
    const { items: wiped } = drag
    const hit = itemAt(
      items().filter(({ id }) => !wiped.has(id)),
      point,
      6 / view().zoom
    )
    if (hit) wiped.add(hit.id)
  }
  const move = (event: PointerEvent) => {
    if (!surface) return
    const point = pointAt(event)
    cursor = point
    const now = performance.now()
    const tell = now - lastPoint >= MOTION_MS && others().length > 0
    if (tell) lastPoint = now
    if (tell && access().live) lossy(props.roam.call('canvas.point', { ...at(), at: point }))
    if (!drag) return
    if (drag.kind === 'pan') {
      const { zoom } = view()
      setView({
        x: drag.view.x - (event.clientX - drag.x) / zoom,
        y: drag.view.y - (event.clientY - drag.y) / zoom,
        zoom,
      })
      lookSoon()
    } else if (drag.kind === 'pencil') {
      const last = drag.points.at(-1)!
      if (Math.hypot(point.x - last.x, point.y - last.y) * view().zoom < 2) return
      drag.points.push(point)
      setPen([...drag.points])
      if (tell) {
        const points = drag.points.slice(drag.told).flatMap(({ x, y }) => [x, y])
        drag.told = drag.points.length
        sketch({ kind: 'stroke', item: drag.id, style: style(), points })
      }
    } else if (drag.kind === 'eraser') wipe(point)
    else if (drag.kind === 'move') {
      drag.to = point
      const [dx, dy] = [point.x - drag.from.x, point.y - drag.from.y]
      setOffset({ x: dx, y: dy })
      if (!tell) return
      drag.told = true
      sketch({ kind: 'transform', placements: placements(drag.items, dx, dy) })
    } else if (drag.kind !== 'edit') {
      drag.to = point
      const item = shapeItem(drag.kind, drag.from, point, style(), drag.id)
      setPreview(item)
      if (tell && item) sketch({ kind: 'shape', item })
    }
  }
  /** What was dragged is where it was, here and for the others. */
  const putBack = (done: Extract<Drag, { kind: 'move' }>) => {
    setOffset({ x: 0, y: 0 })
    tellBack(done)
  }
  const tellBack = ({ items: held, told }: Extract<Drag, { kind: 'move' }>) => {
    if (told) sketch({ kind: 'transform', placements: placements(held, 0, 0) })
  }
  const up = (event: PointerEvent) => {
    const done = drag
    drag = undefined
    setPen([])
    setPreview(undefined)
    if (!done) {
      if (tool() === 'text' && event.type === 'pointerup' && canDraw() && !writing())
        setWriting({ at: pointAt(event), text: '' })
      return
    }
    const drew =
      done.kind === 'pencil' ||
      done.kind === 'rect' ||
      done.kind === 'ellipse' ||
      done.kind === 'line'
    if (event.type === 'pointercancel') {
      if (drew) sketch({ kind: 'cancel', item: done.id })
      if (done.kind === 'move') putBack(done)
      return
    }
    if (done.kind === 'pencil') {
      const point = done.points[0]!
      const points =
        done.points.length > 1 ? done.points : [point, { x: point.x + 0.1, y: point.y }]
      void add(strokeItems(points, style(), newId)).then(() =>
        sketch({ kind: 'end', item: done.id })
      )
    } else if (done.kind === 'eraser') void erase([...done.items])
    else if (done.kind === 'edit') rewrite(done.item)
    else if (done.kind === 'move') {
      const [dx, dy] = [done.to.x - done.from.x, done.to.y - done.from.y]
      if (Math.hypot(dx, dy) * view().zoom < 3) return putBack(done)
      const dropped = placements(done.items, dx, dy)
      setOffset({ x: 0, y: 0 })
      setMoved(
        (before) =>
          new Map([...before, ...dropped.map((one) => [one.item, { place: one }] as const)])
      )
      void change(dropped.map(({ item, x, y }) => ({ item, x, y }))).then((taken) => {
        // One that was taken shows here until the board says so itself.
        const lost = dropped.filter(({ item }) => !taken?.includes(item))
        if (lost.length === 0) return
        setMoved((before) => {
          const next = new Map(before)
          for (const { item } of lost) if (!next.get(item)?.who) next.delete(item)
          return next
        })
        if (!taken) tellBack(done)
      })
    } else if (done.kind !== 'pan') {
      const item = shapeItem(done.kind, done.from, done.to, style(), done.id)
      if (item) void add([item]).then(() => sketch({ kind: 'end', item: done.id }))
      else sketch({ kind: 'cancel', item: done.id })
    }
  }

  const zoomTo = (zoom: number, around?: BoardPoint) => {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
    const box = viewport()
    const fixed = around ?? { x: box.x + box.w / 2, y: box.y + box.h / 2 }
    const ratio = view().zoom / next
    setView({
      x: fixed.x - (fixed.x - view().x) * ratio,
      y: fixed.y - (fixed.y - view().y) * ratio,
      zoom: next,
    })
    lookSoon()
  }
  const wheel = (event: WheelEvent) => {
    event.preventDefault()
    if (event.ctrlKey || event.metaKey)
      return zoomTo(view().zoom * Math.exp(-event.deltaY / 200), pointAt(event))
    setView(({ x, y, zoom }) => ({ x: x + event.deltaX / zoom, y: y + event.deltaY / zoom, zoom }))
    lookSoon()
  }
  const fit = () => {
    const box = boundsOf(items())
    if (!box) return setView({ x: 0, y: 0, zoom: 1 })
    const zoom = Math.min(
      2,
      Math.max(ZOOM_MIN, Math.min(size().width / box.w, size().height / box.h))
    )
    setView({
      x: box.x - (size().width / zoom - box.w) / 2,
      y: box.y - (size().height / zoom - box.h) / 2,
      zoom,
    })
    lookSoon()
  }

  /** Shows an item on the board, selected and with the keyboard on it. */
  const pick = (item: BoardItem) => {
    const box = viewport()
    const inside =
      item.x >= box.x &&
      item.y >= box.y &&
      item.x + item.w <= box.x + box.w &&
      item.y + item.h <= box.y + box.h
    if (!inside) {
      const { zoom } = view()
      setView({ x: item.x + item.w / 2 - box.w / 2, y: item.y + item.h / 2 - box.h / 2, zoom })
      lookSoon()
    }
    setTool('select')
    setSelected(item.id)
    setAsList(false)
    flush()
    surface?.focus()
  }
  /** What a press with this tool draws, from the keyboard: it goes in the middle of the view. */
  const drawAtCenter = (kind: BoardTool) => {
    const box = viewport()
    const { zoom } = view()
    const middle = { x: box.x + box.w / 2, y: box.y + box.h / 2 }
    if (kind === 'text') return void setWriting({ at: middle, text: '' })
    if (kind !== 'rect' && kind !== 'ellipse' && kind !== 'line') return
    const [w, h] = [80 / zoom, 50 / zoom]
    const from = { x: middle.x - w, y: middle.y - h }
    const item = shapeItem(kind, from, { x: middle.x + w, y: middle.y + h }, style(), newId())
    if (!item) return
    setTool('select')
    setSelected(item.id)
    void add([item])
  }

  const rewrite = (item: BoardItem) => {
    if (item.body.kind === 'text' && canDraw())
      setWriting({ at: { x: item.x, y: item.y }, item: item.id, text: item.body.text })
  }
  const write = () => {
    const wrote = writing()
    if (!wrote) return
    setWriting(undefined)
    const text = wrote.text.trimEnd().slice(0, TEXT_MAX)
    const keep = () => setWriting((before) => before ?? wrote)
    if (wrote.item === undefined) {
      if (text.trim() !== '')
        void add([textItem(wrote.at, text, style(), newId())]).then((added) => added || keep())
      setTool('select')
      return
    }
    const item = items().find(({ id }) => id === wrote.item)
    if (!item || item.body.kind !== 'text' || item.body.text === text) return
    if (text.trim() === '') return void erase([item.id])
    const h = textLines(text, item.body.size, item.w).length * item.body.size * TEXT_LINE
    void change([{ item: item.id, text, h }]).then((taken) => taken || keep())
  }

  /** The board has the keyboard after a press on it or a tab to it, until the person goes elsewhere. */
  let engaged = false
  const engage = (event: PointerEvent) => {
    engaged = event.target instanceof Node && !!surface?.contains(event.target)
  }
  const key = (event: KeyboardEvent) => {
    if (!engaged || event.defaultPrevented) return
    // A press on the board gives the focus to nothing, or to the region around it that can take it.
    if (!surface || !(event.target instanceof Node) || !event.target.contains(surface)) return
    const command = event.metaKey || event.ctrlKey
    if (command && event.key.toLowerCase() === 'z' && canDraw()) {
      event.preventDefault()
      return void replay(event.shiftKey ? 'redo' : 'undo')
    }
    if (event.key === 'Escape') return void setSelected(undefined)
    if (event.key === 'Enter' && canDraw() && tool() !== 'select') {
      event.preventDefault()
      return drawAtCenter(tool())
    }
    const item = canDraw() ? selection() : undefined
    if (!item) {
      const far = (event.shiftKey ? 200 : 40) / view().zoom
      const to = {
        ArrowLeft: [-far, 0],
        ArrowRight: [far, 0],
        ArrowUp: [0, -far],
        ArrowDown: [0, far],
      }[event.key]
      if (!to || command || event.altKey) return
      event.preventDefault()
      setView(({ x, y, zoom }) => ({ x: x + to[0]!, y: y + to[1]!, zoom }))
      return lookSoon()
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      return void erase([item.id])
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      return rewrite(item)
    }
    const step = event.shiftKey ? 50 : 10
    const by = {
      ArrowLeft: { x: item.x - step },
      ArrowRight: { x: item.x + step },
      ArrowUp: { y: item.y - step },
      ArrowDown: { y: item.y + step },
    }[event.key]
    if (!by) return
    event.preventDefault()
    void change([{ item: item.id, ...by }])
  }

  const authorOf = (item: BoardItem) => {
    if (item.author.kind === 'agent') return 'Agent'
    if (item.author.kind === 'person' && item.author.person === props.person) return 'You'
    return here().find((viewer) => sameCaller(viewer.by, item.author))?.name || 'Someone else'
  }

  const list = () => (
    <div ref={keepFocus} class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <Show when={canDraw()}>
        <form
          class="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const text = words().trim()
            if (!text) return
            const { x, y, w, h } = viewport()
            setWords('')
            typeOn(event.currentTarget)
            void add([textItem({ x: x + w / 3, y: y + h / 3 }, text, style(), newId())]).then(
              (added) => added || setWords((before) => before || text)
            )
          }}
        >
          <Input
            class="min-w-0 flex-1"
            aria-label="Text to add"
            placeholder="Add text to the board"
            maxlength={TEXT_MAX}
            value={words()}
            onInput={(event) => setWords(event.currentTarget.value)}
          />
          <Button type="submit" variant="outline" disabled={words().trim() === ''}>
            Add
          </Button>
        </form>
      </Show>
      <ItemGroup aria-label="Board items">
        <For
          each={items()}
          fallback={<ItemGroupEntry>Nothing is on this board yet.</ItemGroupEntry>}
        >
          {(item) => (
            <ItemGroupEntry
              variant="outline"
              trailing={
                <Show when={canDraw()}>
                  <ActionButton
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Select on the board"
                    aria-label={`Select ${describeItem(item)} on the board`}
                    onClick={() => pick(item)}
                  >
                    <MousePointer2 aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Erase"
                    aria-label={`Erase ${describeItem(item)}`}
                    onClick={() => void erase([item.id])}
                  >
                    <Trash2 aria-hidden="true" />
                  </ActionButton>
                </Show>
              }
            >
              <ItemTitle>{describeItem(item)}</ItemTitle>
              <ItemDescription>{authorOf(item)}</ItemDescription>
            </ItemGroupEntry>
          )}
        </For>
      </ItemGroup>
    </div>
  )

  return (
    <section class="relative flex h-full min-h-0 flex-col bg-background" aria-label={props.name}>
      <Show when={!read() && !ended()}>
        <LoadingBar label="Opening the board" />
      </Show>
      <div class="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <Show
          when={access().draw}
          fallback={
            <Show when={read() && !ended()}>
              <Badge variant="secondary">
                <Eye aria-hidden="true" /> View only
              </Badge>
            </Show>
          }
        >
          <ToggleGroup
            aria-label="Tool"
            size="icon-sm"
            value={tool()}
            onChange={(next: string | null) => setTool((next as BoardTool | null) ?? 'select')}
          >
            <For each={TOOLS}>
              {(one) => (
                <ToggleGroupItem
                  value={one.tool}
                  aria-label={one.label}
                  title={one.label}
                  disabled={!canDraw()}
                >
                  <one.icon aria-hidden="true" />
                </ToggleGroupItem>
              )}
            </For>
          </ToggleGroup>
          <Popover>
            <PopoverTrigger
              as={ActionButton}
              variant="ghost"
              size="icon-sm"
              tooltip="Color and line"
              aria-label="Color and line"
            >
              <Palette aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent class="w-56">
              <div class="flex flex-col gap-3">
                <ToggleGroup
                  aria-label="Color"
                  size="icon-sm"
                  class="flex-wrap"
                  value={drawColor()}
                  onChange={(next: string | null) => {
                    if (!next) return
                    setColor(next as BoardColor)
                    const item = selection()
                    if (item) void change([{ item: item.id, color: next as BoardColor }])
                  }}
                >
                  <For each={COLORS}>
                    {(one) => (
                      <ToggleGroupItem value={one.color} aria-label={one.label} title={one.label}>
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <circle cx="8" cy="8" r="6" class={BOARD_FILL[one.color]} />
                        </svg>
                      </ToggleGroupItem>
                    )}
                  </For>
                </ToggleGroup>
                <ToggleGroup
                  aria-label="Line"
                  size="sm"
                  value={stroke()}
                  onChange={(next: string | null) => {
                    if (!next) return
                    setStroke(next as BoardStroke)
                    const item = selection()
                    if (item) void change([{ item: item.id, stroke: next as BoardStroke }])
                  }}
                >
                  <For each={STROKES}>
                    {(one) => <ToggleGroupItem value={one.stroke}>{one.label}</ToggleGroupItem>}
                  </For>
                </ToggleGroup>
              </div>
            </PopoverContent>
          </Popover>
          <div class="flex items-center gap-1">
            <ActionButton
              variant="ghost"
              size="icon-sm"
              tooltip="Undo your last change"
              aria-label="Undo"
              disabled={!undoable().undo || !canDraw()}
              onClick={() => void replay('undo')}
            >
              <Undo2 aria-hidden="true" />
            </ActionButton>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              tooltip="Redo"
              aria-label="Redo"
              disabled={!undoable().redo || !canDraw()}
              onClick={() => void replay('redo')}
            >
              <Redo2 aria-hidden="true" />
            </ActionButton>
          </div>
          <Show when={selection()}>
            {(item) => (
              <ActionButton
                variant="ghost"
                size="icon-sm"
                tooltip="Erase the selected item"
                aria-label="Erase the selected item"
                disabled={!canDraw()}
                onClick={() => void erase([item().id])}
              >
                <Trash2 aria-hidden="true" />
              </ActionButton>
            )}
          </Show>
        </Show>
        <div class="ms-auto flex items-center gap-1">
          <Show when={read() && !access().live && !ended()}>
            <Badge variant="warning">Reconnecting</Badge>
          </Show>
          <RoamPeople label="Also here" views={others()} />
          <ActionButton
            variant="ghost"
            size="icon-sm"
            tooltip={asList() ? 'Show the board' : 'Show as a list'}
            aria-label="Show as a list"
            aria-pressed={asList() ? 'true' : 'false'}
            onClick={() => setAsList((before) => !before)}
          >
            <List aria-hidden="true" />
          </ActionButton>
          <Show when={access().clear}>
            <Button
              variant="ghost"
              size="sm"
              disabled={items().length === 0 || !access().live || ended() !== undefined}
              onClick={() => setClearing(true)}
            >
              Clear
            </Button>
          </Show>
        </div>
      </div>

      <Show
        when={!ended()}
        fallback={
          <EmptyState
            icon={<LockKeyhole aria-hidden="true" />}
            title={
              ended() === 'revoked' ? 'This board is no longer shared with you' : 'The board closed'
            }
            detail={
              ended() === 'revoked'
                ? 'Someone removed your access or deleted it. Ask the session’s owner to share it again.'
                : 'Pi Roam ended the connection. Open the board again to go on.'
            }
          />
        }
      >
        <Show when={asList()}>{list()}</Show>
        <div class={cn('relative min-h-0 flex-1', { hidden: asList() })}>
          <svg
            ref={(element) => {
              surface = element
              // No shared component is a drawing surface, so it takes the keyboard itself.
              element.setAttribute('tabindex', '0')
              element.addEventListener('focus', () => (engaged = true))
              // With something selected Escape only lets go of it, and does not close the view.
              element.addEventListener('keydown', (event) => {
                if (event.key !== 'Escape' || event.target !== element || !selected()) return
                event.stopPropagation()
                setSelected(undefined)
              })
              element.addEventListener('wheel', wheel, { passive: false })
              element.addEventListener('pointerdown', down)
              element.addEventListener('pointermove', move)
              element.addEventListener('pointerup', up)
              element.addEventListener('pointercancel', up)
            }}
            class={cn('size-full touch-none select-none focus-visible:-outline-offset-2', {
              'cursor-crosshair': canDraw() && tool() !== 'select',
            })}
            viewBox={`${viewport().x} ${viewport().y} ${viewport().w} ${viewport().h}`}
            preserveAspectRatio="xMinYMin meet"
            role="group"
            aria-label={`${props.name}, ${items().length} items${selection() ? `, ${describeItem(selection()!)} selected` : ''}. Use the list for their text.`}
            aria-description="Arrow keys move the selected item, or the view when none is."
          >
            <For each={items()}>{(item) => <BoardShape item={shown(item)} />}</For>
            <For each={drafts()}>{(item) => <BoardShape item={item} />}</For>
            <Show when={preview()}>{(item) => <BoardShape item={item()} />}</Show>
            <Show when={pen().length > 0}>
              <BoardStrokeLine
                points={pen().flatMap(({ x, y }) => [x, y])}
                color={drawColor()}
                stroke={stroke()}
              />
            </Show>
            <For each={sketches()}>
              {(one) => (
                <g opacity="0.6">
                  <Show
                    when={one.shape}
                    fallback={
                      <BoardStrokeLine
                        points={one.points ?? []}
                        color={one.color}
                        stroke={one.stroke}
                      />
                    }
                  >
                    {(item) => <BoardShape item={item()} />}
                  </Show>
                </g>
              )}
            </For>
            <Show when={selection()}>
              {(item) => (
                <rect
                  class="stroke-ring"
                  fill="none"
                  stroke-dasharray={`${4 / view().zoom}`}
                  stroke-width={1.5 / view().zoom}
                  x={shown(item()).x - 6 / view().zoom}
                  y={shown(item()).y - 6 / view().zoom}
                  width={item().w + 12 / view().zoom}
                  height={item().h + 12 / view().zoom}
                />
              )}
            </Show>
            <For each={others()}>
              {(viewer, index) => {
                const place = () => cursors().get(viewer.tab) ?? viewer.cursor
                const tint = () => COLORS[2 + (index() % 5)]!.color
                return (
                  <Show when={place()}>
                    {(point) => (
                      <g
                        transform={`translate(${point().x} ${point().y}) scale(${1 / view().zoom})`}
                        class="pointer-events-none"
                      >
                        <path
                          d="M0 0 L0 14 L4 10.5 L6.5 16 L9 15 L6.5 9.5 L11.5 9.5 Z"
                          class={['stroke-background', BOARD_FILL[tint()]]}
                        />
                        <text x="14" y="22" font-size="12" class={BOARD_FILL[tint()]}>
                          {viewer.name || 'Agent'}
                        </text>
                      </g>
                    )}
                  </Show>
                )
              }}
            </For>
            <Show when={writing()}>
              {(wrote) => (
                <foreignObject
                  x={wrote().at.x}
                  y={wrote().at.y}
                  width={280 / view().zoom}
                  height={120 / view().zoom}
                >
                  <Textarea
                    ref={(element: HTMLTextAreaElement) => queueMicrotask(() => element.focus())}
                    aria-label="Text on the board"
                    rows={3}
                    maxlength={TEXT_MAX}
                    value={wrote().text}
                    onInput={(event) => {
                      const text = event.currentTarget.value
                      setWriting((before) => (before ? { ...before, text } : before))
                    }}
                    onBlur={write}
                    onKeyDown={(event) => {
                      event.stopPropagation()
                      const done = event.key === 'Enter' && (event.metaKey || event.ctrlKey)
                      if (event.key === 'Escape') setWriting(undefined)
                      if (done) write()
                      if (event.key === 'Escape' || done) surface?.focus()
                    }}
                  />
                </foreignObject>
              )}
            </Show>
          </svg>
          <Show when={read() && items().length === 0 && drafts().length === 0 && !writing()}>
            <div class="pointer-events-none absolute inset-0 grid place-items-center">
              <p class="text-sm text-muted-foreground">
                {canDraw() ? 'Pick a tool and start drawing' : 'Nothing is on this board yet'}
              </p>
            </div>
          </Show>
          <div class="absolute end-3 bottom-3 flex items-center gap-1 rounded-lg border border-border bg-popover p-1">
            <ActionButton
              variant="ghost"
              size="icon-xs"
              tooltip="Zoom out"
              tooltipSide="top"
              aria-label="Zoom out"
              onClick={() => zoomTo(view().zoom / 1.25)}
            >
              <Minus aria-hidden="true" />
            </ActionButton>
            <span class="min-w-10 text-center text-xs text-muted-foreground tabular-nums">
              {Math.round(view().zoom * 100)}%
            </span>
            <ActionButton
              variant="ghost"
              size="icon-xs"
              tooltip="Zoom in"
              tooltipSide="top"
              aria-label="Zoom in"
              onClick={() => zoomTo(view().zoom * 1.25)}
            >
              <Plus aria-hidden="true" />
            </ActionButton>
            <ActionButton
              variant="ghost"
              size="icon-xs"
              tooltip="Fit everything"
              tooltipSide="top"
              aria-label="Fit everything"
              onClick={fit}
            >
              <Maximize aria-hidden="true" />
            </ActionButton>
          </div>
        </div>
        <Show when={props.agentRuns}>
          <form
            class="flex items-center gap-2 border-t border-border p-2"
            onSubmit={(event) => {
              event.preventDefault()
              void send()
            }}
          >
            <Input
              class="min-w-0 flex-1"
              aria-label="Note to the agent"
              placeholder="Ask the agent about this view"
              maxlength={4000}
              value={note()}
              onInput={(event) => setNote(event.currentTarget.value)}
            />
            <ActionButton
              type="submit"
              size="icon-sm"
              tooltip="Send what is on screen to the agent"
              tooltipSide="top"
              aria-label="Send the view to the agent"
              loading={sending()}
              disabled={!access().live || items().length === 0}
            >
              <SendHorizontal aria-hidden="true" />
            </ActionButton>
          </form>
        </Show>
      </Show>

      <AlertDialog open={clearing()} onOpenChange={setClearing}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear the board?</AlertDialogTitle>
            <AlertDialogDescription>
              Everyone’s drawings are removed. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => void clear()}
            >
              Clear the board
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
