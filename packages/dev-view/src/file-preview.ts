// The editor's file previews (image, PDF, Markdown, table, SVG) for a surface outside Dev view.
import './files/files-pane.css'

export { FilePreview, type FilePreviewProps } from './editor/file-preview-view'
export {
  isMediaPreview,
  previewKindFor,
  previewMimeType,
  type PreviewKind,
} from './editor/file-preview'
