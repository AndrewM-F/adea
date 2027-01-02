# Web app

The Adea TanStack Start application. It owns the workspace route, the shell UI,
workspace switching, and the wiring between the shared runtime and the packages.

## Running it

From the repository root, `bun run dev` serves it at `http://localhost:3000`; set `PORT` for
another port. With Portless installed, `portless` serves it at `https://adea.localhost` instead.

Development keeps Vite's strict filesystem boundary. The only outside paths it allows are
the four font directories of the published UI package, so linked package installs work
without opening up the package manager's cache. Production bundles the fonts through the
normal CSS imports.

## Web and desktop builds

Both builds come from the same source:

- The **web** build leaves out the native workspace bootstrap and the desktop first-run chat.
  `start:check-bundle` fails if those native-only modules reach the web output.
- The **desktop** SPA build keeps them. `bun run test:browser:desktop-client` builds that
  client and checks entry and retry against a synthetic bridge on a loopback server. It does
  not prove native authority, a real PTY or the cloud bootstrap. The desktop shell CI lane
  runs the same check on desktop changes and rejects test-terminal code in the packaged
  module evidence.

Local Vite development keeps the native components for the transport fixtures. A full desktop
bootstrap needs the desktop build and the cloud origin.

## Desktop preferences

Native workspace preferences go through the shared preference schema, which fills in missing
or malformed JSON. A successful shell write returns `null` and the adapter hands the
normalized values back to the UI. A failed write is a recoverable error. Settings must stay
usable on a fresh profile and after saving notification or dictation preferences.

## More

- [TanStack Start host](start/README.md): the Worker entry, routes and build.
- [Validation](start/VALIDATION.md): the checks to run before a change.
- [Cloudflare deploy guide](CLOUDFLARE.md)
- [Hosted Agent Sim](../../docs/guides/hosted-agent-sim.md): the optional Sim surface. In
  production it launches only for workspaces on the Sim allowlist.
