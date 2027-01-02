# Web host validation

The checks to run before a change to the web host. Use the toolchain that
`.mise.toml` pins, with `bun install --frozen-lockfile`. Run commands from the repository root unless a
package directory is specified.

## Source and build checks

- `bun run format:check`
- `bun run lint`
- `bun run typecheck`
- `bun run test:unit`
- `bun run build`
- `bun run --cwd apps/web start:verify`

`start:verify` runs the host unit checks, production build, type checking, and
client-boundary guard. It does not prove hosted authentication or a packaged
native application works.

## Disposable integration checks

- `bun run test:integration`
- `bun run --cwd apps/web start:test:local`

Use the supported disposable database/Worker harness. Do not point these tests
at production data. The local suite exercises the built Worker and browser
flows, including sessions, durable writes, tenant isolation, entry policy, and
stream disconnect behavior.

## Evidence

Record the tested commit, actual commands, results, and any skipped checks with
the change. Counts, versions, screenshots and measurements from an earlier change are
not evidence for this one. Hosted sign-in and
native acceptance must be verified separately on their intended artifacts.
