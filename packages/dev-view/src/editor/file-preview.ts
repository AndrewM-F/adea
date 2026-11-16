/*
 * File previews in the editor leaf (T3 Code's file viewer, ported to plain functions): which files
 * show as something other than source, and the small parsers behind them. Images and PDFs only
 * preview; Markdown, CSV/TSV and SVG switch between a preview and their editable source.
 */

export type MediaPreviewKind = 'image' | 'pdf'
export type TextPreviewKind = 'markdown' | 'table' | 'svg'
export type PreviewKind = MediaPreviewKind | TextPreviewKind

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
}

function extensionOf(relativePath: string): string {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** How a file previews, or undefined for plain source. */
export function previewKindFor(relativePath: string): PreviewKind | undefined {
  const extension = extensionOf(relativePath)
  if (extension in IMAGE_TYPES) return 'image'
  if (extension === 'pdf') return 'pdf'
  if (extension === 'svg') return 'svg'
  if (extension === 'md' || extension === 'markdown' || extension === 'mdx') return 'markdown'
  if (extension === 'csv' || extension === 'tsv') return 'table'
  return undefined
}

export function isMediaPreview(kind: PreviewKind | undefined): kind is MediaPreviewKind {
  return kind === 'image' || kind === 'pdf'
}

/** The content type a preview's blob is served with; SVG renders through `<img>`, so no script. */
export function previewMimeType(relativePath: string): string {
  const extension = extensionOf(relativePath)
  if (extension === 'pdf') return 'application/pdf'
  if (extension === 'svg') return 'image/svg+xml'
  return IMAGE_TYPES[extension] ?? 'application/octet-stream'
}

export type DelimitedTable = Readonly<{
  rows: readonly (readonly string[])[]
  /** More rows followed than the preview shows. */
  truncated: boolean
}>

/** The rows a table preview draws; the source view always has the whole file. */
export const TABLE_PREVIEW_ROWS = 1000

/**
 * Parses CSV (or TSV, by extension) with RFC 4180 quoting: quoted fields may hold the delimiter,
 * newlines and doubled quotes. Stops after `maxRows` rows.
 */
export function parseDelimited(
  text: string,
  relativePath: string,
  maxRows = TABLE_PREVIEW_ROWS
): DelimitedTable {
  const delimiter = extensionOf(relativePath) === 'tsv' ? '\t' : ','
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let index = 0
  const endRow = () => {
    row.push(field)
    field = ''
    // A blank line between rows is not a row of one empty cell.
    if (!(row.length === 1 && row[0] === '')) rows.push(row)
    row = []
  }
  while (index < text.length) {
    const char = text[index]!
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"'
        index += 2
        continue
      }
      if (char === '"') quoted = false
      else field += char
      index += 1
      continue
    }
    if (char === '"' && field === '') quoted = true
    else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      endRow()
      if (rows.length > maxRows) return { rows: rows.slice(0, maxRows), truncated: true }
    } else field += char
    index += 1
  }
  if (field !== '' || row.length > 0) endRow()
  return rows.length > maxRows
    ? { rows: rows.slice(0, maxRows), truncated: true }
    : { rows, truncated: false }
}
