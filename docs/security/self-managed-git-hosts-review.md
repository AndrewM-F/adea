# Self-managed Git hosts: security review of the design

- Status: design review of December 28, 2026 for adea#531, against `main` at 99ee0324. Nothing here
  is built. Pull request and merge request features stay limited to github.com and gitlab.com until
  a change meets every condition below.
- Scope: a setting that lets a person name their own GitHub Enterprise Server or GitLab address, so
  that `dev.github.*` and `dev.gitlab.*` work with it. Clone, fetch and push are plain Git and don't
  depend on this setting; condition 8 adds one rule for them.
- Verdict: the setting may be built. The existing host checks and credential bindings are the right
  base, but they are not enough alone. Conditions 4, 6, 7 and 8 need new code first.

## What exists

- Each provider has a trust list with one entry. A remote on any other host is refused with
  `remote_host_untrusted` before anything is sent. Both registrars take a `trustedHosts` input that
  nothing passes yet. (`dev-runtime/github/register-support.ts`,
  `dev-runtime/gitlab/register-support.ts`)
- A workspace binds at most one stored credential to a host, and only one that was stored for that
  host. An unusable binding fails closed. (`dev-runtime/connections/register.ts`)
- A secret reaches one child process through its environment. For Git, a helper answers for the
  bound host only, over https. (`dev-runtime/connections/transport-env.ts`)
- `gh` and `glab` calls name their host with `--hostname`.

## Threats

1. A repository, link, agent or teammate gets an attacker's address trusted, and Adea sends a token
   there.
2. A token for one host reaches another: through a redirect, a token variable that isn't tied to a
   host, a different port, or the wrong provider.
3. A token crosses the network in clear text, or to a server with a false certificate.
4. Adea is used to reach services inside a private network.
5. A removed host keeps its token, or keeps getting requests.

## Conditions

### Who may add a host

1. Only the person at the computer adds a host, in Settings, for that computer. No Dev Runtime
   operation that an agent, app, paired device, link or repository can call may add one. A workspace
   owner can't add one for other people.
2. A repository's remote may fill in the address. It never adds it. The person sees the exact
   address and the provider, and confirms with a button that names the host: "Trust git.example.com".
   The text says that Adea will send this computer's sign-in for that host to it.
3. The address is shown in its ASCII form (`xn--…`), so that a lookalike letter shows.

### Which token goes where

4. An entry is provider, host and port together. One host and port belongs to one provider. The
   remote parsers must keep the port of an https remote and compare it: today the GitLab parser
   drops it, so `git.example.com:8443` would be treated as `git.example.com`. An SSH port says
   nothing about the web address, so an SSH remote matches by host name, and only when exactly one
   entry has that name.
5. A credential is stored for one entry and is only ever offered to that entry. github.com and
   gitlab.com can't be added, edited or removed.
6. For a self-managed host, the child process starts without the token variables it inherited
   (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GITLAB_TOKEN`,
   `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN` and their `GLAB_` forms). `gh` reads one enterprise token
   for whichever enterprise host is named. The bound credential is then added, or the CLI's own
   sign-in for that host is used.

### What is accepted as an address

7. https only, for the setting and for API calls, whatever protocol the CLI's own configuration
   names. The address is a host name with an optional port: no path, user name, query or address
   with a scheme other than https. GitLab under a path (`example.com/gitlab`) is not supported.
8. No redirects. The first check refuses any redirect and says where it pointed. The CLIs follow
   redirects themselves, and Go's HTTP client forwards custom headers, such as GitLab's
   `PRIVATE-TOKEN`, to another host. So before release, a test server that redirects must show that
   no token arrives at the second host, for `gh` and `glab` at the versions Adea supports. If one
   fails, Adea calls that provider's API itself, with redirects refused. Git children for a bound
   host run with `http.followRedirects=false`.
9. Certificates are checked against the computer's own trust store. Adea offers no way to skip the
   check, and refuses a host for which `glab` has `skip_tls_verify` set or Git has
   `http.sslVerify=false`. A company certificate is installed in the operating system.
10. Private network addresses are allowed, because that is where most of these servers are.
    Loopback, link-local (including `169.254.169.254`), multicast and unspecified addresses are
    refused, checked on the addresses the name resolves to.
11. Only the computer that holds the repository talks to the host. Adea's servers never fetch from
    it, and web and phone clients get the results through that computer. This keeps the setting from
    becoming a way into the network of the servers.
12. The first check is one request without a token that must answer as the chosen provider. A token
    is sent only after the person confirmed and that check passed.
13. What the host returns stays untrusted: the existing size limits and decoders apply, links open
    only when they are https, and pictures from the host are not loaded.

### Removing a host

14. Removing a host first ends trust, so that the next call is refused, and stops running calls to
    it. Then it removes the binding in every workspace on this computer, deletes the stored token
    and clears saved pull request data for that host. If a step fails, the host stays untrusted and
    Settings shows what is left.
15. Adea can't revoke the token at the host. The confirmation says so and links to the host's token
    page. A sign-in that belongs to `gh` or `glab` is left alone, and the text says that too.
16. Adding, binding, using, refusing and removing are written to the existing connections audit,
    without secrets.

### What the documentation says

17. Until this ships: pull request and merge request features work with GitHub.com and GitLab.com
    only. Other hosts have plain Git.
18. With it: what Adea sends to the host, that each person adds it on each computer, which token
    permissions are enough, how to install a company certificate, and how to remove a host and
    revoke its token.

## Tests a change needs

- The same host name with another port, provider, letter case, trailing dot or lookalike letter is
  refused.
- With every token variable above set in the environment, a self-managed host receives none of them.
- A redirect to another host, to http and to another port sends no token, for API calls and Git.
- An expired, self-signed and wrong-name certificate each stop the call.
- An agent, app, paired device, deep link and repository cannot add a host.
- After removal, no request reaches the host, including after a restart and with a call in flight.

## Choices made here

Per computer instead of per workspace, no http, and no path under a host are engineering choices for
the safest first version. The maintainer can widen them later with a new review.

## Sources

- [gh environment variables](https://cli.github.com/manual/gh_help_environment)
- [glab authentication](https://docs.gitlab.com/cli/authentication/)
- [Go HTTP client redirects](https://go.dev/src/net/http/client.go)
