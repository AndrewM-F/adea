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
