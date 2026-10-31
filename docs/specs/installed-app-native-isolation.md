# Installed-app native profile isolation

The ordinary Adea shell keeps Electrobun's default browser profile. The
installed-app acceptance runner can opt into an isolated macOS profile by
providing a fresh UUID in `ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID`. Acceptance
mode refuses non-macOS hosts and Darwin releases older than 23 (macOS 14).

The shell passes `persist:adea-acceptance-<uuid>` to the pinned Electrobun
2.0.1 `BrowserWindow`. The repository-pinned SDK patch forwards that value to
the `BrowserView` and its existing native FFI create call. The pinned macOS
native wrapper maps persistent partitions to `WKWebsiteDataStore` identifiers
on macOS 14 and newer. CEF remains outside this contract and must not be used
for this acceptance lane.

The startup log records the renderer, SDK view ID, and partition value returned
by the SDK wrapper. This is SDK-wrapper evidence only; it does not confirm
native storage selection or prove cookie persistence or cross-profile
separation. Those require evidence from an installed run on
the exact artifact, including a cookie canary in the actual WKWebView, a
second isolated profile, and repeated-launch evidence. No path is inferred
from the UUID, and this mode does not move app data, OS credentials, or
Application Support contents.

The repository-pinned SDK source is a build input only. Existing signed
releases, including Adea v0.104.0, do not contain this patch and are not
qualified by it. CEF, first-install, Chat/Dev journeys, accessibility,
performance, and the 24-hour soak remain separate acceptance gates.
