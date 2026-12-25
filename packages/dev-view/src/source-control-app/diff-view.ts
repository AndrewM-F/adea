/*
 * The diff surface other packages draw a review on: rows from a unified patch,
 * the lines with their comment buttons, and the change counts.
 */
import './source-control-app.css'

export { DiffLines } from './components/diff-lines'
export { ChangeCounts } from './components/bits'
export {
  anchorKey,
  anchorOf,
  parsePatch,
  splitPath,
  type DiffAnchor,
  type DiffRow,
} from './model/diff'
