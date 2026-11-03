# Adea Mobile

The mobile target is a thin Capacitor shell around the canonical web
application. The Solid application, domain logic, data contracts, state, and
UI are shared with `apps/web`. The 3D scenes live in the private Agent Sim
engine and are unavailable in this shell.

Set `ADEA_WEB_URL` to the deployed web origin before running `bun run sync`
or opening a native platform. Native plugins belong here as focused capability
adapters; the web app remains the only owner of UI, state, and data.

After Android sync or update, the Capacitor lifecycle hooks normalize the generated
Gradle dependency path to the mobile package's node_modules entry. This keeps
versioned Bun caches and machine-local cache paths out of the Android project.
Run bun run sync after installing the frozen workspace lockfile.
