// A module, so its stdin/stdout work can await at the top level.
// oxlint-disable-next-line unicorn/require-module-specifiers -- the empty export is the point
export {}

// A minimal `zstd` for hosts that do not have one, run through Bun's own zstd codec. GNU tar's
// `--zstd` pipes through an external `zstd`: `zstd -d` to read an archive, plain `zstd` to write one.
// This handles exactly that: stdin to stdout, compress by default, decompress with -d. Anything that
// names a file is refused, so it can never stand in for the real tool by accident.
const args = process.argv.slice(2)
const decompress = args.some(
  (arg) =>
    arg === '--decompress' ||
    arg === '--uncompress' ||
    (/^-[A-Za-z]+$/.test(arg) && /[dD]/.test(arg))
)
const files = args.filter((arg) => !arg.startsWith('-') && arg !== '')
if (files.length > 0) {
  process.stderr.write('zstd shim: only stdin to stdout is supported\n')
  process.exit(2)
}
const input = new Uint8Array(await Bun.stdin.arrayBuffer())
await Bun.write(
  Bun.stdout,
  decompress ? Bun.zstdDecompressSync(input) : Bun.zstdCompressSync(input)
)
