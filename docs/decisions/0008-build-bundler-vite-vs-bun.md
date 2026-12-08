# Build and Bundler Ownership

- Status: Accepted.
- Scope: application builds, workspace library output, and desktop runtime code.

## Decision

Adea keeps Vite 8 for its Solid/TanStack Start application and the library build
surfaces that use Vite transforms. Vite+ owns workspace task orchestration, as
specified in [ADR 0015](https://adea.dev/docs/reference/adea/).

Bun owns package installation, script execution, tests, and native type checking.
Package build scripts own JavaScript and declaration output. A package that only
needs TypeScript emission does not need a second bundler configuration. Desktop
runtime code uses the build path declared by its Electrobun package.

The authoritative tool versions are [package.json](../../package.json) and
[.mise.toml](../../.mise.toml), not a copied version table in this document.

## Rejected configurations

Do not add parallel Bun bundlers for the established Vite application and library
surfaces, or retain compatibility wrappers after a replacement is adopted. A
proposal to change the selected pipeline must qualify the output contracts below.

## Build contracts

- The web build must preserve the TanStack Start server/client boundary,
  Cloudflare output, and the desktop client build contract.
- Solid components must retain their Solid JSX transform and shared runtime
  identity. A successful generic JavaScript bundle is not enough.
- Libraries must preserve their declared exports, CSS/assets, and generated
  TypeScript declarations.
- Task orchestration must preserve dependency ordering and cache input/output
  declarations. A bundler change is not a task-runner change.

## Validation

Use the current package scripts and repository checks. A build-system change
needs type checks, affected tests, package-export checks, and the relevant web or
native acceptance checks. Compare output contracts and measured behavior on the
candidate commit; old benchmark results do not qualify a new toolchain.

The application framework decision remains in
[ADR 0007](https://adea.dev/docs/reference/adea/), and the desktop shell contract remains in
[ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/).
