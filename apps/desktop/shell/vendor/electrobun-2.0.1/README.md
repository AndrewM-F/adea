# Repository-pinned Electrobun SDK patch

This directory contains the runtime dependency subset of the `api/` source
shipped by the locally installed Hutch Electrobun 2.0.1 macOS ARM64 devkit.
Adea's shell build imports this source directly while continuing to use the
pinned Electrobun 2.0.1 build tool and matching native libraries.

The official source pin is `blackboardsh/electrobun@8d09d15db791f346e419efd452d6759750addb62`,
the v2.0.1 release commit. The local HUTCH 0.24.3 macOS ARM64 release record
identifies revision `8bb98ace92aa90ce0fb66f0ea0cee2c10bcf7f87`; its
Electrobun 2.0.1 `native-devkit.json` has SHA-256
`e7978b03a3f06b0068160dd39532c59dc8e39b403c1626a7d1ce7831a7e07a95`.
Original per-file official Git blob identities and devkit SHA-256 values are
retained in `UPSTREAM.json`, including all 19 exact upstream preload inputs.
The generated preload exports reproduce byte-for-byte with the upstream build
script and Bun 1.4.4; only the regeneration header comment differs.

All copied TypeScript is formatted to repository style. Local lint normalization
renames internal bindings, retains external underscored fields through quoted
access, replaces a redundant constructor/boolean ternaries/object spread,
uses lexical transport callbacks, and explicitly supplies an empty worker
postMessage transfer list. Managed-root validation checks control characters
by character code with the same platform-specific rejection rules. Native ABI
symbols, external property names, cookie/storage behavior and decoded preload
payloads are unchanged by these normalizations. The two unused remote default
URLs become `about:blank` to satisfy Adea's no-unexpected-navigation contract.
The bridge's handler-failure diagnostic uses a constant format string with the
event name passed as data, preserving the original error object. This additional
local deviation prevents event-name format specifiers from corrupting diagnostics
(CodeQL `js/tainted-format-string`, CWE-134); routing and authentication are unchanged.

The vendor runtime change forwards `WindowOptionsType.partition` from
`api/sdks/main/core/BrowserWindow.ts` to its `BrowserView`. Adea imports this
subset directly. Its app-event adapter preserves the pinned entrypoint's
main-process payload unwrapping and bridge-mode dispatch from
`api/sdks/main/index.ts`; it shares this subset's event-emitter singleton. The
adapter is covered by behavior comparisons against that entrypoint. This does
not patch native binaries, change CEF behavior, or qualify any already-published
Adea artifact. Keep this copy synchronized with the pinned Hutch SDK before
changing the Electrobun version.

The upstream Electrobun package is MIT licensed; its license text is retained
in [`LICENSE`](./LICENSE).

## Windows installer shortcut patch

The Windows native installer lane applies
[`patches/windows-shortcut-com.patch`](./patches/windows-shortcut-com.patch) to
the exact Electrobun source commit above. Electrobun 2.0.1 creates its Desktop
and Start Menu links by starting PowerShell and waiting without a bound; the
patch creates the same `.lnk` files through Windows Shell Link COM interfaces
in an isolated extractor helper process. The installer waits up to 30 seconds
for each shortcut operation; on timeout it terminates only that helper and
fails the installation. A COM or file-write failure is reported as an
installer failure. The patch does not skip either shortcut or treat a timeout
as success.

The release workflow builds this patched Windows extractor from the pinned
source using the official Zig 0.16.0 Windows x64 archive, SHA-256
`68659eb5f1e4eb1437a722f1dd889c5a322c9954607f5edcf337bc3684a75a7e`. It
installs the new executable into a copy of the exact HUTCH Electrobun 2.0.1
Windows x64 devkit and uses HUTCH's `HUTCH_ELECTROBUN_DEVKIT_ROOT` override for
that build only; the installed HUTCH cache is not modified. The native source
tests create and reload both shortcuts with disposable paths, and the release
lane must also pass its actual Windows installer qualification before this
patch is considered qualified.
