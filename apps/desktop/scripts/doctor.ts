// `bun run desktop:doctor` — why is Adea (Dev) stale, or not launching?
//
// The live app runs the checkout, so every failure it has had in practice came from the
// state *around* the code: a workspace the follower could not keep current, helpers from a
// dead instance, or dependencies that predate the lockfile. This prints each check with the
// command that fixes it, and exits non-zero when something needs attention.
//
// The checks run on Effect in the host module scripts/desktop/doctor.ts; the desktop shell never
// imports Effect, so this entry only runs it and exits with its code.
import { main } from '../../../scripts/desktop/doctor.ts'

process.exit(main())
