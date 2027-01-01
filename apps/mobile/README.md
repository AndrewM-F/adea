# Octy for iPhone and Android

A thin Capacitor shell around the deployed web client in `apps/web`. The web client owns every
screen, all state and all data; this folder owns the app's identity, its permissions, its links and
the page shown when the web client cannot load. The apps are in Developer Preview and not in any
store: build them from source.

## Builds

`src/channels.ts` is the one list of builds. `OCTY_CHANNEL` picks one (`dev` unless set).

| Channel      | App id                  | Name         | Links             | Opens                                      |
| ------------ | ----------------------- | ------------ | ----------------- | ------------------------------------------ |
| `dev`        | `dev.adea.octy.dev`     | Octy Dev     | `octy-dev://`     | `OCTY_WEB_URL`, or `http://localhost:3000` |
| `preview`    | `dev.adea.octy.preview` | Octy Preview | `octy-preview://` | `OCTY_WEB_URL` (https), or octy.ink        |
| `production` | `dev.adea.octy`         | Octy         | `octy://`         | `https://octy.ink` only                    |

```sh
bun install
bun run --cwd apps/mobile sync            # both platforms
bun run --cwd apps/mobile android:debug   # an APK in android/app/build/outputs/apk/debug
bun run --cwd apps/mobile open ios        # Xcode
```

GitLab builds the `preview` Android app after each release (`octy-android` in `.gitlab-ci.yml`,
`scripts/release/octy-android.sh`). Project members install it from the job's artifacts.

The Capacitor CLI needs Node 24 or later. Android builds need JDK 21 and the Android SDK (platform
37). The Android emulator reaches this computer at `http://10.0.2.2:<port>`.

`sync` writes the chosen build's id, name and version to files Gradle and Xcode read (not committed),
puts its web address into each app's copy of the offline page,
and rewrites the plugin paths Capacitor generates so no versioned Bun cache path is committed.

## What the app may do

- It opens one origin. Plugins answer that origin only, and any other link opens in the browser.
- Plugins: `app` (links, Android's back button), `haptics`, `push-notifications` and the app's own
  `Glance` (the widget and work in progress). Camera, files, microphone and sharing use the web's own
  controls, with the permission texts declared here.
- Sign-in is Octy's own page on that origin, so there is no OAuth redirect to protect. The session is
  an HttpOnly cookie in the app's private storage, and Android backups are off.
- Links open Octy's own pages only (`deepLinkPath` in `apps/web/src/lib/native/shell.ts`).

## Notifications

A notification carries a notice id and fixed text, never a path or a message (`noticeIdOf` in
`apps/web/src/lib/native/push.ts`). iOS uses Apple's service: `dev` builds in Xcode's Debug
configuration use the sandbox, `preview` and `production` builds in Release use production. Android
uses Firebase: put `google-services.json` in `android/app` (not committed) before `sync`. Without it
the build works and notifications are off.

## Widget and work in progress

Both apps have a home screen widget with two counts, the tasks that need the person and the tasks that
work, and the time they were read. Counts older than an hour say "Not updated since". While
Settings › Notifications › Work in progress is on, Android also keeps a notification with the same
counts and iOS a Live Activity, for as long as there is work. Android puts the notification back after
a restart of the phone.

No push carries a count. The app asks `GET /api/v1/account/glance` with the web view's own session
cookie, so a sign-in that ended anywhere answers 401 and empties every surface. It asks:

- when the web client sees a count change (`apps/web/src/lib/native/glance.ts`);
- when a push without content says the counts may have changed (`sendGlance`);
- on Android, about every half hour while a widget or the notification is on screen.

The iOS widget has no sign-in, so it shows what the app wrote to the shared app group last
(`group.<app id>`, which the provisioning profiles of the app and of `<app id>.widget` must hold). iOS
starts a Live Activity only while Octy is open. A push can update and end it, when the system lets the
app run.

`bun run --cwd apps/mobile android:test` runs the Android side on this computer, without a phone, and
draws every widget size and the notification from sample counts into `android/app/build/previews`. In
GitLab, `octy-android-check` keeps those pictures in its artifacts. The same `GlanceTest` runs on an
emulator or a phone with `./gradlew connectedDebugAndroidTest` in `android/`. The iOS side has no test;
check it on a real iPhone.

## App lock

On Android, Settings › Security and privacy › App lock asks for a fingerprint, a face or the phone's own
screen lock when Octy starts, and again after a minute in the background. The app covers the page and
keeps the setting itself, so the page can ask for a change but the person has to confirm it on the
phone. While the lock is on, the app switcher shows no picture of Octy. The lock is not encryption, and
it turns off when the phone's screen lock is removed.

`AppLockStateTest` runs with `android:test` and answers the phone's question itself. `AppLockTest` asks the
real one: run it on an emulator without a screen lock, because it sets a PIN and removes it again.

## Versions

The app adds `OctyShell/<bridge version> (<channel>)`, with `; push` when the build can register for
notifications, to its user agent. Raise `BRIDGE_VERSION` when a
plugin is added or changes. The web client asks for an update when the app is older than its
`MIN_BRIDGE_VERSION`, so raise that only after the stores carry the new app.

The interface updates with each web deploy, and rolling that deploy back rolls the interface back.
Native code changes only through a new signed build; there is no over-the-air native update. To undo
one, release the earlier code with a higher version.

## Signing

Android release builds sign when `OCTY_ANDROID_KEYSTORE`, `OCTY_ANDROID_KEYSTORE_PASSWORD`,
`OCTY_ANDROID_KEY_ALIAS` and `OCTY_ANDROID_KEY_PASSWORD` are set, and stay unsigned otherwise. iOS
signs in Xcode with the chosen team.

Web links open the app only when the web Worker knows who signs it: set `OCTY_APPLE_TEAM_ID` and
`OCTY_ANDROID_CERT_SHA256` (SHA-256 fingerprints, separated by commas). Until then the Worker answers
404 for both association files and links open in the browser.
