import { gzipSync } from 'node:zlib'
import { minify } from 'terser'
import type { Plugin } from 'vite'

const scopedChunks = new Set([
  'dev-workspace-sidebar',
  'terminal-pane',
  'dev-session-chat',
  'chart',
  'browser-pane',
  'editor-mirror',
])

export async function compressDevChunk(code: string, name: string, fileName: string) {
  if (!scopedChunks.has(name)) return null
  // A second safe compression pass on selected heavy lazy desktop client chunks.
  // Leave exports and property names alone, and preserve any legal comments.
  const result = await minify(
    { [fileName]: code },
    {
      module: true,
      ecma: 2022,
      compress: { passes: 2 },
      mangle: false,
      format: { comments: /@license|@preserve|^!/i },
      sourceMap: { asObject: true },
    }
  )
  if (
    !result.code ||
    Buffer.byteLength(result.code) >= Buffer.byteLength(code) ||
    gzipSync(result.code).byteLength >= gzipSync(code).byteLength
  ) {
    return null
  }
  return {
    code: result.code,
    map: typeof result.map === 'string' ? result.map : JSON.stringify(result.map),
  }
}

/** Before chunk hashes and the desktop asset manifest are written. */
export function compressDesktopDevChunks(): Plugin {
  return {
    name: 'adea-compress-desktop-dev-chunks',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    renderChunk: {
      order: 'post',
      handler: (code, chunk) => compressDevChunk(code, chunk.name, chunk.fileName),
    },
  }
}
