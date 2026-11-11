/**
 * Electrobun's webview preload replaces `history.pushState` and `history.replaceState` with
 * wrappers that drop every call made while Cmd is held, or within 500 ms of its release, and
 * report the URL as a "new window" request instead (meant for Cmd-clicked links in SPAs). In
 * Adea that silently discarded the app's own history writes during every Cmd chord: Cmd+, opened
 * Settings, the dialog's `#settings/<section>` write was dropped, the router still re-read the
 * location, and the write repeated until the page ran out of stack.
 *
 * The wrappers are own properties of the `history` object, so deleting them uncovers the native
 * `History.prototype` methods. The document head runs this before the router wraps history; in a
 * browser there is nothing to delete.
 */
export const restoreNativeHistoryScript =
  "for (const m of ['pushState', 'replaceState']) if (Object.prototype.hasOwnProperty.call(window.history, m)) delete window.history[m]"
