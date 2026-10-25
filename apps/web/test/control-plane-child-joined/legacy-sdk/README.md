# Historical legacy SDK fixture (retired command)

The package command is retired and fails before installs or resource actions.
These files preserve historical qualification; they do not provide a currently
supported execution path. No unowned fixed-port target is accepted.

The exact registry versions that predate the lead `childAllowance` disclosure of Control Plane
#1136 (first published in `@adea-ai/sdk` 1.20.0 and `@adea-ai/runtime-sdk` 1.17.0):

| Package                | Version |
| ---------------------- | ------- |
| `@adea-ai/sdk`         | 1.19.1  |
| `@adea-ai/runtime-sdk` | 1.16.1  |
| `@adea-ai/contracts`   | 1.21.4  |

They were installed here in the historical qualification with this directory's own `package.json` and `bun.lock`, outside Adea's
dependency graph. Adea's `package.json`, lockfile and `node_modules` are not involved.
`tsconfig.override.json` is passed to `bun test --tsconfig-override` and maps the bare specifier
`@adea-ai/sdk` to this install for the boundary suite's test process only, so the product's own SDK
port, the suite's schema probe and the SDK's own `runtime-sdk` import all resolve to the legacy
graph. The suite then asserts through the product's port that the legacy install is the one in
effect. Bun 1.4.3, used by that historical receipt, printed no diagnostic for this flag (Bun
1.4.2 printed a harmless `Internal error: directory mismatch ... tsconfig.override.json` notice
while still applying the override).

The former `test:integration:control-plane-child-allowance-legacy-sdk` entry point
now refuses with `PI_LEGACY_CHILD_SDK_COMMAND_RETIRED`. The parent README retains
the original result receipts. Do not bump these historical pins or treat them as
current consumer qualification.

The fixture overrides Zod to 4.6.6, including the old SDK packages’ exact
transitive Zod dependencies. This security patch preserves the three legacy
SDK pins and their missing-field negative control.
