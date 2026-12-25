// The lane's page agent: a constant script in an isolated world of every frame of the lane (the
// main frame, its in-process frames, and each out-of-process frame's session) that reports what a
// headless screencast cannot show, and applies the pane's answer. A frame's agent reports in its
// own frame's coordinates; the engine places them on the page.
//
// - `<select>` and the date, time and colour inputs open popups Chrome draws outside the page, so
//   they never reach the screencast. The agent stops the native popup, focuses the control and
//   reports its options; the pane draws an Adea popover, and the choice comes back through
//   `commit`, which sets the value and fires `input` and `change` as a person's choice would.
// - The pointer's cursor (the canvas mirrors it), worked out as Chrome does for `auto`: an I-beam
//   over selectable text and in text fields, a hand over links. And whether a wheel there
//   scrolls the document (the pane only scrolls ahead of the lane when it does).
// - The page's background colour (main frame only), which fills a strip the pane's early scroll
//   reveals.
//
// The world is isolated: the page's scripts cannot see the agent, its binding or its commit
// function, and everything it reports is page data the engine validates and bounds.

export const LANE_AGENT_WORLD = 'adea-lane-agent'
export const LANE_AGENT_BINDING = '__adeaLaneReport'
/** Options one drop-down reports: every time zone fits (more than 400), a runaway list does not. */
const POPUP_OPTIONS_MAX = 1000

/** Plain JavaScript, run in every new document of every frame of the lane. */
export const LANE_AGENT_SCRIPT = `(() => {
  if (globalThis.__adeaLaneAgent) return;
  const top = window.top === window;
  const binding = globalThis.${LANE_AGENT_BINDING};
  if (typeof binding !== 'function') return;
  globalThis.__adeaLaneAgent = true;
  const report = (value) => { try { binding(JSON.stringify(value)); } catch (error) {} };
  const POPUP_INPUTS = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color']);
  const mac = /Mac/.test(navigator.platform);
  let popup;
  let popupId = 0;
  const isPopupControl = (element) =>
    (element instanceof HTMLSelectElement && !element.multiple && element.size <= 1) ||
    (element instanceof HTMLInputElement && POPUP_INPUTS.has(element.type) && !element.readOnly);
  const rectOf = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const openPopup = (element) => {
    popupId += 1;
    const id = 'p' + popupId;
    popup = { id, ref: new WeakRef(element) };
    if (element instanceof HTMLSelectElement) {
      const options = Array.from(element.options).slice(0, ${POPUP_OPTIONS_MAX}).map((option, index) => ({
        index,
        label: String(option.label || option.text || '').slice(0, 120),
        disabled: option.disabled || Boolean(option.parentElement && option.parentElement.disabled),
        group: option.parentElement instanceof HTMLOptGroupElement ? String(option.parentElement.label).slice(0, 120) : '',
      }));
      report({ kind: 'popup', id, control: 'select', rect: rectOf(element), selectedIndex: element.selectedIndex, options });
      return;
    }
    report({
      kind: 'popup', id, control: element.type, rect: rectOf(element),
      value: String(element.value).slice(0, 64),
      min: String(element.min || '').slice(0, 64),
      max: String(element.max || '').slice(0, 64),
      step: String(element.step || '').slice(0, 32),
    });
  };
  // Outside a web component an event names the component: the path starts at the element in it.
  const targetOf = (event) => event.composedPath()[0];
  const controlAt = (target) =>
    target instanceof Element ? target.closest('select, input') : null;
  document.addEventListener('mousedown', (event) => {
    const element = controlAt(targetOf(event));
    if (!element || event.button !== 0 || element.disabled || !isPopupControl(element)) return;
    // The native popup would open where the screencast cannot show it, and keep the keyboard.
    event.preventDefault();
    element.focus();
    openPopup(element);
  }, true);
  document.addEventListener('keydown', (event) => {
    // Chrome's window does this, and a headless page has none.
    if (event.key === 'Escape' && document.fullscreenElement) {
      event.preventDefault();
      document.exitFullscreen().catch(() => {});
      return;
    }
    const element = targetOf(event);
    if (!element || !isPopupControl(element)) return;
    const select = element instanceof HTMLSelectElement;
    const opens =
      event.key === 'F4' ||
      (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) ||
      (select && event.key === ' ') ||
      (select && mac && (event.key === 'ArrowDown' || event.key === 'ArrowUp'));
    if (!opens) return;
    event.preventDefault();
    openPopup(element);
  }, true);
  globalThis.__adeaLaneCommit = (id, choice) => {
    const element = popup && popup.id === id ? popup.ref.deref() : undefined;
    popup = undefined;
    if (!element || !element.isConnected || element.disabled) return false;
    if (element instanceof HTMLSelectElement) {
      const index = Number(choice && choice.index);
      if (!Number.isInteger(index) || index < 0 || index >= element.options.length) return false;
      if (element.options[index].disabled || element.selectedIndex === index) return element.selectedIndex === index;
      element.selectedIndex = index;
    } else {
      const value = String(choice && choice.value);
      if (element.value === value) return true;
      element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  globalThis.__adeaLaneSelection = () => {
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && typeof active.selectionStart === 'number')
      return active.value.slice(active.selectionStart, active.selectionEnd || active.selectionStart);
    const selection = getSelection();
    return selection ? String(selection) : '';
  };
  const scrollsDocument = (element) => {
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      const style = getComputedStyle(node);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return false;
    }
    return true;
  };
  // Whether the point is on a glyph of a text node (the character on either side of the caret
  // there), as Chrome's own I-beam test is: empty space beside text keeps the arrow.
  const overText = (x, y) => {
    let node;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const caret = document.caretPositionFromPoint(x, y);
      if (caret) { node = caret.offsetNode; offset = caret.offset; }
    } else if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      if (range) { node = range.startContainer; offset = range.startOffset; }
    }
    if (!node || node.nodeType !== 3 || !/\\S/.test(node.data)) return false;
    const range = document.createRange();
    for (const start of [offset - 1, offset]) {
      if (start < 0 || start >= node.data.length) continue;
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      for (const rect of range.getClientRects())
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return true;
    }
    return false;
  };
  const TEXT_INPUTS = /^(text|search|email|url|tel|password|number|)$/;
  const cursorOf = (element, x, y) => {
    const style = getComputedStyle(element);
    const cursor = style.cursor || 'auto';
    if (cursor !== 'auto') return cursor;
    if (element.closest('a[href]')) return 'pointer';
    if (element.isContentEditable || (element instanceof HTMLTextAreaElement) ||
        (element instanceof HTMLInputElement && TEXT_INPUTS.test(element.type))) return 'text';
    if (style.userSelect !== 'none' && overText(x, y)) return 'text';
    return 'default';
  };
  let last = '';
  let lastAt = 0;
  let reportedAt = 0;
  let pending;
  let latest;
  const pointerAt = () => {
    pending = undefined;
    lastAt = performance.now();
    const element = latest && latest.target instanceof Element ? latest.target : null;
    if (!element) return;
    const value = {
      kind: 'pointer',
      cursor: cursorOf(element, latest.clientX, latest.clientY),
      scrollsDocument: scrollsDocument(element),
    };
    const key = value.cursor + '|' + value.scrollsDocument;
    // Said again now and then while the pointer moves: another frame's agent may have set the
    // cursor since, and a page is not told that the pointer came back from a cross-site frame.
    if (key === last && lastAt - reportedAt < 100) return;
    last = key;
    reportedAt = lastAt;
    report(value);
  };
  document.addEventListener('mousemove', (event) => {
    latest = { target: targetOf(event), clientX: event.clientX, clientY: event.clientY };
    if (pending !== undefined) return;
    // At most one read every 40 ms, and always one after the pointer comes to rest.
    const wait = Math.max(0, 40 - (performance.now() - lastAt));
    if (wait === 0) pointerAt();
    else pending = setTimeout(pointerAt, wait);
  }, { capture: true, passive: true });
  const background = () => {
    const pick = (element) => element ? getComputedStyle(element).backgroundColor : '';
    const transparent = (value) => !value || value === 'transparent' || /rgba\\(.*,\\s*0\\)$/.test(value);
    const body = pick(document.body);
    const root = pick(document.documentElement);
    report({ kind: 'page', background: !transparent(body) ? body : !transparent(root) ? root : '' });
  };
  if (!top) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', background, { once: true });
  else background();
  addEventListener('load', background, { once: true });
})()`

/** CSS cursor keywords the canvas mirrors; anything else (a `url()` cursor) shows as default. */
const CURSORS = new Set([
  'default',
  'pointer',
  'text',
  'vertical-text',
  'crosshair',
  'move',
  'grab',
  'grabbing',
  'not-allowed',
  'no-drop',
  'wait',
  'progress',
  'help',
  'context-menu',
  'cell',
  'copy',
  'alias',
  'all-scroll',
  'col-resize',
  'row-resize',
  'n-resize',
  's-resize',
  'e-resize',
  'w-resize',
  'ne-resize',
  'nw-resize',
  'se-resize',
  'sw-resize',
  'ew-resize',
  'ns-resize',
  'nesw-resize',
  'nwse-resize',
  'zoom-in',
  'zoom-out',
  'none',
])

/** A reported cursor as a keyword the canvas can show: `url(x), pointer` keeps its fallback. */
export function laneCursor(value: unknown): string {
  if (typeof value !== 'string') return 'default'
  const fallback = value.split(',').at(-1)?.trim().toLowerCase() ?? ''
  return CURSORS.has(fallback) ? fallback : 'default'
}

/** A computed background colour, kept only in the `rgb()`/`rgba()` form browsers report. */
export function laneBackground(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined
  return /^rgba?\(\s*\d{1,3}(\s*,\s*\d{1,3}){2}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/.test(value)
    ? value
    : undefined
}

const POPUP_CONTROLS = new Set([
  'select',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
  'color',
])

type LanePopupOption = Readonly<{
  index: number
  label: string
  disabled: boolean
  group: string
}>

type LanePopup = Readonly<{
  kind: 'popup'
  id: string
  control: string
  rect: Readonly<{ x: number; y: number; width: number; height: number }>
  selectedIndex?: number
  options?: readonly LanePopupOption[]
  value?: string
  min?: string
  max?: string
  step?: string
}>

export type LaneAgentReport =
  | Readonly<{ kind: 'pointer'; cursor: string; scrollsDocument: boolean }>
  | Readonly<{ kind: 'page'; background?: string }>
  | LanePopup

const MAX_REPORT_CHARS = 512 * 1024

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''
const finiteIn = (value: unknown, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : 0

/** A binding payload from the agent as a bounded, typed report, or undefined when malformed. */
export function parseLaneAgentReport(payload: unknown): LaneAgentReport | undefined {
  if (typeof payload !== 'string' || payload.length > MAX_REPORT_CHARS) return undefined
  let value: Record<string, unknown>
  try {
    const parsed = JSON.parse(payload) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    value = parsed as Record<string, unknown>
  } catch {
    return undefined
  }
  if (value.kind === 'pointer')
    return {
      kind: 'pointer',
      cursor: laneCursor(value.cursor),
      scrollsDocument: value.scrollsDocument !== false,
    }
  if (value.kind === 'page') {
    const background = laneBackground(value.background)
    return background ? { kind: 'page', background } : { kind: 'page' }
  }
  if (value.kind !== 'popup') return undefined
  const id = value.id
  const control = value.control
  if (typeof id !== 'string' || !/^p\d{1,9}$/.test(id)) return undefined
  if (typeof control !== 'string' || !POPUP_CONTROLS.has(control)) return undefined
  const rect = (value.rect ?? {}) as Record<string, unknown>
  const base = {
    kind: 'popup' as const,
    id,
    control,
    rect: {
      x: finiteIn(rect.x, -100_000, 100_000),
      y: finiteIn(rect.y, -100_000, 100_000),
      width: finiteIn(rect.width, 0, 100_000),
      height: finiteIn(rect.height, 0, 100_000),
    },
  }
  if (control === 'select') {
    const options = (Array.isArray(value.options) ? value.options : [])
      .slice(0, POPUP_OPTIONS_MAX)
      .flatMap((entry, index) => {
        if (!entry || typeof entry !== 'object') return []
        const option = entry as Record<string, unknown>
        return [
          {
            index,
            label: text(option.label, 120),
            disabled: option.disabled === true,
            group: text(option.group, 120),
          },
        ]
      })
    const selected = value.selectedIndex
    return {
      ...base,
      options,
      selectedIndex: typeof selected === 'number' && Number.isInteger(selected) ? selected : -1,
    }
  }
  return {
    ...base,
    value: text(value.value, 64),
    min: text(value.min, 64),
    max: text(value.max, 64),
    step: text(value.step, 32),
  }
}

/** A popup choice from the pane, checked before it becomes a commit call's argument. */
export function popupChoice(value: unknown): { index: number } | { value: string } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.index === 'number' &&
    Number.isInteger(record.index) &&
    record.index >= 0 &&
    record.index < POPUP_OPTIONS_MAX
  )
    return { index: record.index }
  // Date, time, week, month and colour values: digits, letters, `-`, `:`, `.`, `T`, `W`, `#`.
  if (
    typeof record.value === 'string' &&
    record.value.length <= 64 &&
    /^[0-9A-Za-z:.#-]*$/.test(record.value)
  )
    return { value: record.value }
  return undefined
}
