// A file or link dropped where nothing takes it makes a webview open it in place of the page. In
// the desktop app that page is the whole window, so the window refuses such a drop instead.

type DropWindow = Pick<Window, 'addEventListener'>

type DropPlace = Readonly<{
  tagName?: string
  type?: string
  isContentEditable?: boolean
  readOnly?: boolean
  disabled?: boolean
}>

const TEXT_FIELDS = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])

const placeOf = (event: Event) => (event.composedPath()[0] ?? {}) as DropPlace

const isFileField = ({ tagName, type, disabled }: DropPlace) =>
  tagName === 'INPUT' && type === 'file' && !disabled

const takesText = (place: DropPlace) =>
  place.isContentEditable === true ||
  ((place.tagName === 'TEXTAREA' ||
    (place.tagName === 'INPUT' && TEXT_FIELDS.has(place.type ?? ''))) &&
    !place.readOnly &&
    !place.disabled)

function refuseUntaken(event: Event): void {
  const drag = event as DragEvent
  // Whoever takes a drop prevents its default, so this runs last and leaves those alone.
  if (drag.defaultPrevented || !drag.dataTransfer) return
  const { types } = drag.dataTransfer
  const files = types.includes('Files')
  if (!files && !types.includes('text/uri-list')) return
  const place = placeOf(drag)
  if (isFileField(place) || (!files && takesText(place))) return
  // An editor learns of its files only at the drop, so a text field is refused no sooner.
  if (drag.type === 'dragover' && takesText(place)) return
  drag.preventDefault()
  if (drag.type === 'dragover') drag.dataTransfer.dropEffect = 'none'
}

/** Refuses dropped files and links that no part of the page took. Text fields still take links. */
export function startDropGuard(target: DropWindow = window): void {
  target.addEventListener('dragover', refuseUntaken)
  target.addEventListener('drop', refuseUntaken)
}
