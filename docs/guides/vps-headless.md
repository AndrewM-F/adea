# Run Octy on your own VPS

A VPS can run Octy as one of your machines and keep working while your desktop is off. It runs the
same durable Pi agent as the desktop app, without a window, through the headless `adea` CLI
([CLI spec](../specs/adea-cli.md)). Its device keys, vault, plans and provider keys stay on the
VPS. Adea stores only the machine's public keys and routes end-to-end encrypted relay traffic to
it. This is not a Control Plane server; that profile no longer exists.

Tracked by #188 (M20.11) and #1721 (M27.01). The last section lists what is still missing.

## Requirements

- Linux x64 with systemd. The CLI is also published for macOS Apple silicon and Windows x64, but
  this guide assumes a Linux server. There is no Linux arm64 build.
- `curl` or `wget`, `tar`, and `sha256sum` or `shasum`.
- An ordinary user account to run Adea. Nothing runs as root.
- An Adea account that is a member of the workspace the VPS will serve.

## 1. Install

```sh
curl -fsSL https://adea.dev/install.sh | ADEA_INSTALL=cli sh
```

The script reads the channel pointer from the release feed at `https://adea.dev/releases/adea`,
downloads the qualified `adea-cli-<tag>-linux-x64.tar.gz` from it and checks the archive against
the SHA-256 that the release's `release.json` records for it. It then unpacks the archive to
`~/.local/share/adea-cli-releases` and links `~/.local/bin/adea`. `ADEA_CHANNEL=daily`,
`ADEA_VERSION`, `ADEA_CLI_HOME` and `ADEA_BIN_DIR` change the defaults
([releasing](../releasing.md#terminal-install)). If `~/.local/bin` is not on your `PATH`, the
script prints the line to add.

## 2. Choose where secrets live

A server usually has no Secret Service (no desktop session and no D-Bus keyring), so use the
owner-only file store. Pass it once and the CLI remembers it:

```sh
adea status --secret-store file
```

Secrets go to `<data dir>/secrets` (the data directory defaults to `~/.local/share/adea-cli`). The
directory is mode 0700 and each file is mode 0600. The CLI refuses a store with wider permissions
and never repairs one. The file store protects against other users on the VPS, but not against
root or anyone who can read your files. Use full-disk encryption if the provider offers it. The
CLI never falls back from one store to the other on its own.

## 3. Sign in without a desktop

```sh
adea login
```

Open the printed link in a browser on any device and sign in. The completion page shows a return
link with a copy button. Paste it into the VPS terminal. The link is useless without the one-time
verifier that only this `adea login` process holds. Paste it only into a terminal you started.

## 4. Choose the workspace

```sh
adea workspace list
adea workspace use <workspace id>
```

The CLI checks that your account is a member of the workspace before it saves the choice.

## 5. Run it

Try it in the foreground first. The name is how the machine appears in Settings › Connections:

```sh
adea serve --name my-vps
```

`adea serve` pairs the VPS as a runtime node. The pairing proves possession of the machine's own
signing key, and sends only public keys and that proof. Signing in only lets the machine ask. When
the VPS is not the workspace's primary device, it then asks the primary device to add its key, and
`adea serve` prints a short one-time code that expires after two minutes (rerun to get a new one). On the primary device
(the desktop app's prompt, or `adea sessions approve <code>` there), approve only if the code
matches. Until you do, no browser or phone can send it a command. It starts the pinned Pi host on
`127.0.0.1` and holds the relay connection. Nothing listens beyond loopback, and no flag widens
it. Stop it with Ctrl-C once it reports that the Pi agent is running and paired.

To keep it running, install the per-user systemd service. To have it start at boot without a
login, enable lingering:

```sh
adea service install --name my-vps
sudo loginctl enable-linger "$USER"
```

`adea status` shows sign-in, workspace and serve state, and the desktop-only features that are
unavailable on a headless machine: browser pane, computer use, notifications, window focus and the
native updater.

## 6. Add a model key

The Pi agent on a VPS needs its own provider key, and the key never travels through Adea: the
browser and phone cannot send one to a VPS. Enter it on the VPS, with `adea serve` running and
showing `running`. The command reads the key without echo (or the first line of piped standard
input), sends it to the Pi agent on this machine's loopback address, and never prints it, passes
it as an argument or reads it from the environment. Adea is asked only whether your signed-in
account may manage this workspace's keys (owners and admins), never for the key.

```sh
adea provider add opencode-go       # type the key; nothing is shown
printf '%s\n' "$KEY" | adea provider add opencode-go   # or pipe it from a secret manager
adea provider list                  # id, provider, status and revision; never a secret
adea provider rotate <id>           # replace a key's secret the same way
adea provider revoke <id>           # the Pi agent can no longer use it
```

Any API-key provider in Adea's catalog is accepted (`openai`, `anthropic`, `google`, `openrouter`,
`opencode-go` and the rest); an unknown provider is refused before anything is read. With no
provider named, `add` uses `openai`.

## 7. Drive it from a browser or phone

Web and mobile reach the VPS only through the relay, and only after the workspace's primary device
approves the session key. If the VPS is the primary device, you approve sessions from its
terminal. Each request waits for two minutes.

```sh
adea sessions                 # what is waiting, with both codes
adea sessions approve <code>  # only if the browser shows the same codes
adea sessions deny <code>
adea sessions revoke <code>   # take back an approved session at once (adea serve must be running)
```

## 8. Update

A VPS below the minimum version Adea accepts (0.113.0, the first build on contract 4) is refused
when it tries to pair. If the minimum rises while the VPS is already paired, the relay disconnects
on the next hourly check and the Pi agent keeps running locally. `adea serve` tells you when the
version is too old for the workspace. Run `adea update`, then restart a foreground `adea serve` or
rerun the service install command to refresh and restart the service. A network outage alone leaves
an existing pairing in place until the VPS can reach Adea again.

```sh
adea update
adea service install --name my-vps   # moves the service to the new release
```

`adea update` installs a release only if its descriptor is signed with the release key. The
archive must match the signed digest and its own manifest, and the new release must run before
the `adea` link switches. `adea update --check` only reports. The service keeps running the
release it was installed with until you run `adea service install` again. Rerunning the install
command also works.

## 9. Revoke or remove

- **Revoke:** revoke the machine in Settings › Connections. From then on the VPS reports
  `pairing_revoked` and serves nothing. Its data directory stays in place.
- **Remove:**
  1. Run `adea service uninstall`.
  2. Delete `~/.local/bin/adea` and `~/.local/share/adea-cli-releases`.
  3. Delete the data directory only if you no longer need the machine's keys and Pi store.

## Not built yet

- A container image. The install script is the supported path.
