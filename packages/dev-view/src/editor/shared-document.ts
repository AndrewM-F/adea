// The editor and the text model of a document several people edit at once (Pi Roam). It brings
// CodeMirror's text model along, so load it with a dynamic import.
export type { MirrorHandle, MirrorOptions, PeerCursor } from './editor-mirror'
/** The code editor's own surface. Loaded when an editor opens, so both editors share one chunk. */
export const loadMirror = () => import('./editor-mirror')
export {
  SharedText,
  type SharedCursor,
  type SharedTextEvent,
  type SharedTextPort,
} from './shared-text'
