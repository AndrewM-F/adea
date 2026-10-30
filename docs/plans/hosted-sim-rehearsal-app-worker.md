# Hosted Sim rehearsal app Worker

The desktop shell serves the normal Adea UI from its local bundle and proxies /api/* to a recorded cloud origin. For the isolated rehearsal, that cloud origin is the dedicated agent-sim-rehearsal-app Worker. The Worker returns the Sim origin in the app API configuration; the local UI embeds that remote frame. The Sim Worker permits the exact packaged shell origin http://127.0.0.1:4789 only when its explicit SIM_NATIVE_SHELL_ORIGIN binding is set.

## Source-only mode

apps/web/cloudflare.config.ts accepts mode "sim-rehearsal-app". It selects script agent-sim-rehearsal-app on the existing adea-ai.workers.dev subdomain, with no custom domain and no preview URL. Build it with the Cloudflare CLI mode after the source is reviewed:

    cf-wrangler build --mode sim-rehearsal-app

The mode has only two database bindings, HYPERDRIVE and AUTH_HYPERDRIVE, selected by ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID and ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID. It refuses production IDs and requires two distinct IDs. The app and auth Hyperdrives must both point at Railway database sim_rehearsal, with the approved app-runtime and auth-schema-only logins respectively; verify the target database and effective SQL grants from Cloudflare/Railway metadata and PostgreSQL before a live version is staged. The ID guard alone cannot prove isolation.

The sole secret binding is AUTH_SECRET, declared with bindings.secret() so Cloudflare requires a script-level secret on this dedicated Worker. No Secrets Store or production script is used. AUTH_BASE_URL, AUTH_TRUSTED_ORIGINS, and ADEA_SIM_ORIGIN are fixed non-secret text bindings for the exact rehearsal app, packaged shell, and Sim origins.

This PR changes source configuration and tests only. It does not create either Hyperdrive, install the Worker secret, upload private assets, stage a version, or deploy. Keep version upload and secret assignment separate from promotion; deployment remains an explicit action after config, grants, test identity, provenance-approved assets, budget, and teardown checks are verified. Preserve the existing $5 cap and 2026-11-04 03:09:10 UTC teardown deadline.
