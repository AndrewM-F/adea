# Run Workspace Tasks with Vite+

- Status: Accepted.
- Scope: ordering and caching workspace builds, type checks, lint, and tests.

## Decision

Root package scripts invoke the Vite+ task graph. Bun continues to execute the
package scripts and tests. [ADR 0008](0008-build-bundler-vite-vs-bun.md) describes
which build tool owns each output surface.

The graph is generated from workspace manifests by
[scripts/orch-graph.mjs](../../scripts/orch-graph.mjs) and loaded by the root
[vite.config.ts](../../vite.config.ts). Package manifests and graph tests are the
source of truth for task names, dependencies, inputs, and outputs; do not maintain
a second static task inventory in documentation.

## Cache contract

- Builds and type checks wait for the required dependency outputs. Tests use
  their declared build prerequisites.
- Inputs loaded by Bun, including tests and preloads, must be declared explicitly
  where the task runner cannot observe those reads.
- Cache identity must account for the runtime, platform, relevant environment,
  workspace sources, and build configuration. Unknown external inputs must not
  be treated as a qualified cache hit.
- Only declared build outputs may be cleared or restored by qualification.
- Pull requests may restore the hosted cache but may not publish it. Qualified
  default-branch runs own cache publication.
- The qualification lane's private cache includes the manifest, mise pins,
  lockfile, Vite config, and workflow in its key. Its separate publication for
  Code Foundry readers must retain the reader namespace and archive-path
  contract enforced by the cache tests.

## Local execution and qualification

Use the repository's pinned tools and normal root scripts. In a constrained
runner that cannot initialize the cache supervisor, `ADEA_TASK_CACHE=off` selects
supported uncached execution. It still runs the graph and commands; it is not
cache qualification evidence.

The [qualification workflow](../../.github/workflows/task-cache-qualification.yml)
compares cold, restored, and warm output manifests. Its graph-derived
expectations and executable contracts take precedence over historical timing or
cache-hit counts. See the [cache proof guide](../vite-plus-proof.md) for the
qualification procedure.
