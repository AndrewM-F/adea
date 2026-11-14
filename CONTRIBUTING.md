# Contributing

Adea is a local-first agentic development environment. Read the [README](README.md) for what it does, [AGENTS.md](AGENTS.md) for the layout, commands and module specs, and [docs/releasing.md](docs/releasing.md) for releases.

Issues, merge requests, CI and releases live on GitLab at
[gitlab.com/adea-ai/ade/adea](https://gitlab.com/adea-ai/ade/adea). GitHub is a read-only mirror
with issues and pull requests turned off.

## Set up

```sh
git clone https://gitlab.com/adea-ai/ade/adea.git
cd adea
bun install
```

Use the Bun and Node versions pinned in `package.json` (and `.mise.toml` if the
repo has one). Don't switch package managers or regenerate `bun.lock` for an
unrelated change.

## Make a change

1. Branch from `main`. Small fixes, docs and chores go on the shared
   `chore/batch` merge request rather than a new one.
2. Open the merge request as a draft. Drafts get no CI, so push as often as you
   like.
3. Give it a Conventional Commits title, such as `fix(scope): ...` or
   `feat: ...`. Merge requests are squashed and release-please builds the
   changelog from the squash commit.
4. Run the checks for what you touched. The full suites run in CI.

   ```sh
   bun run format:check
   bun run lint
   bun run typecheck
   bun run test:unit
   ```

When you change behaviour that a spec under `docs/specs/` describes, update the spec in the
same commit. Keep each merge request to one concern. Add or update tests with behaviour
changes, and include screenshots for anything a user can see.

## Get it merged

- Before you mark it ready, make sure it has no conflicts with `main` and every
  review thread has a reply and is resolved. A merge request with an open
  thread can't merge.
- Mark it ready. The ready queue starts the merge request pipeline and then adds
  it to the merge train. Tests run on the train against the merged result.
- If the train run fails, push a fix and the queue arms it again.
- Nothing merges outside the train.

## Releases

release-please opens a release merge request from the Conventional Commits on `main`. When it merges, CircleCI publishes the packages and the desktop builds go to the daily feed at `https://adea.dev/releases/adea/`. Stable is promoted from daily. There are no dev releases. See [docs/releasing.md](docs/releasing.md).

## Security and conduct

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md),
never in a public issue or merge request. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
applies to every project space.

By contributing you agree that your work is licensed under the repository's
license.
