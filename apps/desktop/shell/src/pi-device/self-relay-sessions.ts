// The desktop app's own relay session. A signed-in desktop window drives the workspace's other
// machines (a VPS running `adea serve`) the way a browser does: over the sealed relay, with a session
// key the main machine approves. On the main machine the window and the approver are the same app,
// so there is no second screen to compare fingerprints on. The window registers its session's
// fingerprint here first, over the desktop bridge, and the keyring loop then approves exactly that
// session without asking. It hands the window back this machine's own fingerprint, so the window
// pins the main machine it is running on, and nothing else.
import type { RelaySessionApprovalPrompt } from './relay-keyring'

/** How long a registered session waits to be approved before the window has to register again. */
export const SELF_RELAY_SESSION_TTL_MS = 10 * 60_000

/** One key per workspace the window opened; the oldest are forgotten, and are asked about again. */
const MAX_WINDOW_KEYS = 64

const FINGERPRINT = /^[A-Za-z0-9 :_-]{8,128}$/

export function createSelfRelaySessions(
  options: Readonly<{
    now?: () => number
    /**
     * This machine's fingerprint when its signed keyring already approved the person's own
     * session with this fingerprint (pi-device approvedOwnSession). The approvals below live in
     * memory only, so after a restart, or once a registration expired, a session approved before
     * the window pinned the main machine is recognised from the durable keyring instead; the
     * keyring loop never asks about an approved key again.
     */
    approvedOwnSession?: (sessionFingerprint: string) => Promise<string | null>
  }> = {}
) {
  const now = options.now ?? Date.now
  const registered = new Map<string, number>()
  const approvedBy = new Map<string, string>()
  // Every key this app's window named as its own since the app started, newest last. Unlike a
  // registration, which only waits for the keyring loop, this does not lapse: the window may send
  // its first command to this machine hours after it opened.
  const windowKeys = new Set<string>()
  const live = (fingerprint: string) => {
    const at = registered.get(fingerprint)
    if (at === undefined) return false
    if (now() - at <= SELF_RELAY_SESSION_TTL_MS) return true
    registered.delete(fingerprint)
    approvedBy.delete(fingerprint)
    return false
  }
  /** Forgets every registration past its lifetime, so fingerprints never looked up again go too. */
  const sweep = () => {
    const at = now()
    for (const [fingerprint, registeredAt] of registered)
      if (at - registeredAt > SELF_RELAY_SESSION_TTL_MS) {
        registered.delete(fingerprint)
        approvedBy.delete(fingerprint)
      }
  }
  return {
    /** How many registrations are held; expired ones are swept on each registration. */
    registrations: () => registered.size,
    /** Whether a live registration is still waiting for the keyring loop to approve it. */
    waiting(): boolean {
      for (const fingerprint of registered.keys())
        if (live(fingerprint) && !approvedBy.has(fingerprint)) return true
      return false
    },
    /**
     * The window's own session asks to be approved. Answers this machine's fingerprint once the
     * keyring loop has approved it, so the window can pin it; null until then.
     */
    async register(
      sessionFingerprint: string
    ): Promise<Readonly<{ primaryFingerprint: string | null }>> {
      if (!FINGERPRINT.test(sessionFingerprint)) throw new Error('relay_self_session_invalid')
      windowKeys.delete(sessionFingerprint)
      windowKeys.add(sessionFingerprint)
      if (windowKeys.size > MAX_WINDOW_KEYS)
        for (const oldest of windowKeys) {
          windowKeys.delete(oldest)
          break
        }
      sweep()
      if (!live(sessionFingerprint)) registered.set(sessionFingerprint, now())
      const approved = approvedBy.get(sessionFingerprint)
      if (approved !== undefined) return { primaryFingerprint: approved }
      const durable = (await options.approvedOwnSession?.(sessionFingerprint)) ?? null
      if (durable !== null) approvedBy.set(sessionFingerprint, durable)
      return { primaryFingerprint: durable }
    },
    /**
     * Whether this app's own window named the key as its session since the app started. Only the
     * window reaches `register` (the desktop bridge), so no browser, phone or other machine can.
     */
    isOwnWindow: (sessionFingerprint: string): boolean => windowKeys.has(sessionFingerprint),
    /**
     * True for this app's own window session: the person's own (`isSelf`) session request whose
     * key the window registered. Any other request (another member, a device, an unknown key) is
     * left to the person.
     */
    accepts(prompt: RelaySessionApprovalPrompt): boolean {
      if (prompt.kind !== 'session' || !prompt.isSelf || prompt.access !== 'commands') return false
      if (!live(prompt.sessionFingerprint)) return false
      approvedBy.set(prompt.sessionFingerprint, prompt.deviceFingerprint)
      return true
    },
  }
}
