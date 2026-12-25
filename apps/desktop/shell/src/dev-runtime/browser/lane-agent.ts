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
// - A text field's `<datalist>`, whose list Chrome also draws outside the page: its matches are
//   reported as the person types, and the pane's pick comes back through `commit`.
// - The bubble that says why a form was not sent ("Please fill out this field").
// - Text the page put on the clipboard (its own Copy button): a headless browser has a clipboard
//   nobody else reads, so the pane puts the text on the person's.
// - The page's background colour (main frame only), which fills a strip the pane's early scroll
//   reveals.
//
// The world is isolated: the page's scripts cannot see the agent, its binding or its commit
// function, and everything it reports is page data the engine validates and bounds.

export const LANE_AGENT_WORLD = 'adea-lane-agent'
export const LANE_AGENT_BINDING = '__adeaLaneReport'
/** Matches one `<datalist>` reports at a time: the list narrows as the person types. */
const SUGGESTIONS_MAX = 50
/** The most text one copy carries to the person's clipboard. */
const COPY_CHARS_MAX = 480_000
/** The event the page's own world names a clipboard write with, for the agent beside it. */
const COPY_EVENT = 'adea-lane-copy'

/**
 * Runs in the page's own world, the only one that sees its clipboard calls: each one still does
 * what it does, and its text is named to the agent. A page can only claim a copy it could make.
 */
export const LANE_COPY_SCRIPT = `(() => {
  if (typeof Clipboard === 'undefined') return;
  const tell = (text) => {
    if (typeof text === 'string' && text) document.dispatchEvent(new CustomEvent('${COPY_EVENT}', { detail: text }));
  };
  const watch = (name, read) => {
    const native = Clipboard.prototype[name];
    if (typeof native !== 'function') return;
    Clipboard.prototype[name] = new Proxy(native, {
      apply(target, self, args) {
        const pressed = navigator.userActivation && navigator.userActivation.isActive;
        const done = Reflect.apply(target, self, args);
        done.then(() => read(args[0])).catch(() => {});
        // The headless shell refuses every write, also right after a press, where Chrome never
        // does. The text reaches the person's clipboard, so the page may say it was copied.
        return pressed ? done.catch((error) => {
          if (!error || error.name !== 'NotAllowedError') throw error;
          return read(args[0]);
        }) : done;
      },
    });
  };
  watch('writeText', (text) => tell(String(text)));
  watch('write', async (items) => {
    for (const item of items)
      if (item.types.includes('text/plain')) return tell(await (await item.getType('text/plain')).text());
  });
})()`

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
  // A field's datalist, as Chrome lists it: the options whose value or label holds what is typed.
  const LISTED = /^(text|search|email|url|tel|number|)$/;
  const listed = (element) =>
    element instanceof HTMLInputElement && LISTED.test(element.type) && !element.readOnly &&
    !element.disabled && element.list ? element : null;
  let suggesting = false;
  const stopSuggesting = () => {
    if (!suggesting) return;
    suggesting = false;
    popup = undefined;
    report({ kind: 'suggest', id: '', rect: { x: 0, y: 0, width: 0, height: 0 }, options: [] });
  };
  const suggest = (element) => {
    const typed = element.value.toLowerCase();
    const matches = Array.from(element.list.options)
      .filter((option) => !option.disabled && option.value && option.value !== element.value &&
        (option.value.toLowerCase().includes(typed) || String(option.label).toLowerCase().includes(typed)))
      .slice(0, ${SUGGESTIONS_MAX});
    if (matches.length === 0) { stopSuggesting(); return; }
    popupId += 1;
    const id = 'p' + popupId;
    suggesting = true;
    popup = { id, ref: new WeakRef(element), values: matches.map((option) => option.value) };
    report({
      kind: 'suggest', id, rect: rectOf(element),
      options: matches.map((option) => ({
        value: option.value.slice(0, 120),
        label: option.label && option.label !== option.value ? String(option.label).slice(0, 120) : '',
      })),
    });
  };
  document.addEventListener('click', (event) => {
    const element = event.isTrusted ? listed(targetOf(event)) : null;
    if (element) suggest(element);
    else stopSuggesting();
  }, true);
  document.addEventListener('input', (event) => {
    const element = event.isTrusted ? listed(targetOf(event)) : null;
    if (element) suggest(element);
    else stopSuggesting();
  }, true);
  document.addEventListener('keydown', (event) => {
    const element = event.key === 'ArrowDown' && !suggesting ? listed(targetOf(event)) : null;
    if (element) suggest(element);
    else if (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') stopSuggesting();
  }, true);
  document.addEventListener('focusout', stopSuggesting, true);
  // Chrome names the first field that stops a form and moves the focus there. A page that only
  // asks whether its fields are valid moves nothing, and one that says it itself prevents this.
  let invalid = [];
  document.addEventListener('invalid', (event) => {
    invalid.push({ event, element: targetOf(event) });
    if (invalid.length > 1) return;
    setTimeout(() => {
      const told = invalid.find((entry) => !entry.event.defaultPrevented);
      invalid = [];
      const element = told && told.element;
      if (!element || !element.matches(':focus') || !element.validationMessage) return;
      report({ kind: 'notice', rect: rectOf(element), text: String(element.validationMessage).slice(0, 300) });
    }, 0);
  }, true);
  const copied = (text) => {
    if (text) report({ kind: 'copied', text: String(text).slice(0, ${COPY_CHARS_MAX}) });
  };
  document.addEventListener('${COPY_EVENT}', (event) => {
    event.stopImmediatePropagation();
    copied(event.detail);
  }, true);
  // execCommand('copy'), and a page that puts its own text on a copy.
  addEventListener('copy', (event) => {
    copied(event.defaultPrevented ? event.clipboardData && event.clipboardData.getData('text/plain') : globalThis.__adeaLaneSelection());
  });
  globalThis.__adeaLaneCommit = (id, choice) => {
    const element = popup && popup.id === id ? popup.ref.deref() : undefined;
    const values = popup && popup.id === id ? popup.values : undefined;
    popup = undefined;
    suggesting = false;
    if (!element || !element.isConnected || element.disabled) return false;
    if (element instanceof HTMLSelectElement) {
      const index = Number(choice && choice.index);
      if (!Number.isInteger(index) || index < 0 || index >= element.options.length) return false;
      if (element.options[index].disabled || element.selectedIndex === index) return element.selectedIndex === index;
      element.selectedIndex = index;
    } else {
      const value = values ? values[Number(choice && choice.index)] : String(choice && choice.value);
      if (value === undefined) return false;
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

type LaneRect = Readonly<{ x: number; y: number; width: number; height: number }>

/** The `<datalist>` matches of the field being typed in; no options closes the list. */
type LaneSuggestions = Readonly<{
  kind: 'suggest'
  id: string
  rect: LaneRect
  options: readonly Readonly<{ value: string; label: string }>[]
}>

type LanePopup = Readonly<{
  kind: 'popup'
  id: string
  control: string
  rect: LaneRect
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
  | LaneSuggestions
  | Readonly<{ kind: 'notice'; rect: LaneRect; text: string }>
  | Readonly<{ kind: 'copied'; text: string }>

/** Text of control characters doubles or more as JSON: the longest copy still fits. */
const MAX_REPORT_CHARS = 1024 * 1024

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''
const finiteIn = (value: unknown, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : 0

const laneRect = (value: unknown): LaneRect => {
  const rect = (value ?? {}) as Record<string, unknown>
  return {
    x: finiteIn(rect.x, -100_000, 100_000),
    y: finiteIn(rect.y, -100_000, 100_000),
    width: finiteIn(rect.width, 0, 100_000),
    height: finiteIn(rect.height, 0, 100_000),
  }
}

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
  if (value.kind === 'copied') {
    const copied = text(value.text, COPY_CHARS_MAX)
    return copied ? { kind: 'copied', text: copied } : undefined
  }
  if (value.kind === 'notice') {
    const notice = text(value.text, 300)
    return notice ? { kind: 'notice', rect: laneRect(value.rect), text: notice } : undefined
  }
  if (value.kind === 'suggest') {
    const options = (Array.isArray(value.options) ? value.options : [])
      .slice(0, SUGGESTIONS_MAX)
      .map((entry) => {
        const option = (entry ?? {}) as Record<string, unknown>
        return { value: text(option.value, 120), label: text(option.label, 120) }
      })
    const id = typeof value.id === 'string' && /^p\d{1,9}$/.test(value.id) ? value.id : ''
    if (options.length > 0 && !id) return undefined
    return { kind: 'suggest', id, rect: laneRect(value.rect), options }
  }
  if (value.kind !== 'popup') return undefined
  const id = value.id
  const control = value.control
  if (typeof id !== 'string' || !/^p\d{1,9}$/.test(id)) return undefined
  if (typeof control !== 'string' || !POPUP_CONTROLS.has(control)) return undefined
  const base = { kind: 'popup' as const, id, control, rect: laneRect(value.rect) }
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
