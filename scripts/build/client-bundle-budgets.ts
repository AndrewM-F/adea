import path from 'node:path'
import { gzipSync } from 'node:zlib'

// Route-aware limits are based on the production workspace build recorded in
// https://adea.dev/docs/decisions/adea/adr-042-performance-budgets/. The aggregate cap still
// catches total payload growth; the startup and view caps stop lazy features
// from consuming startup headroom without being downloaded on initial load.
export interface BundleBudget {
  rawBytes: number
  gzipBytes: number
  fileCount?: number
}

/** The measured ceilings: the aggregate, the startup set, and one cap per route. */
export interface ClientBundleBudgetSet {
  total: BundleBudget & { fileCount: number }
  startup: BundleBudget
  views: Record<
    | 'virtual'
    | 'chat'
    | 'appLibrary'
    | 'devShell'
    | 'devUtilityPanes'
    | 'devTerminal'
    | 'devEditor'
    | 'devLocationPane',
    BundleBudget
  > & {
    /** Opening the shared utility host from Chat or Virtual. Without it, the Dev utility panes cap applies. */
    sharedUtilityOpen?: BundleBudget
  }
}

export const CLIENT_BUNDLE_BUDGETS: ClientBundleBudgetSet = {
  // Re-measured with the shared catalog browser (2026-10-01): 2,277,113 raw /
  // 671,890 gzip across 88 files. The plugins dialog rewrite swaps its inline
  // skeleton for the shared card/input-group/scroll-area chunks (net +2 files
  // over the previous 86), and the file-count cap followed the same lesson the
  // chat route documented: a cap pinned exactly to the last build leaves zero
  // headroom, so every new shared chunk is a budget failure. Re-measured for
  // the shared dev sidebar (2026-10-01, #853): 91 files — the archive shelf is
  // App Library's second list-row-control importer, so rolldown splits that
  // route's list-row chunk out (3 → 4 files there) and puts the total one over
  // the old cap. The cap keeps the same +2 headroom as above.
  // Re-measured for the shared accessible file tree (2026-10-01, #872): the
  // shared Tree/TreeRow composites add ~6.4 KB raw to the total. Kept at the
  // same rounding step rather than pinning to the build.
  // Re-measured for the shared app-ui boundaries (2026-10-01, #863): the
  // module split around the shared components moved the total by ~74 bytes.
  // Kept at the same rounding step rather than pinning to the build.
  // Re-measured for the shared workspace sidebar (2026-10-01, #861) on top of
  // the runtime-resources control and the rail drag-and-drop work: Chat and
  // Virtual compose one WorkspaceSidebar (now AgentSidebar), the
  // sidebar's shared Sheet adds raw
  // while the sidebar modules move into chunks both views import, and the
  // resources sheet rides its own lazy chunk. The aggregate lands at 2,341,306
  // raw / 705,668 gzip across 93 files once main rides along (Dev-pane top-bar
  // controls), so raw and file count ratchet while
  // gzip keeps the same 700 KiB step (~2% headroom) the ceiling has held.
  // The 2026-10 dependency update (#1004) lands the aggregate at
  // 2,382,081 raw / 725,392 gzip across 93 files (shared UI 0.105.0,
  // themes 0.9.7, xterm addon minors). Raw and file count keep their
  // headroom; gzip moves 700 -> 715 KiB (~0.9% headroom).
  // The source control app (2026-10-03, #1003) adds a lazy rail app: its own
  // 144,599-raw chunk (it reuses the shared UI chunks), five more files, and
  // the 49 pull request operations in the Dev Runtime contract. Startup and
  // every other view keep their caps. The aggregate lands at 2,584,317 raw /
  // 774,540 gzip across 103 files; raw keeps ~1% headroom, gzip moves to
  // 768 KiB (~1.5%), and file count keeps its 5-file step.
  // The appearance font adoption (2026-10-04, #1016) shares the font
  // preferences across chat, browser/resources, permissions, source control,
  // files, and terminals: the aggregate lands at 2,613,405 raw / 783,567 gzip
  // across 103 files; raw keeps ~2% headroom, gzip moves 768 -> 780 KiB
  // (~2.4%), and file count keeps its 108 cap.
  // Re-measured for the cross-view sidebar shell (2026-10-04): the shared
  // utility host, archive operations, and storage-module splits add 24 lazy
  // chunks (104 → 127 files measured against the same build of main) while
  // startup drops two files and 5.4 KiB gzip — more, smaller lazy chunks is
  // the point of the change. File count ratchets 108 → 132 (5-file step);
  // the aggregate byte totals keep their caps.
  // Aggregate gzip re-measured for the same change: 2,631,666 raw /
  // 797,562 gzip against main's 774,540 — the published sidebar composition
  // and the shared archive shelf add real bytes, and the dialog/form chunks
  // that left startup are no longer deduped into it. Gzip moves 780 → 790 KiB
  // (~1.4% headroom); raw keeps its cap (~1.4% headroom at 2,631,666).
  // The #671 execution-location copy module (the task panel's persisted
  // history projection) costs 2,670,625 raw on the same build — 625 bytes
  // over the 2,670,000 cap. Raw ratchets to the next whole KiB.
  // Project sharing (2026-10-06): the lazy Share dialog, the /invite accept
  // page, and the sharing api-client/data surface add 2,699,712 raw / 821,064
  // gzip on the same build (+28.7 KB raw / +11.1 KB gzip). Raw ratchets to
  // 2,715,000 (~0.6% headroom) and gzip to 806 KiB (~0.5%); file count holds.
  // Workspace accordion (2026-10-06, ADR 0011 PR 10), measured against the
  // same build of main: 2,699,945 raw / 821,161 gzip / 132 files before,
  // 2,734,540 / 832,476 / 136 after (+34.6 KB raw / +11.3 KB gzip). The
  // shared @adea-ai/workspace-nav tree (model, adapters, WorkspaceNav,
  // NavLeafTree) and the published Tree composite replace the Chat/Virtual
  // WorkspaceSidebar, and the lazy dialog module gains the confirmation
  // dialog. Raw moves to 2,760,000 (~0.9% headroom), gzip to 840 KiB
  // (~3.2%), and file count to the next 5-file step.
  // Shared workspace sidebar in Dev (2026-10-06, ADR 0011 PR 10b), measured
  // against the same build of its base (main): 2,754,951 raw / 837,844 gzip
  // / 136 files before, 2,786,776 / 848,378 / 140 after (+31.8 KB raw /
  // +10.5 KB gzip, +4 files). The Dev NavTree projection, its bounded
  // reads, the sidebar controller and the lazy sidebar dialog and action
  // modules replace the retired Dev sidebar shell and add-project panel.
  // Raw moves to 2,815,000 (~1.0% headroom); gzip holds (~1.4%); file count
  // moves to the next 5-file step (145).
  // Sidebar bundle trim (2026-10-06), measured against the same build of
  // main (51a0d9a37): main itself measures 2,859,277 raw / 867,923 gzip /
  // 145 files — over both byte caps, because the machine-wide resources
  // sheet (#1067) landed after the #1065 re-baseline without re-running
  // this gate, and at the file cap. This change takes it to 2,854,705 /
  // 866,964 / 146 (−4,572 / −959): the Dev entry no longer ships the
  // DEV-only fixture workspace or the barrel's unused exports, and the inline
  // workspace-create row moves into its own lazy chunk (+1 file). The byte
  // caps move up to cover what main already ships, not this change: raw to
  // 2,880,000 (~0.9% headroom), gzip to 855 KiB (~1.0%); file count moves to
  // the next 5-file step (150).
  // Workspace Skills and Cloud connections (2026-10-06, ADR 0013), measured
  // against the same build of main (de8be2b94): 2,857,909 raw / 867,629 gzip
  // / 146 files before, 2,882,872 / 874,596 / 147 after (+25.0 KB raw /
  // +7.0 KB gzip, +1 file). The new lazy settings chunk (Skills and
  // Connections › Cloud panes, their model and data hooks) is 21,819 raw /
  // 6,398 gzip; startup grows 1,077 raw for the api-client methods. Without
  // the lazy chunk the total fits the previous cap. Raw moves to 2,905,000
  // (~0.8% headroom); gzip and file count hold.
  // Desktop regressions (2026-10-06): global sidebar sections in Dev and the
  // desktop runtime Chat (ADR 0011) plus the per-workspace Workspace details
  // dialog, measured against the same build of main (b1cc93f): 2,885,873 raw
  // / 875,160 gzip / 146 files before (360 bytes under the gzip cap),
  // 2,899,291 / 882,227 / 154 after (+13.4 KB raw / +7.1 KB gzip, +8 files).
  // The Agents, Mark all read and Conversations hosts and the dialog are lazy
  // chunks; the ModalDialog, Tabs, SettingsNavigation and icons both settings
  // dialogs share split into shared lazy chunks, which is most of the gzip
  // delta. Startup grows 3,317 raw / 1,202 gzip (235,135 → 236,337) for the
  // navigation's global-section slots, the embedded team Chat surface and the
  // `#workspace-settings/<section>` link handling. Total gzip moves to
  // 870 KiB (~1.3% headroom), files to 155, startup gzip to 233 KiB (~1.0%);
  // raw caps hold.
  // Design-consolidation app changes (2026-10-07): 2,930,192 raw / 891,219
  // gzip across 154 files against the same build of main's 2,904,523 /
  // 883,498 / 154. Source control (required approvals, review and checks
  // context, file-type icons, timeline marks), Runtime Resources (trend
  // charts, detail actions, attention issues), per-view nav meta and the
  // @adea-ai/ui 0.113 → 0.115 bump. Raw ratchets to 2,960,000 (~1%
  // headroom; main had 477 bytes); gzip to 880 KiB (~1.1%).
  // The machine-wide janitor (2026-10-07) adds its lazy tab chunk:
  // fileCount ratchets to 156; raw and gzip stay under their caps.
  // The owner audit's entry fixes (2026-10-07, #1122): the shell's
  // bootstrap-fallback toggle hide, root states surface and desktop first-run
  // chat changes measure 901,316 gzip against the 880 KiB cap and split one
  // more lazy chunk (157 files; total raw and every per-route cap hold).
  // Gzip takes its established 10 KiB step, 880 → 890 KiB (~1.1% headroom).
  // Shared UI 0.120 (2026-10-07): the toolbar Button variant and the
  // 0.118-0.119 theme fixes measure 2,963,219 raw / 903,176 gzip across 157
  // files. Raw ratchets to 2,990,000 (~0.9% headroom); gzip and files hold.
  // Canonical themes 0.9.10 (2026-10-07, #1139): the generated provenance
  // strings in the startup chunk measure 238,657 gzip, 65 bytes over the
  // 233 KiB cap (raw holds). Startup gzip ratchets to 234 KiB.
  // Startup gzip headroom restoration (2026-10-07): that ratchet left 797
  // bytes above this build of main's 238,819 (~0.3%), repeating the
  // zero-headroom lesson the chat route documented on 2026-10-01. Startup
  // gzip moves to 238 KiB (~2% headroom); startup raw holds.
  // Headroom restoration pass (2026-10-08, after the #811 migration wave
  // and ui 0.122): main measures 2,989,541 raw / 910,433 gzip across 157
  // files — 459 raw bytes and 927 gzip bytes of headroom, i.e. the total
  // gate was one incidental change from red. Total ratchets to 3,050,000
  // raw / 908 KiB gzip (~2% each). The same pass restores ~2% headroom on
  // every route cap that had fallen under 1.5%: startup raw, virtual both
  // axes, devShell both axes, devTerminal both axes and devEditor both
  // axes, each documented at its cap below.
  // Re-measured for the account-wide directory and inbox (#1174): the
  // directory/inbox route chunks land in the workspace startup set,
  // measuring 3,051,359 raw / 928,958 gzip across 159 files locally
  // (2026-10-09); total ratchets to 3,112,000 raw / 926 KiB gzip and the
  // file cap to 162 (~2% each).
  // Re-measured for the shared ThemeProvider (2026-10-13, ADR 0014) against
  // the same build of main's 3,092,176 raw / 943,661 gzip across 158 files:
  // 3,155,152 raw / 952,052 gzip across 158 files. The published provider
  // imported the whole themes catalogue at startup, where Adea's own appearance
  // data rode a lazy chunk; the 240 KB of generated duplicates are deleted, but
  // the catalogue the shared provider needs is not. Raw ratcheted to 3,220,000
  // and gzip to 949 KiB (~2% each).
  // Lazy catalogue (2026-10-13, ADR 0014): the shell imports the provider's
  // lazy entry, so the same catalogue bytes ship as one lazy chunk and the
  // aggregate bytes do not move (3,155,873 raw / 953,773 gzip across 162
  // files: one more for the catalogue chunk). Raw and gzip keep their caps
  // (~2%); file count takes its 5-file step to 167. The saving is in the
  // startup cap below.
  // The end-to-end device relay (2026-10-31, relay step 3): a browser seals
  // its own commands to the user's machine, so the HPKE suite, the envelope
  // schemas and their zod runtime ship as one lazy `device-relay` chunk
  // (134,168 raw) that loads only when the browser first uses the relay.
  // Startup and every view keep their caps (startup 758,388 raw). The
  // aggregate lands at 3,247,225 raw / 997,925 gzip across 152 files; raw
  // ratchets to 3,310,000 and gzip to 994 KiB (~2% each).
  // Agent view's lead-turn transcript (2026-10-31, #1854): Threads draws a
  // Pi lead turn's live events with Dev's chat transcript, so the transcript,
  // its result/approval/question composites and the runtime event decoders
  // ship as one lazy `lead-turn-transcript` chunk (270,193 raw) that loads
  // only when a turn with a dispatch is open. Startup and every view keep
  // their caps. Against the same build of main (3,291,457 raw / 1,011,852
  // gzip across 156 files) the aggregate lands at 3,597,820 raw / 1,105,146
  // gzip across 173 files. The chat transcript then imported its decoders from
  // the lean `dev-runtime-wire` facade instead of the whole `dev-runtime`
  // module (registries, GitHub DTOs, history), so the chunk drops to 182,650
  // raw and the aggregate to 3,501,615 raw / 1,080,564 gzip across 171 files;
  // raw ratchets to 3,572,000, gzip to 1,077 KiB (~2% each) and file count
  // to 176 (5-file step).
  // Growth since the last rebaseline across the Machines section, the approved-folder location
  // pane and other Dev and Agent view work (2026-11-02): the aggregate measures 3,627,892 raw /
  // 1,126,094 gzip across 185 files on main 1907dbff, over the 3,572,000 / 1,077 KiB / 176 caps.
  // The two Herdr panes are about 25 KB of it; the rest is spread over many small commits and no
  // single chunk. Raw ratchets to 3,704,000, gzip to 1,121 KiB and file count to 188 (~2% each).
  // Growth since then (2026-11-06): the aggregate measures 3,720,105 raw / 1,159,894 gzip across
  // 195 files on main 57e9fd10, against 3,627,892 / 1,126,094 / 185 on 1907dbff. Attributed per
  // chunk, it is shipped features, not one regression: the Settings pages (shortcuts, file openers,
  // default terminal and editor, harness accounts, launch memory, thread naming, dictation, login
  // item) are about a third of it and mostly lazy; device-local workspace persistence, the shared
  // shortcut registry and settings search land in the startup set (startup 728,055 -> 762,266 raw,
  // 238,430 -> 250,610 gzip, 30 -> 32 files, inside its own caps); the Dev empty view, keyring
  // notice, chat, editor and Files preferences and the janitor view model add the rest. The one
  // avoidable cost, the portable-export validator bundled into Settings for a size constant, moved
  // to its own module (8 KB raw). The gate had not run since 7b31e7e00 removed a Dev entry marker
  // string (fixed in the same change), so none of this was caught earlier. Raw ratchets to
  // 3,795,000, gzip to 1,156 KiB and file count to 200 (~2% each; file count on its 5-file step).
  total: { rawBytes: 3_795_000, gzipBytes: 1156 * 1024, fileCount: 200 },
  // Startup measured 732,351 raw / 239,561 gzip on the same build; raw had
  // 0.67% headroom. Raw ratchets to 730 KiB; gzip to 239 KiB (~2% each).
  // Re-measured for the account-wide directory and inbox (#1174): the
  // workspace startup chunk carries the new directory/inbox routes and
  // client, measured 750,589 raw locally (2026-10-09, CI 750,727); raw
  // ratchets to 748 KiB and gzip to 245 KiB (~2% each).
  // Re-measured for the account results embedded in the Agents and
  // Conversations surfaces (2026-10-13): the directory/inbox client now
  // mounts beside the canonical sidebar lists instead of its own page. Its
  // components load lazily, which kept startup at 767,589 raw locally
  // (786,242 when imported eagerly); raw ratchets to 756 KiB, gzip unchanged.
  // Re-measured for the Heading/Text/AlertDialog migration (2026-10-13): the
  // startup chunk now carries the published typography roles instead of
  // per-surface heading CSS, measuring 250,941 gzip locally and in CI (29 bytes
  // over the old cap); gzip ratchets to 250 KiB (~2% headroom).
  // Re-measured for the shared ThemeProvider (2026-10-13, ADR 0014): the
  // startup chunk carried the published provider and the themes catalogue it
  // resolves from, 854,513 raw / 265,450 gzip against main's 770,769 / 251,791
  // on the same build; raw ratcheted to 852 KiB and gzip to 265 KiB.
  // Lazy catalogue (2026-10-13, ADR 0014): the shell imports the provider's
  // lazy entry and the catalogue loads in a chunk of its own, so startup is
  // 790,013 raw / 253,313 gzip (the catalogue's 34 themes leave: -64,500 raw /
  // -12,100 gzip against the eager build; the provider core and the host's
  // imported-theme projection stay, +19 KB raw / +1.5 KB gzip over main before
  // the provider). Raw ratchets down to 787 KiB and gzip to 253 KiB (~2% each).
  // A catalogue display name in this closure now fails the check outright.
  // Shared theme records (2026-10-13, ui 0.128.4): the host's copy of the
  // projection is gone and the published `lib/theme-records` module serves
  // the same code, so startup stays 790,322 raw / 253,360 gzip (+309 / +47
  // bytes) and the caps hold; the change removes code, not bytes.
  startup: { rawBytes: 787 * 1024, gzipBytes: 253 * 1024 },
  views: {
    // Re-measured for the shared workspace sidebar (2026-10-01, #861): the
    // Virtual view composes the shared WorkspaceSidebar (now
    // AgentSidebar) instead of its own
    // room markup, so the route delta carries the sidebar and sidebar-nav
    // composites plus the shared Sheet: 77,771 raw / 26,357 gzip across 11
    // files (merged with main). Ratcheted past the measured value so the gate keeps ~3%
    // headroom instead of pinning to the build. Re-measured for the
    // cross-view sidebar shell (2026-10-04): 79,803 raw / 27,561 gzip — the
    // published ContextualSidebar + PixelResizeHandle composition replaces
    // the app-local resize handle (the same corvu-core swap Chat documents).
    // Raw keeps its cap; gzip ratchets to the next whole KiB (~4% headroom;
    // the old cap left 87 bytes of headroom).
    // Re-measured for the workspace accordion (2026-10-06, ADR 0011 PR 10):
    // 123,997 raw / 41,925 gzip across 18 files against the same build of
    // main's 81,582 / 27,988 / 14. Virtual mounts the shared
    // AgentSidebar: the workspace-nav tree, the published Tree,
    // Badge, Input and typography composites, and the workspace identity
    // mark join the route; the Share host stays a lazy edge. Raw ratchets to
    // 124 KiB (~2.4% headroom); gzip to 42 KiB (~2.5%).
    // Sidebar bundle trim (2026-10-06): 112,385 raw / 37,459 gzip across 14
    // files against the same build of main's 116,663 / 39,232 / 16. The
    // inline workspace-create row and the shared Input/form-field chunks it
    // alone pulled into this route now load when "New workspace" is hovered,
    // focused or clicked. Raw ratchets down to 111 KiB (~1.1% headroom);
    // gzip to 37 KiB (~1.1%).
    // Desktop regressions (2026-10-06): 112,972 raw / 37,908 gzip across 15
    // files against the same build of main's 112,391 / 37,443 / 14. The
    // sidebar's Conversations and quick actions become shared exports the
    // Dev sidebar's lazy hosts reuse, and the Workspace details link helpers
    // add one small shared chunk. Raw holds; gzip moves to 37.5 KiB (~1.2%).
    // Design-consolidation app changes (2026-10-07): 115,213 raw / 38,663
    // gzip across 16 files against the same build of main's 112,957 / 37,894
    // / 15. The nav tree's per-view leaf meta (time ago, agent counts, room
    // names), the draft-row hint, the group-by mode label and the
    // @adea-ai/ui 0.115 sidebar options. Raw ratchets to 114 KiB (~1.3%
    // headroom); gzip to 39,200 (~1.4%).
    // Unified project creation (2026-10-08): splitting Chat text helpers from
    // the navigation model measures 116,093 raw / 39,095 gzip on cold Linux.
    // Retain the original limits rather than inheriting #1165's headroom
    // increase; aggregate caps and route graph checks also remain unchanged.
    // Headroom restoration (2026-10-08): main then measured 116,096 raw /
    // 39,087 gzip — 640 raw bytes and 113 gzip bytes of headroom. Raw
    // ratchets to 116 KiB, gzip to 39,900 (~2% each).
    virtual: { rawBytes: 116 * 1024, gzipBytes: 39_900 },
    // The chat route composes the shared conversation surface and composer
    // (2026-09-30 migration) instead of app-local markup: 221,045 raw /
    // 65,600 gzip measured — the shared modules carry the keyboard and
    // composition behaviour that used to be tree-shaken into the route.
    // Re-measured for the primitives migration (2026-10-01): 224,213 raw /
    // 64,120 gzip — the settings dialog shares this route's entry, and the
    // agent roster, artifact detail, and settings row now compose shared
    // primitives there. Ratcheted to 224 KB rather than the measured value so
    // the gate carries ~2% headroom instead of the 139 bytes this route had,
    // which made every incidental change a budget failure.
    // Re-measured for the shared workspace sidebar (2026-10-01, #861): the
    // sidebar opens in the shared Sheet below 48rem, so this route now also
    // carries the sheet module graph plus the rail drag-and-drop reorder and
    // launchpad additions: 235,489 raw / 71,808 gzip measured after merging main. Ratcheted to
    // the next rounding step rather than pinning to the build.
    // Re-measured for the cross-view sidebar shell (2026-10-04): 257,431 raw /
    // 83,946 gzip across 36 files. Three drivers, measured against the same
    // build of main (237,734 / 74,907): (1) Chat/Virtual adopt the published
    // ContextualSidebar + PixelResizeHandle composition, so the corvu
    // resizable core lands on this route for the first time (+8.3 KiB gzip,
    // offset by dropping the app-local sidebar-nav-resize-handle) — Dev has
    // carried that core since #1018; (2) the shared dialog/form chunks moved
    // out of startup into this route's delta as the navigation entry stopped
    // importing them eagerly (startup dropped 231,994 → 226,633 gzip, so the
    // Chat journey total is nearly flat); (3) the shared archive shelf footer
    // and update badges add ~2.3 KiB. Raw ratchets to the next 2 KiB step
    // (~1% headroom); gzip to the next whole KiB with the usual ~3.7%.
    // Project sharing (2026-10-06): the sidebar's Share entry, the sharing
    // query/mutation hooks and the lazy dialog's host land the route at
    // 261,885 raw — 1,789 bytes over 254 KiB. Raw ratchets to the next 2 KiB
    // step; the dialog itself stays lazy and gzip keeps its cap.
    // Workspace accordion (2026-10-06, ADR 0011 PR 10): 304,387 raw /
    // 100,339 gzip across 42 files against the same build of main's 261,791
    // / 86,447 / 39 — the same AgentSidebar delta Virtual carries
    // (the views share the chunk, so a Chat-then-Virtual journey pays it
    // once). Raw ratchets to 300 KiB (~0.9% headroom) and gzip to 100 KiB
    // (~2%).
    // Sidebar bundle trim (2026-10-06): 296,246 raw / 97,633 gzip against the
    // same build of main's 297,244 / 97,895. Chat's own entry still imports the
    // shared Input, so only the workspace-create row itself leaves the route.
    // Raw ratchets down to 294 KiB (~1.6% headroom); gzip to 97 KiB (~1.7%).
    // Design-consolidation app changes (2026-10-07): 300,345 raw / 99,426
    // gzip against the same build of main's 298,056 / 98,800; the same
    // workspace-nav delta Virtual carries. Raw holds; gzip ratchets to
    // 98 KiB (~0.9% headroom).
    // The machine-wide janitor shares the registry/decoder chunks this route
    // pulls, and the owner audit's entry fixes touch the same workspace shell
    // (2026-10-07): 301,071 → 301,621 raw. Raw ratchets to 296 KiB (~0.7%
    // headroom); gzip holds at 98 KiB.
    // Shared UI 0.120 (2026-10-07): the toolbar Button variant and the
    // 0.118-0.119 theme fixes land 303,431 raw / 100,845 gzip in CI, 327 and
    // 493 bytes over the 296 KiB / 98 KiB caps. Both ratchet to the next
    // whole KiB.
    // Agent profile availability copy (#1138) and the themes 0.9.10
    // provenance strings (#1139) land 304,158 raw in CI and 304,194 on a
    // workstation build of the same tree — over the exact-pinned 297 KiB cap
    // by 30–66 bytes. The same lesson this route documented on 2026-10-01:
    // a cap pinned to the last build leaves zero headroom. Raw ratchets to
    // the next whole KiB; gzip holds at 99 KiB.
    // Raw headroom restoration (2026-10-07): the #1144 ratchet left the raw
    // cap 1,069 bytes above this build of main's 304,083 (~0.4%), so the next
    // shared-UI bump fails before anyone can ratchet. Raw moves 298 → 303 KiB,
    // the whole-KiB step that restores the ~2% headroom the 2026-10-01
    // re-baseline documented instead of pinning to the build; gzip holds.
    // Conversation-stack rewire (#811 phase 2, 2026-10-07): the route's
    // conversation pane, composer menus and status lines now compose the
    // published @adea-ai/ui 0.121 ConversationPane/ComposerMenu/status slot;
    // measured 305,264 raw / 101,405 gzip across 45 files. Raw fits inside
    // the restored 303 KiB cap; gzip is 29 bytes over 99 KiB, so it ratchets
    // to the next whole KiB — the deleted app-local families offset most of
    // the shared panel's weight.
    chat: { rawBytes: 303 * 1024, gzipBytes: 102 * 1024 },
    // The library route composes the shared ListGroup/ListRow composites
    // (2026-09-29 rebuild) instead of raw divs; that costs ~2 KB raw over the
    // hand-rolled markup and is the point of the change. Re-measured for the
    // shared-UI 0.79 → 0.89.1 bump (2026-09-30): 10,999 raw / 4,060 gzip —
    // the shared Input chunk in this route's delta grew with the published
    // editor row reflow; the page itself is unchanged. Re-measured again for
    // the shared catalog browser (2026-10-01): 11,433 raw / 4,209 gzip —
    // the shared input-group now splits into its own chunk in this route's
    // delta (the plugins dialog became a second importer). Ratcheted to the
    // next whole KiB rather than the measured value; on a route this small one
    // chunk split swings hundreds of bytes, and the old cap sat 61 bytes above
    // main's own build. Re-measured for the shared dev sidebar (2026-10-01,
    // #853): 12,408 raw / 4,875 gzip across 4 files — the archive shelf is this
    // route's second ListRowControl importer, so rolldown splits
    // list-row-control into its own chunk (net +220 raw over main's 12,188/3
    // files; gzip stays under the 5 KiB cap). Ratcheted to the next whole KiB
    // for the same reason as above. Re-measured for the launchpad grid
    // (2026-10-01): 7,860 raw / 3,333 gzip across 4 files — the tile grid
    // drops the shared list-row/badge composites for plain hooks, so the
    // caps keep their headroom untouched.
    appLibrary: { rawBytes: 13 * 1024, gzipBytes: 5 * 1024 },
    // Re-baselined 40 → 41 KiB (2026-10-04, #1018): the shared annotation
    // surface adoption lands its geometry module in the Dev View shell;
    // measured 41,346 gzip. Re-measured for the cross-view sidebar shell
    // (2026-10-04): 132,313 raw / 45,745 gzip across 22 files against the
    // same build of main (127,347 / 40,998). The shell delta now carries the
    // shared dialog/form chunks that left startup (−5.4 KiB gzip there, so
    // the Dev journey total moves 272,992 → 272,378 gzip — slightly better),
    // plus the genuinely new shared archive shelf (1.6 KiB gzip), the
    // published ContextualSidebar composition around DevSidebarNavigation
    // (now DevWorkspaceSidebar)
    // (+1.5 KiB), the shared StatusChip/Badge/ListRowControl adoptions, and
    // the shell-owned utility owner while the standalone fallback still
    // constructs it eagerly. Raw ratchets to the next whole KiB (~1.4%
    // headroom); gzip to the next whole KiB above the measurement.
    // Re-measured for the add-project authorize surface and the pane empty
    // states (2026-10-05, #1033): 135,786 raw / 47,334 gzip across 25 files
    // locally, 135,885 raw in the pinned CI build — the authorize form and
    // its sidebar opener registration, the terminal/files select-a-project
    // empty states, and the Minimize2/Play/Square/FilePlus/FolderPlus icons
    // join the shell. Raw ratchets to the next whole KiB; gzip to the next
    // whole KiB above the measurement, same as the #1018 re-baseline.
    // The #666 sidebar-scale seam (the DEV-only devSidebarScale param and
    // the fixture groups' module boundary) costs 136,225 raw on the same
    // build — 33 bytes over the 133 KiB cap. Raw ratchets to the next whole
    // KiB, same as the #1033 re-baseline.
    // The shared workspace sidebar in Dev (2026-10-06, ADR 0011 PR 10b):
    // 183,639 raw / 62,430 gzip across 29 files against the same build of its
    // base (main: 131,570 / 45,777 across 23). Dev now
    // renders the shared `@adea-ai/workspace-nav` accordion Chat already
    // loads (its 33,633-byte chunk, which absorbed the ContextualSidebar
    // composition), plus the Dev NavTree projection, its bounded
    // worktree/run/diff reads and the sidebar controller (+17,484 in the Dev
    // entry), and the shared Input/FormField and the activity sets leaf status
    // reuses. The retired Dev sidebar shell and StatusChip leave the route.
    // Raw ratchets to 182 KiB (~1.5% headroom); gzip to 62 KiB (~1.7%).
    // Sidebar bundle trim (2026-10-06): 173,768 raw / 59,026 gzip across 27
    // files against the same build of main's 183,435 / 62,366 / 29. The lazy
    // Dev loader names the exports it reads (a namespace preload had kept
    // every `@adea-ai/dev-view` barrel export, the DEV-only fixture workspace
    // among them), and the workspace-create row and its Input/form-field
    // chunks leave the route. Raw ratchets down to 173 KiB (~1.9% headroom);
    // gzip to 59 KiB (~2.4%).
    // The entry audit's dev-view fixes grow the shell chunk (2026-10-07):
    // CI measures 177,280 raw (local builds measure ~2.7 KB lighter).
    // Shared UI 0.117 (2026-10-07): the published rung grip, the comfortable
    // transcript density and the rail-aware sidebar sheet width replace Dev's
    // local restyles, so the shared resizable and transcript parts grow while
    // the Dev stylesheet shrinks; the 174 KiB cap above still holds both.
    // Headroom restoration (2026-10-08): the same build of main measures
    // 178,074 raw / 60,202 gzip — 102 raw bytes of headroom. Raw ratchets to
    // 178 KiB, gzip to 60 KiB (~2% each).
    // #1168 (2026-10-08, collapsed Files row + shared resize grips) re-splits
    // the shell closure: 336,210 raw / 91,171 gzip across 27 files (+158 KB
    // raw over the 178,074 above; the gzip side stays far under its cap).
    // Its merge moved raw to 329 KiB without a comment — 0.2% headroom.
    // Raw ratchets to 335 KiB (~2%); gzip holds at 105 KiB (~18% headroom,
    // worth re-tightening on the next re-measure of this route).
    // Library parts for the repository registry (2026-10-13): Collapsible,
    // Item and Alert replace the native details and the local `.dev-tree-*`
    // rows, so the shell closure grows. CI measures 343,135 raw (95 bytes over
    // the 335 KiB cap above); raw ratchets to 342 KiB (~2% headroom).
    devShell: { rawBytes: 342 * 1024, gzipBytes: 105 * 1024 },
    // Re-measured for the cross-view sidebar shell (2026-10-04): 172,791 raw
    // / 58,778 gzip across 19 files under the async-closure methodology this
    // gate now uses (Dev entry roots plus the shared utility host's nested
    // lazy pane imports). The rebase adopted #1018's shared AnnotationSurface
    // and ListRowControl/StatusChip compositions inside the shared panes,
    // which is what pushed past the 168 KiB / 56 KiB drafted here. Raw
    // ratchets to the next 2 KiB step (~3% headroom); gzip to the next whole
    // KiB step (~4.5%).
    // The #677 off-thread diff render boundary (worker wrapper, protocol
    // guards, the save-conflict model, and diff navigation) rides the
    // source-control app chunk inside this partition: 179,419 raw on the
    // same build — 1,243 bytes over the 174 KiB cap. Raw ratchets to the
    // next whole KiB; gzip stays at its measured step.
    // Workspace accordion (2026-10-06, ADR 0011 PR 10): the published Tree
    // composite now also loads with Chat/Virtual, so rolldown re-splits the
    // chunk the panes share with it: 178,335 raw / 61,542 gzip against the
    // same build of main's 178,006 / 60,882 (102 bytes over 60 KiB gzip).
    // Gzip ratchets to the next whole KiB; raw keeps its cap.
    // Repository registry on library Collapsible, Item and Alert (#1317, #1318
    // harness pane): the shared utility open route measures 181,693 raw,
    // 1,469 bytes over the 176 KiB cap. Raw ratchets to 181 KiB (~2% headroom).
    // Machines section (2026-11-02, 871f0cf2): the Agents pane loads it on demand as its own 11 KB
    // chunk, and the route charges every nested lazy pane, so it adds its full weight here (and to
    // the shared utility open route, which stays inside this cap). The approved-folder location
    // pane and its folder view are measured as their own route below, not here. On main 1907dbff
    // the route measures 193,220 raw / 63,308 gzip, over the 181 / 61 KiB caps; both ratchet to
    // the next whole KiB with ~2% headroom: 192 KiB raw, 63 KiB gzip.
    devUtilityPanes: { rawBytes: 192 * 1024, gzipBytes: 63 * 1024 },
    // xterm 6.0.0 (2026-10-01, #883) ships a larger terminal core than 5.5:
    // the route measures 197,372 gzip (raw stays well under the cap). 197 KiB
    // carries ~2.2% headroom instead of leaving the cap pinned to the build.
    // Re-measured for the 2026-10 dependency update (#1004): shared UI
    // 0.105.0, themes 0.9.7, and the xterm addon minors land the route at
    // 812,192 raw / 210,342 gzip. 800 KiB raw / 211 KiB gzip keep round caps
    // with roughly the same headroom ratio instead of pinning to the build.
    // Re-measured for the source control app (2026-10-03, #1003): this route
    // carries the whole Dev Runtime contract (definitions, whose body types
    // `validateType` parses at runtime, and every reply decoder), and the 49
    // pull request operations (20 `dev.github`, 29 `dev.gitlab` mirrors) add
    // 32,406 raw over main's 812,684, landing at 845,090 raw / 214,466 gzip.
    // 832 KiB raw keeps the same ~0.8% headroom; gzip re-measured for the
    // cross-view sidebar shell (2026-10-04): 846,161 raw / 220,890 gzip —
    // this route's closure contains the Dev shell, so it inherits the same
    // partition shift and shared-composition cost documented there (main
    // measured 839,726 / 215,424 in the same build). Raw keeps its cap;
    // gzip ratchets to the next whole KiB step (~2.5% headroom).
    // seroval 1.5.6 → 1.6.8 (the security override for GHSA-p6vx-979v-rg4c /
    // GHSA-jp82-f5mq-hwhp; solid-js still pins ~1.5.4, so the override moves
    // the whole runtime) costs this route 852,808 raw on the same build —
    // +840 bytes over the 832 KiB cap. Ratchet raw one whole KiB; gzip stays
    // at its measured step.
    // That left 184 bytes of headroom. The operations stacked behind #1043
    // (cross-workspace summary, memory, connections, project bindings) each
    // add contract entries this route carries, so raw ratchets to 840 KiB
    // (~0.9% over the 852,808 measurement, the ratio the #1003 re-baseline
    // kept) instead of re-baselining once per operation; gzip is unchanged.
    // The shared workspace sidebar in Dev (2026-10-06, ADR 0011 PR 10b)
    // carries the same Dev-shell delta into this route: 902,517 raw / 238,249
    // gzip against its base build's 854,530 / 223,215 (+47,987 / +15,034:
    // the shell's sidebar modules, partly offset by a smaller command chunk
    // split on this route). Raw ratchets to 888 KiB (~0.8% headroom); gzip
    // to 234 KiB (~0.6%).
    // Main then measured 911,248 raw / 240,075 gzip (51a0d9a37) — over both
    // caps after the resources sheet (#1067). The sidebar bundle trim
    // (2026-10-06) brings the route to 904,867 / 238,237 with the Dev-shell
    // savings above (the terminal pane keeps its own Input import). Both caps
    // hold.
    // The machine-wide janitor command surface (2026-10-06, four registry
    // operations with their strict DTO decoders) lands the route at
    // 910,550 raw / 239,370 gzip; raw ratchets to 896 KiB (~0.8% headroom),
    // gzip still holds at 234 KiB.
    // Headroom restoration (2026-10-08): the same build of main measures
    // 907,410 raw / 237,523 gzip — gzip had 0.87% headroom. Raw ratchets to
    // 904 KiB, gzip to 237 KiB (~2% each).
    // #1168 (2026-10-08) grows the route again to 912,088 raw / 239,283
    // gzip, back under 1.5% headroom on both caps (1.49% / 1.42%). Raw
    // ratchets to 909 KiB, gzip to 239 KiB (~2% each).
    devTerminal: { rawBytes: 909 * 1024, gzipBytes: 239 * 1024 },
    // Same delta on the editor route (2026-10-06, ADR 0011 PR 10b): 541,499
    // raw / 171,081 gzip against its base build's 490,226 / 154,545. Raw
    // ratchets to 532 KiB (~0.6% headroom); gzip to 168 KiB (~0.6%).
    // Sidebar bundle trim (2026-10-06): 532,750 raw / 167,820 gzip against
    // the same build of main's 542,417 / 171,160 — the Dev-shell savings.
    // Raw ratchets down to 525 KiB (~0.9% headroom, the terminal route's
    // ratio); gzip to 166 KiB (~1.3%).
    // The machine-wide janitor (2026-10-07) shares the registry/decoder
    // chunks this route pulls: 538,169 raw. Raw ratchets to 530 KiB
    // (~0.9% headroom); gzip holds at 166 KiB.
    // Headroom restoration (2026-10-08): the same build of main measures
    // 539,348 raw / 169,496 gzip — gzip had 0.29% headroom. Raw ratchets to
    // 537 KiB, gzip to 169 KiB (~2% each).
    // #1168 (2026-10-08) carries the same shell-closure split onto this
    // route: 697,197 raw / 200,446 gzip across 34 files (+158 KB raw over
    // the 539,348 above). Its merge moved raw to 681 KiB without a comment —
    // 147 bytes of headroom. Raw ratchets to 695 KiB (~2%); gzip holds at
    // 210 KiB (~7% headroom, worth re-tightening on the next re-measure).
    devEditor: { rawBytes: 695 * 1024, gzipBytes: 210 * 1024 },
    // Approved-folder location pane (2026-11-02, Herdr Core): the pane and its read-only folder
    // Files and Source Control view, measured as the route it adds to the Dev shell. It hosts the
    // runtime terminal, which stays the Dev terminal route's weight. 14,314 raw / 5,573 gzip across
    // 2 files on main 1907dbff.
    devLocationPane: { rawBytes: 15 * 1024, gzipBytes: 6 * 1024 },
  },
}

const ENTRY_CHUNK_NAME = /^index-[\w-]{8}\.js$/
const THEME_CATALOGUE_MARKERS = ['Catppuccin Mocha', 'Tokyo Night Storm', 'Solarized Light']

// The desktop lane's caps, enforced by `apps/web/start/check-client.ts --desktop`, which
// apps/desktop/scripts/client.ts runs after every desktop client build (the e2e lane's headless
// shell and the release lane build through it). The desktop package carries all workspace routes,
// native adapters and lazy editor grammars, so the legacy caps above do not fit it.
//
// How these numbers are set: each cap is the measured production desktop output plus about 2%
// headroom, rounded up (to 10 bytes under 50 KB, 100 bytes under 1 MB, 1,000 above). Gzip is
// Node's zlib default level, as the gate measures it. The headroom absorbs hash and origin noise
// between builds, not features: a change that grows a route past its cap re-measures and states
// why in this comment, as the Dec 10 baseline did.
//
// Measured Dec 11 2026 (main at 7728e26, `bun apps/desktop/scripts/client.ts`):
//   total      7,624,371 raw / 2,554,364 gzip / 644 files
//   startup    1,325,739 raw /   476,830 gzip / 164 files
//   Virtual 145,037 / 58,441; Chat 323,548 / 125,048; App Library 14,264 / 5,415;
//   Dev View shell 473,266 / 173,371; Dev utility panes 502,310 / 176,917;
//   shared utility open 838,626 / 247,789; Dev terminal 1,078,254 / 338,841;
//   Dev editor 853,489 / 297,958; Dev location pane 17,091 / 7,174.
// The Dec 10 baseline (7,362,403 raw / 640 files, startup 1,319,336) grew mainly through the
// Catppuccin file icons (dev-view file-icons/engine.ts with @iconify-json/catppuccin's whole
// icons.json, 315,375 raw in one on-demand chunk). The shared utility host now reaches it, so
// opening that host has its own cap instead of sharing the Dev utility panes cap; subsetting
// that icon set is the way to bring it back down.
//
// Re-measured Dec 11 2026 for installable apps (feat/app-packages on main f50a97b):
//   total      7,829,888 raw / 2,635,525 gzip / 663 files
//   startup    1,391,959 raw /   503,208 gzip; App Library 14,566 / 5,408.
// Installed apps run on ADEA's own Solid, so the shell keeps Solid's whole client API (stores,
// projections, optimistic state and the DOM runtime the Solid compiler emits) even where the shell
// itself doesn't call it. Startup grew 49,267 raw / 18,900 gzip, 42,030 raw of it in the chunk
// that holds Solid (app-sdk host-modules.ts lists exactly what is shared; server and hydration
// APIs stay out). The rest is the app registry and the App Library's installable apps section.
//
// Re-measured Dec 11 2026 with every view on the App SDK (Agent, Kanban and Virtual as kept
// regions; Home, Settings and the App Library as SDK apps), on main 52931ae, which measures
// startup 1,410,675 / 510,302 and 669 files:
//   startup    1,413,781 raw /   512,192 gzip (+3,106 / +1,890); App Library 14,914 / 5,547
//   (+177 / +67); 684 files (+15).
// The registry chunk now holds every built-in app's contributions: Home's widgets, the Settings
// pages (labels, groups, icons and descriptions that left workspace-settings-sections) and the
// Home, Settings and App Library apps themselves. Agent and Virtual left the shell's own keep-alive
// code, and the Agent Sim is its own lazy chunk, which takes back most of that. Each widget and
// app view is its own lazy chunk. These caps grow by exactly those deltas, so the headroom stays
// what it was. Dev utility panes is unrelated: main 52931ae already measures 512,718 / 180,831 in
// a local build, over its cap, and that cap now covers it.
//
// Re-measured Dec 11 2026 for the terminal app catalog (dev-view terminal/programs.ts and the
// thesvg-color subset), against main b7704d5, which measures 7,884,807 raw / 2,657,476 gzip:
//   total      8,209,377 raw / 2,774,730 gzip / 684 files (+324,570 / +117,254, no new files)
//   Dev View shell 497,629 / 182,255, Dev terminal 1,103,066 / 347,900, Dev editor 877,869 /
//   306,843 (each +26,355 raw / about +9,220 gzip)
// The Dev routes carry the command table that names about 1,150 terminal programs (sbx, kubectl
// helpers, frameworks, test runners, package managers, monitors, network and secret tools). The
// total also counts 221 more brand logos in the on-demand app icon chunk, which loads only when a
// tile draws one; logos over about 1.8 KB gzip, and dark-on-dark or empty ones, became Lucide glyph
// tiles instead. Each cap grows by exactly those deltas, so the headroom stays what it was.
//
// Re-measured Dec 12 2026 for the App Library's installed-app tiles (Community badge, Update and
// Uninstall on the grid; the section reports its state up and owns their dialogs), on main
// 52e971f: App Library 16,402 raw / 6,059 gzip (+1,488 / +512 over the 14,914 / 5,547 last
// measured). The badge, buttons and dialogs load with the lazy section's chunk; what stays in the
// route is the page's state, the lazy wrapper and the section's new props. The cap grows by that
// delta.
//
// Dec 15 2026: @lucide/solid 1.88 (with @adea-ai/ui 0.180.18) compiles every icon to its own
// templates and effects, which put startup 51,314 raw over these caps. apps/web/start/
// lucide-icon-data.ts draws the icons as data through the package's shared Icon again; on main
// 1f07520 that measures startup 1,372,344 / 489,534 and total 8,267,833 / 2,788,530 across 645
// files, so the caps stay where they were.
//
// Re-measured Dec 15 2026 for prompt links, the Dev sessions companion page and guest links
// (adea#398, #407, #409), against main 6fe4690, which measures 8,267,924 raw / 2,788,652 gzip
// across 645 files:
//   total      8,330,730 raw / 2,812,156 gzip / 654 files (+62,806 / +23,504, +9 files)
// Every new surface is its own lazy chunk (the prompt link review, the guest share dialog and its
// model, the guest page, the Dev sessions page and its relay reader); startup grows 3,526 raw /
// 992 gzip for the hash watcher and the copy action, inside its cap. The total cap grows by
// exactly that delta, so the headroom stays what it was.
//
// Re-measured the same day for the control half of the Dev sessions companion (adea#407: start a
// session, answer permission prompts, follow-ups, session links and alerts), against the build
// above: total 8,347,744 raw / 2,817,008 gzip / 655 files (+17,014 / +4,852, +1 file), in the Dev
// sessions page's lazy chunks; startup measures 1,376,073 / 490,582, inside its cap. The total cap
// grows by exactly that delta again.
//
// Re-measured Dec 15 2026 for Switch agent, Fork from turn and Compare agents (adea#399, #402),
// against main 6fe4690, which measures 8,267,924 raw / 2,788,652 gzip across 645 files:
//   total      8,327,932 raw / 2,812,154 gzip / 660 files (+60,008 / +23,502, +15 files)
// The switch and comparison dialogs, their handoff, comparison and worktree models, and the
// shared table, collapsible and code-block chunks they reach load only when a dialog opens; Chat
// grows 434 raw / 775 gzip and startup 469 / 167, inside their caps. The total caps grow by
// exactly those deltas, so the headroom stays what it was.
//
// Re-measured Dec 16 2026 for session sleep and groups (adea#394, #397), Source Control review
// notes and change attribution (adea#395, #405), and repository project actions and
// multi-repository task folders (adea#396, #401), merged together onto main a0a0bef with a plain
// `vite build --config vite.desktop.config.ts`:
//   total      8,488,471 raw / 2,869,294 gzip / 689 files (+116,463 / +39,792 over the caps)
//   Dev View shell 510,941 / 188,254 (+1,741 / +2,054); Dev utility panes 613,400 / 217,642
//   (+100,600 / +36,742, raw re-measured onto main 90b0f96); Dev terminal gzip 356,129 (+1,129);
//   Dev editor gzip 313,946 (+646)
// The session-groups model and sleep preference ride in the Dev shell; the wake notice, sleep
// actions, review send dialog and attribution evidence (the strict session-history and event
// decoders) load lazily with the utility panes; the Project actions palette and Task folders
// dialog are lazy chunks of their own. The figures include main's own growth since the caps were
// last set (paired sandbox restart, file save and Git index in the Dev shell; the external agent
// connections on the Agents page). Startup and every
// other view stay inside their caps. These caps are set to exactly the measured values.
//
// Re-measured Dec 16 2026 for prompt links, guest links and remote Dev session control (adea#398,
// #407, #409) and isolated provider accounts and user workflows (adea#400), merged onto main
// bb61532 with a plain `vite build --config vite.desktop.config.ts`:
//   total      8,604,309 raw / 2,910,362 gzip / 701 files (+115,838 / +41,068, +9 files)
//   Dev View shell 511,211 / 188,345 (+270 / +91); Dev terminal gzip 356,492 (+363, which includes
//   main's terminal cell refit); Dev editor gzip 314,036 (+90)
// The prompt link review, guest pages, Dev sessions companion, provider accounts and workflows
// pages are lazy chunks; the Dev views grow only by the peer-dev operation table. Startup and
// every other view stay inside their caps. These caps are set to exactly the measured values.
//
// Re-measured Dec 16 2026 with workflow step evidence (adea#400) and the remote execution
// stack (#410) on main 17c96eb4: 8,615,047 raw / 2,917,504 gzip across 705 files.
// Dev View shell is 511,353 raw / 188,172 gzip. Workflow history and the step worker remain
// lazy, as do preview and placement. After narrowing the Machines controller import (#416),
// the utility views fit their original caps. The total measures 2,917,659 gzip bytes, with
// the same file count, so the total gzip cap rounds up to the next 256-byte boundary.
//
// Re-measured Dec 16 2026 for the guest links security review fixes (adea#409, rounds 1 and 2)
// with a plain `vite build --config vite.desktop.config.ts` and `start/check-client.ts --desktop`:
// main ad8b045c measures 8,612,453 raw / 2,917,298 gzip across 705 files, the fixes 8,614,839 raw /
// 2,918,126 gzip (+2,386 / +828, no new file: the guest page's open step, the dialog's refusal
// toasts and the kept keys' conversation and expiry, all in their existing lazy chunks). Startup
// and every view stay inside their caps. The total gzip cap is that measured main plus the delta,
// 2,918,126; the raw total still fits.
//
// Re-measured Dec 17 2026 for plugin logos from the harness icon pack (thesvg-color) with
// `bun apps/desktop/scripts/client.ts`: main d186a03 already measured 8,624,464 raw / 2,920,878
// gzip across 706 files, Dev View shell 512,342 / 188,328 (over its 511,353 cap before this
// change). With the change: 8,831,283 raw / 2,998,346 gzip across 708 files (+206,819 / +77,468,
// +2 files: the 186 plugin logos are their own lazy chunk, plugin-icons-subset, loaded only by
// the Plugins dialog, plus its loader). Dev View shell 512,529 / 188,444 (+187 / +116, the
// exported appearance hook). Main was also over Dev terminal (1,131,390 / 358,347 against
// 1,127,000 / 356,493); with the change Dev terminal measures 1,131,577 / 358,464 and Dev editor
// gzip 314,101 (+113). Startup and every other view stay inside their caps. The caps are the
// measured values, gzip total rounded up to the next 256-byte boundary.
//
// Re-measured Dec 17 2026 for @adea-ai/ui 0.181.7 (Toaster region sm:max-w-sm -> sm:max-w-140, so
// toast cards are 528px instead of 352px) with `bun apps/desktop/scripts/client.ts` on main
// 3ea2d01: total 8,831,284 raw / 2,998,542 gzip (+1 / +17 from the longer class), Dev View shell
// gzip 188,456 (+12), Dev terminal gzip 358,473 (+9), Dev editor gzip 314,117 (+16). Raw sizes of
// every view are unchanged; the gzip deltas are the renamed chunk hashes. Caps are the measured
// values, gzip total rounded up to the next 256-byte boundary.
//
// Re-measured Dec 17 2026 for the toast sweep (@adea-ai/ui 0.181.8, whose no-inline-alerts flags
// conditional status lines; the update dialog's "up to date", the theme-recovery notice, Dev
// placement checkout errors and the Settings archived rows became toasts) with
// `bun apps/desktop/scripts/client.ts` on main 88bac60 plus the change: total 8,832,702 raw /
// 2,999,698 gzip / 709 files, Dev View shell 513,511 / 188,770 (+982 raw), Dev terminal
// 1,132,559 / 358,787, Dev editor 897,522 / 315,188. Startup and the other views stay inside their
// caps. Caps are the measured values, gzip total rounded up to the next 256-byte boundary.
//
// Re-measured Dec 18 2026 for window capture Cancel and Escape, its outcome toasts, and the
// pop-out window-limit toast (adea#406, adea#404) with `bun apps/desktop/scripts/client.ts` on
// main 33c8efc: before 8,825,750 raw / 2,999,253 gzip / 709 files, after 8,827,180 / 2,999,939
// (+1,430 / +686, no new files). Startup 1,385,835 / 492,464 (+599 / +265) and every view stay
// inside their caps. Only the gzip total grows: measured value rounded up to the next 256 bytes.
//
// Re-measured Dec 18 2026 for the Dev device-check fixes (session group crash, pop-out draft
// conflicts and live model settings, Sleep's host rule and busy state, Providers loading) with
// `bun run test:bundle:dev-view` on main c13c34f, which already measures over its caps:
// 8,834,938 raw / 3,001,834 gzip / 709 files, Dev View shell 513,551 / 188,781, Dev terminal
// 1,132,631 / 358,824, Dev editor 897,562 / 315,201. With the fixes: 8,837,566 / 3,002,563
// (+2,628 / +729, no new files), Dev View shell 514,306 / 188,990 (+755 / +209), Dev terminal
// 1,133,386 / 359,030 (+755 / +206), Dev editor 898,317 / 315,409 (+755 / +208): the shared live
// settings module and the sleep busy state ride in the Dev shell. Startup 1,386,458 / 492,634
// (+179 / +52) and the other views stay inside their caps. Caps are the measured values, gzip
// total rounded up to the next 256-byte boundary.
//
// Re-measured Dec 18 2026 for the session-commit / MCP-launch fixes (review-note keys stay in the
// note, the Git bar names the session's GitButler branch, the auto-commit line in GitButler's
// Learn more) with `bun run test:bundle:dev-view`, before and after on the same machine: total
// +674 raw / +322 gzip / +1 file, Dev View shell +144 / +195, Dev terminal +144 / +192, Dev editor
// +144 / +195. Each cap grows by exactly its measured delta, gzip total rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 for the app slots (top bar buttons, file icon maps) and Shift-at-start
// safe mode with `bun run test:bundle:dev-view`, before and after on the same machine: total
// +4,665 raw / +1,602 gzip, no new files; startup +5,720 / +2,310 and every view inside its cap.
// The total grows by exactly its measured delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 05:30Z on main 4e57c5f4 with `bun scripts/client.ts` in apps/desktop (the
// release lane's own check; main CI does not build the desktop client, so it drifted unseen).
// v0.164.1 (432c1a27) measured 8,821,989 raw / 2,998,239 gzip / 709 files on the same machine,
// inside its caps; the App Library slots, sharing, safe mode and kanban card slot merged since
// brought main to 8,854,442 / 3,008,607 / 712, which failed every hosted release build. The total
// is set to that measurement, gzip rounded up to 256 bytes. Startup and every view stay inside.
// The App Library's Set up the Windows sandbox button (adea !1805), measured the same way on
// main 4e57c5f4: +845 raw / +201 gzip, no new files; gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 06:05Z with `bun apps/desktop/scripts/client.ts` on main c7f7161f plus
// the omarchy device-run fixes (Open in new window on session tabs and "Not checked yet" for
// harness installs never run, adea !1812) and the guest suggestion label (adea !1811): main
// 8,855,287 raw / 3,008,969 gzip / 712 files, with both 8,856,791 / 3,009,387 / 712 (+1,504 /
// +418, no new files). Startup and every view stay inside their caps. The total is the measured
// value, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 06:10Z with `bun apps/desktop/scripts/client.ts` on main 56a17a77 and on
// main plus the switch, fork and compare handoff fixes (handoffs reach terminal agents, the new
// session opens, the source chat follows its new generation): 8,856,791 raw / 3,009,387 gzip / 712
// files, then 8,857,586 / 3,009,582 / 712 (+795 / +195, no new files). Startup and every view stay
// inside their caps. The total grows by exactly its measured delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 06:40Z with `bun apps/desktop/scripts/client.ts` on main 725ee892 and on
// main plus the omarchy task folder, prompt link draft and Linux editor/terminal fixes (adea#401
// base branch and toast, adea#398 Open as draft waits for the Agent view's workspace): 8,857,586
// raw / 3,009,582 gzip / 712 files, then 8,857,862 / 3,009,695 / 712 (+276 / +113, no new files).
// Only the raw total is over its cap; it grows by exactly the delta. The gzip total stays inside
// its cap, and startup and every view stay inside theirs.
//
// Re-measured Dec 18 2026 07:00Z with `bun apps/desktop/scripts/client.ts` on main 725ee892 and on
// main plus the omarchy wake, idle-sleep and review-note fixes (a woken session's chat follows its
// new generation, idle sleep runs for the whole workspace, a person's saved line is relabelled when
// its evidence lands, persistent toasts leave with their chat): 8,857,586 raw / 3,009,582 gzip /
// 712 files, then 8,860,994 / 3,011,300 / 714 (+3,408 / +1,718, +2 files: the idle sleep scheduler
// loads on its own, and the sleep planner it shares with the Dev sidebar becomes its own chunk).
// Startup and every view stay inside their caps. The total grows by exactly its measured delta,
// gzip rounded up to 256 bytes.
//
// Measured together at 09:20Z on main 0a1238e8 (the first change merged) plus the second:
// 8,861,270 raw / 3,011,363 gzip / 714 files. The total is that measurement, gzip rounded up to
// 256 bytes.
//
// Re-measured Dec 18 2026 with `bun apps/desktop/scripts/client.ts` on main e6319d2a and on main
// plus the compare, switch and fork follow-ups (the comparison table's first read, finished and
// untracked-file figures, Clean up that removes the worktree, idle agents stopped without asking
// and terminal agents ended with their terminal, one bubble for a launch prompt): 8,861,270 raw /
// 3,011,363 gzip / 714 files, then 8,865,275 / 3,012,486 / 714 (+4,005 / +1,123, no new files).
// Startup and every view stay inside their caps. The total grows by exactly its measured delta,
// gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 11:10Z with `bun apps/desktop/scripts/client.ts` on main dd71651c plus
// the omarchy re-run fixes (a session menu reads the runs again for Sleep, Send review says how
// every attempt ended and bounds its queue commands): 8,865,275 raw / 3,012,486 gzip / 714 files,
// then 8,866,436 / 3,012,932 / 714 (+1,161 / +446, no new files). Startup and every view stay
// inside their caps. The total grows by exactly its measured delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 12:20Z with `bun apps/desktop/scripts/client.ts` on main 5ca73a10 and on
// main plus the second omarchy re-run fixes (a terminal pane names the host's harness at the prompt
// it was typed at, a session menu reads the session list again for Sleep, Compare opens over a
// terminal-driven chat and follows its candidates live): 8,866,436 raw / 3,012,932 gzip / 714
// files, then 8,867,101 / 3,013,246 / 714 (+665 / +314, no new files). Startup and every view stay
// inside their caps. The total grows by exactly its measured delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 13:10Z with `bun apps/desktop/scripts/client.ts` on main 7757fe9c and on
// main plus the third omarchy re-run fixes (Compare starts the model its picker shows, a session's
// pane and tab are named for its live run's harness): 8,867,101 raw / 3,013,246 gzip / 714 files,
// then 8,868,624 / 3,013,764 / 714 (+1,523 / +518, no new files). Startup and every view stay
// inside their caps. The total grows by exactly its measured delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 16:10Z with `bun apps/desktop/scripts/client.ts` on main 6975967e with
// and without the conversation-delete fix (!1830: a delete sent from the undo toast's cleanup goes
// out on the next microtask): 8,868,624 raw / 3,013,764 gzip / 714 files, then 8,868,646 /
// 3,013,643 / 714 (+22 / -121, no new files). Startup and every view stay inside their caps. The
// total raw cap grows by exactly its measured delta; the gzip cap already covers it.
//
// Re-measured Dec 18 2026 17:43Z by the build job of !1850 (scripts only, so its client code is
// main afb3ed56's, unchanged through 603622d0): 8,871,104 raw / 3,014,811 gzip / 714 files against
// 8,868,646 / 3,014,400 / 714 (+2,458 / +411, no new files). The growth came in with the client
// changes merged after 6975967e (dev-view portable handoffs in bytes, the private Control Plane
// origin and VPC binding, the capture-a-window notice), whose pipelines did not run the build
// lane. Startup and every view stay inside their caps. The total grows by exactly its measured
// delta, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 18:35Z with `bun apps/desktop/scripts/client.ts` on main 47e301ad (the
// merge of !1856) and on main 9847f025: 8,871,109 raw / 3,014,818 gzip / 714 files both times,
// 5 raw bytes over the cap set above from !1850's build job (+5 / -93 against those figures, no
// new files). Startup and every view stay inside their caps. The total raw cap grows by exactly
// its measured delta; the gzip cap already covers it.
//
// Re-measured Dec 18 2026 20:20Z with `bun apps/desktop/scripts/client.ts` on main 1856c66 with
// and without typed user-workflow step outputs (control-plane#216: declared output fields,
// approval deadlines and reject reasons in the workflows pane): 8,871,031 raw / 3,014,845 gzip /
// 714 files, then 8,878,088 / 3,016,674 / 714 (+7,057 / +1,829, no new files). Startup and every
// view stay inside their caps. The total grows by exactly its measured delta, gzip rounded up to
// 256 bytes.
//
// Re-measured Dec 18 2026 22:05Z with `bun apps/desktop/scripts/client.ts` on main aa5a186a, after
// the app rail icon, Esc cancelling a capture and the App Library's Update all with its action
// row: 8,879,454 raw / 3,016,913 gzip / 714 files against the 8,878,166 / 3,016,960 / 714 cap
// (+1,288 raw, no new files), and an App Library route of 16,979 raw / 6,102 gzip against its
// 16,528 / 6,112 cap (+451 raw). Startup and every other view stay inside their caps. The total
// and App Library raw caps grow by exactly their measured deltas; both gzip caps already cover
// the build.
//
// Re-measured Dec 18 2026 22:55Z with `bun apps/desktop/scripts/client.ts` on main b5a7fe49 with
// and without the limit-reset settings (adea#403: "Continue when the limit resets" and the usage
// rows' Limit reached / No limits reported states): 8,879,536 raw / 3,016,994 gzip / 714 files
// (main alone already 82 raw / 34 gzip over the cap above, from the App Library tile changes),
// then 8,881,174 / 3,017,537 / 714 (+1,638 / +543, no new files). Startup and every view stay
// inside their caps. The total is set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 22:47Z in CI build job #19136303386 on chore/bump-adea-ui-0.181.14
// (@adea-ai/ui 0.181.14 adds ActionButton `loading` prop and icon-size spinner replacement):
// 8,881,361 raw / 3,017,368 gzip / 714 files against the 8,881,174 / 3,017,728 / 714 cap
// (+187 raw, gzip within cap, no new files). Startup and every view stay inside their caps.
//
// Re-measured Dec 18 2026 23:10Z with `bun apps/desktop/scripts/client.ts` on main 762bc5dd with
// and without the workflows pane's phase B (adea#400: skipped runs with their reason, a step's
// precheck, a schedule's late-run limit, restarted steps): 8,881,366 raw / 3,017,538 gzip / 714
// files, then 8,884,821 / 3,018,560 / 714 (+3,455 / +1,022, no new files). Startup and every view
// stay inside their caps. The total is set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 23:20Z with `bun apps/desktop/scripts/client.ts` on main 77dcab55 merged
// with the guest link follow-ups (#409 F4/F5: Settings › General › Guest links, its own lazy chunk,
// and the guest origin a create may name): 8,889,241 raw / 3,020,357 gzip / 715 files against
// main's 8,884,821 / 3,018,560 / 714 (+4,420 / +1,797, one new chunk). Startup and every view stay
// inside their caps. The total is set to the measured build, gzip rounded up to 256 bytes, and the
// file count grows by the one chunk.
//
// Re-measured Dec 19 2026 00:40Z with `bun apps/desktop/scripts/client.ts` on main a4320cd9 with
// and without other machines' usage limits (adea#403: the Usage limits pane's per-machine rows and
// the `peer.usage.limits` reader, in their own `machine-usage` / `peer-usage-limits` chunk):
// 8,884,821 raw / 3,018,332 gzip / 714 files, then 8,893,275 / 3,021,523 / 715 (+8,454 / +3,191,
// one new file). Startup and every view stay inside their caps. The total is set to the measured
// build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 18 2026 23:40Z with `bun apps/desktop/scripts/client.ts` on main 6297391f with
// and without the workflows budget display (adea#400: a budget-paused run, a schedule run refused
// for budget, and its toast text): main alone measures 8,897,695 raw / 3,023,381 gzip / 716 files,
// already over the cap above because the guest link and usage limits raises each measured a main
// without the other (+4,420 raw is the guest link chunk). With this change 8,898,158 / 3,023,533 /
// 716 (+463 / +152, no new files). Startup and every view stay inside their caps. The total is set
// to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main 91942618 with and
// without the Tasks sidebar (Threads renamed to Tasks; the task list, detail and steps, its task
// source, every lead job kept as a Task, task follow-ups, and dictation on the Tasks composers):
// 8,898,158 raw / 3,023,533 gzip / 716 files, then 8,936,349 / 3,034,517 / 719 (+38,191 /
// +10,984, three new chunks). The Dev terminal route grows by the shared workspace styles and the
// shared task modules (+262 raw / +263 gzip) and its cap follows. Startup and every other view stay inside their caps. The total is set
// to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main d4aa883e with and
// without the #409 sign-in fixes (the window's session refresh done by the shell, startup restores
// checked again while offline, and the desktop window asking again for its own relay approval):
// 8,935,742 raw / 3,034,725 gzip / 719 files, then 8,936,563 / 3,034,911 / 719 (+821 / +186, no
// new files). Startup and every view stay inside their caps. The total is set to the measured
// build, gzip rounded up to 256 bytes. 2026-12-19, on main e90a2217: a desktop window whose pinned
// session fell out of the keyring asks again for approval (machine-relay.ts), 8,936,563 to
// 8,936,637 raw (+74), gzip 3,034,965 inside its cap, no new files.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main 720d2a9f with and
// without adea#454 (the guest link list read again while a link is live, and an unprepared Octy
// turn naming what is missing): 8,936,637 raw / 3,034,965 gzip / 719 files, then 8,939,166 /
// 3,035,835 / 719 (+2,529 / +870, no new files). The Dev terminal route grows by the shared lead
// turn copy (+8 gzip) and its cap follows; startup and every other view stay inside their caps.
// The total is set to the measured build, gzip rounded up to 256 bytes.
//
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/automations-rename
// f67d151 with and without Agent view's Automations tab (adea#441: the panel and its model in their
// own lazy `agent-automations` chunk, the Threads header's tab strip, and the small module the shell
// names the shown agent with): without it 8,898,620 raw / 3,023,556 gzip / 716 files, with it
// 8,928,868 / 3,034,550 / 719 (+30,248 / +10,994, three new files: the lazy panel, the editor it
// shares with Settings split out of the Automations pane's chunk, and a visible-interval chunk).
// Startup grows by 871 raw / 437 gzip and every view stays inside its cap. The total is set to
// the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/agent-view-automations
// a1d2aff with and without Agent view's Results tab (adea#447: the shelf and its model in their own
// lazy `agent-results` chunk, the Results trigger in the Threads header, and its wiring): without
// it 8,928,868 raw / 3,034,550 gzip / 719 files, with it 8,947,563 / 3,041,561 / 722 (+18,695 /
// +7,011, three new files: the lazy shelf and two small icon chunks it shares with other views).
// Startup grows by 238 raw / 94 gzip and every view stays inside its cap. The total is set to the
// measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 for Export setup and Import setup (adea#443) on feat/automations-rename:
// the setup bundle contract and its review dialogs ride a lazy chunk the Agents roster opens, the
// roster gains its draft states. 8,922,827 raw / 3,032,336 gzip / 718 files (+24,207 / +8,585 / +2
// over 8,898,620 / 3,023,751 / 716). Startup and every view stay inside their caps. The total is set
// to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/automations-rename
// f67d1510 with and without each agent's Customize › Notifications (adea#439: four switches, quiet
// hours and their zone): the base 8,898,620 raw /
// 3,023,751 gzip / 716 files, with this change 8,905,781 / 3,025,892 / 717 (+7,161 / +2,141, one
// new file). Startup and every view stay inside their caps. The total is set to the measured build,
// gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on the Automations rename
// (8,898,620 raw / 3,023,751 gzip / 716 files) with an agent's Profile and Skills settings
// (adea#437: the Customize dialog's Profile and Skills sections and their preview, in the agent
// roster's lazy chunk): 8,911,545 / 3,027,038 / 716 (+12,925 / +3,287, no new files). Startup and
// every view stay inside their caps. The total is set to the measured build, gzip rounded up to
// 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/automations-rename
// f67d151 with Octy memory review (adea#440: the review list, provenance lines and Reset memory in
// the agent memory section, and the client's edit, review and reset routes): 8,904,346 raw /
// 3,025,003 gzip / 716 files against the #445 measure 8,898,620 / 3,023,751 (+5,726 / +1,252).
// Startup and every view stay inside their caps. The total is set to the measured build, gzip
// rounded up to 256 bytes.
//
// with Allow once, Always allow and the Rules section (adea#448): the approval card's rule and
// recommendation model moves into its own chunk, and the desktop standing-rules client wires the
// Rules section to the Pi host, so 8,910,038 raw / 3,027,449 gzip / 717 files (+11,418 / +3,698,
// one new file). Startup and every view stay inside their caps. The total is set to the measured
// build, gzip rounded up to 256 bytes.
//
// f67d151 with and without Pause background work (adea#442: the Background work card and its
// model in the Automations section, the admission check the Kanban runner makes before it claims
// a card queued for Octy, in a small `background-admission` chunk on the chat route): base alone
// 8,898,620 raw / 3,023,751 gzip / 716 files, with this change 8,908,727 / 3,027,081 / 717
// (+10,107 / +3,330, one new file; chat +1,217 raw, inside its cap). The total is set to the
// measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/pause-background-work
// bcb2d74 with and without the Octy brief and check-ins (adea#446: the brief and check-in cards
// in the chat transcript, the transcript filter for suggestions, and the proactive runner that
// posts them): base 8,908,727 raw / 3,027,081 gzip / 717 files, with this change 8,917,939 /
// 3,030,116 / 718 (+9,212 / +3,035, one new file). Chat 336,254 raw / 128,388 gzip (+~6 KB raw,
// over its cap, which moves to the measured route rounded up to 100 bytes); Dev terminal
// 1,133,615 raw (+85 over its cap through a shared chunk). The total is set to the measured
// build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging main e90a2217
// (Tasks sidebar, sign-in fixes) into Agent view's Automations tab, now a tab beside Tasks in the
// Tasks sidebar: 8,966,996 raw / 3,045,815 gzip / 722 files. The total and any cap the merge passed
// are set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging Agent view's
// Results tab with main e90a2217 and the Automations tab: Results is the third tab of the Tasks
// sidebar (Tasks, Automations, Results), and a result's task opens on the Tasks tab when the list
// has it. 8,985,727 raw / 3,052,747 gzip / 725 files. The total and any cap the merge passed are
// set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging the Background
// work hold (adea#442) with main e90a2217 and Agent view's Automations and Results tabs: the
// Background work card also heads the lead's Automations tab in the Tasks sidebar, loaded with that
// tab. 8,996,921 raw / 3,057,255 gzip / 728 files. The total and any cap the merge passed are set
// to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging Octy's morning
// brief, check-ins and suggested tasks (adea#446) with main e90a2217 and the earlier milestone 6
// work: Suggested now sits above the task groups of the Tasks sidebar. 9,011,359 raw / 3,062,136
// gzip / 730 files. The total and any cap the merge passed are set to the measured build, gzip
// rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging Allow once,
// Always allow and Rules for Octy (#448) with main e90a2217 and the earlier milestone 6 work:
// Always allow is offered on a lead's approval in a task's steps in the Tasks sidebar. 9,022,814
// raw / 3,065,727 gzip / 731 files. The total and any cap the merge passed are set to the measured
// build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging the review of
// Octy's proposed memory (#440) with main e90a2217 and the earlier milestone 6 work. 9,028,518 raw
// / 3,067,189 gzip / 731 files. The total and any cap the merge passed are set to the measured
// build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging per-agent profile
// settings and explicit skill activation (#437) with main e90a2217 and the earlier milestone 6
// work: the Customize dialog shows Profile and Skills, then Rules, then Memory. 9,041,438 raw /
// 3,070,427 gzip / 731 files. The total and any cap the merge passed are set to the measured build,
// gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging Octy's
// notifications (#439) with main e90a2217 and the earlier milestone 6 work: Notifications follows
// Memory in the Customize dialog. 9,048,636 raw / 3,072,671 gzip / 732 files. The total and any cap
// the merge passed are set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging agent setup
// export and import (#443) with main e90a2217 and the earlier milestone 6 work: Export setup
// follows the Customize dialog's sections, and a setup leaves out the host's built-in automations.
// 9,073,000 raw / 3,081,189 gzip / 734 files. The total and any cap the merge passed are set to the
// measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on feat/automations-rename
// f67d1510 with and without each agent's Customize › Channels and the shared Telegram, Slack and
// Discord pairing dialog (adea#436): the base 8,898,620 raw / 3,023,751 gzip / 716 files, with this
// change 8,906,918 / 3,026,883 / 717 (+8,298 / +3,132, one new file). Startup and every view stay
// inside their caps. The total is set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging the shared
// Telegram, Slack and Discord gateway (#436) with main e90a2217 and the earlier milestone 6 work:
// the Customize dialog's sections are Profile, Skills, Rules, Memory, Notifications and Channels,
// with Export setup in its footer. 9,081,553 raw / 3,084,682 gzip / 735 files. The total and any
// cap the merge passed are set to the measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` after merging main d8b8e0a8
// (the #409 relay approval fix and adea#454) into the milestone 6 stack: 9,084,156 raw / 3,085,560
// gzip / 735 files. The total and any cap the merge passed are set to the measured build, gzip
// rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main 4c2af61c with the
// milestone 6 Automations gaps closed (canvas ChM6Automations, ChM6AutomationsFull, ChM6Pause): the
// Background work card's inputs, Automations at full size, and an automation's model-free checks.
// 9,089,511 raw / 3,087,467 gzip / 737 files (+4,920 raw, two new files). The total is set to the
// measured build, gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main 1affa0c with the Start
// Pi host toast, the Tasks sidebar's shrinking tab strip, model names in the Customize Profile
// preview and the two-line Background work detail: 9,096,694 raw / 3,090,243 gzip / 738 files
// against the base's recorded 9,094,969 raw / 737 files (+1,725 raw; the shared model-name helper
// is one new chunk). Chat +101 raw (342,946) passes its raw cap, which moves to the measured
// build; startup and every other view stay inside theirs. The total is set to the measured build,
// gzip rounded up to 256 bytes.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` for locked review (adea#452):
// session access bound with host and mode, and the routing rule that withholds every writing tool
// from a locked session. Against main dc457f5 on the same machine (9,091,413 raw / 3,088,253 gzip
// / 737 files): 9,092,703 / 3,088,501 / 737 (+1,290 / +248, no new files). Dev View shell 515,520 /
// 189,564 (+1,109 / +391), Dev terminal 1,135,023 / 359,824 (+1,146 / +408), Dev editor 898,968 /
// 315,735 (+1,109 / +390); startup +79 / +47, inside its cap. Each cap it passed is set to the
// measured build; the total's gzip stays inside its rounded cap.
//
// Re-measured Dec 19 2026 with `bun apps/desktop/scripts/client.ts` on main 1affa0c with steering a
// running coding agent (adea#451): the Dev chat's Steer control reads what a steer would do, and the
// person's corrections are drawn with the host's state. 9,104,629 raw / 3,092,347 gzip / 737 files
// (+9,660 raw / +2,427 gzip on the previous cap, no new file). Dev terminal 1,134,080 / 359,430
// (+203 raw / +8 gzip). The total and the Dev terminal cap are set to the measured build, gzip
// rounded up to 256 bytes.
export const DESKTOP_CLIENT_BUNDLE_BUDGETS: ClientBundleBudgetSet = {
  // 2026-12-19 (adea#454): a sent Octy turn is prepared on the next settled read when its first
  // read failed. Measured on the same build of main: chat +215 raw / +53 gzip, total +435 raw.
  // 2026-12-19 (adea#454): every step of an Octy prepare has a deadline and a named failure, and
  // Review always answers. Measured on the same build of main: chat +533 raw / +235 gzip, total
  // +1,902 raw / +786 gzip.
  // 2026-12-19 (adea#450): Gemini CLI provider accounts; the client only learns one more harness
  // name. Measured on main dc457f5d: total 9,091,422 raw / 3,088,061 gzip / 737 files (+9 raw).
  // 2026-12-19 (adea#454): a prepare that does not run, or runs and leaves the turn unprepared,
  // names why on the console, in Review's toast and in a read-only diagnostics reader. Measured on
  // the same build of main: chat +1,525 raw / +523 gzip, total +3,547 raw / +1,221 gzip.
  // 2026-12-19 (adea#454): a relayed prepare checks the machine's answer on Adea's terms, and a
  // failed prepare or read carries its code. Measured on the same build of main: chat +821 raw /
  // +285 gzip, total +3,005 raw / +1,164 gzip; the shared lead-turn chunk moves devTerminal +7 gzip
  // (cap +256).
  // 2026-12-19: main 1f62d97d merged into the locked review (!1926), re-measured with
  // `bun apps/desktop/scripts/client.ts`: 9,092,712 raw / 3,088,533 gzip / 737 files.
  // 2026-12-19: main a33ae6be merged into the locked review (!1926), re-measured with
  // `bun apps/desktop/scripts/client.ts`: 9,097,984 raw / 3,090,571 gzip / 738 files.
  // 2026-12-19 (adea#451): steering a running coding agent, see above.
  // 2026-12-19: main a33ae6be and the locked review (!1926) merged into steering (!1932), re-measured
  // with `bun apps/desktop/scripts/client.ts` on the combined tree: 9,107,644 raw / 3,093,592 gzip /
  // 738 files. Dev View shell 515,550 raw, Dev terminal 1,135,226 / 359,829, Dev editor 898,998 raw;
  // those caps are set to the measured build.
  // 2026-12-19: main 576cf345 merged into steering (!1932, with the locked review), re-measured
  // with `bun apps/desktop/scripts/client.ts`: 9,110,649 raw / 3,094,551 gzip / 738 files; every
  // view stays inside its cap.
  // 2026-12-20: a desktop sign-in that did not finish says why in a toast and Settings › Account,
  // and a sign-in link opened again says it was already used. Re-measured with
  // `bun apps/desktop/scripts/client.ts` on main 34a29b35: 9,113,073 raw / 3,095,423 gzip / 738
  // files (+2,424 raw / +872 gzip on the previous total, no new files). Dev terminal 1,135,226 raw
  // (unchanged) / 359,844 gzip (+15) and Dev editor 898,998 raw (unchanged) / 315,736 gzip (+1): the
  // entry chunk's renamed import. The total and those two gzip caps are set to the measured build,
  // the total's gzip rounded up to 256 bytes.
  // 2026-12-20: the Add provider dialog's provider picker is a searchable Combobox. Re-measured
  // with `bun apps/desktop/scripts/client.ts` on main 62fca19b: 9,115,427 raw / 3,096,329 gzip /
  // 739 files against main's 9,113,073 / 3,095,273 / 738 (+2,354 raw / +1,056 gzip, +1 file: the
  // combobox chunk the settings pane now loads). Dev View shell, Dev terminal and Dev editor keep
  // their raw bytes; their gzip moves +28 / +29 / +28 from the renamed chunk hashes. The total and
  // those gzip caps are set to the measured build, the total's gzip rounded up to 256 bytes.
  // 2026-12-20: Settings › Providers says why model setup failed when the Pi host is down, and keeps
  // Set up models on a key's row after a reload. Re-measured with `bun apps/desktop/scripts/client.ts`
  // on the same machine: main b929d47 9,122,716 raw / 3,098,955 gzip / 739 files (already past the
  // previous total: the renderer first-reply timing it merged), this change 9,123,836 / 3,099,243 /
  // 739 (+1,120 raw / +288 gzip, no new files); every view stays inside its cap. The total is set to
  // the measured build, its gzip rounded up to 256 bytes.
  // 2026-12-20: the appearance stays System while Adea follows the Linux desktop's theme: a head
  // script (in the boot group) answers the colour-scheme query with the desktop's dark or light, and
  // following keeps the mode. Re-measured with `bun apps/desktop/scripts/client.ts` against main
  // 2691eb4c on the same machine (9,123,836 raw / 3,099,396 gzip / 739 files): 9,125,882 raw /
  // 3,100,073 gzip / 739 files (+2,046 raw / +677 gzip, the head script in startup). Every view stays
  // inside its cap. The total is set to the measured build, its gzip rounded up to 256 bytes.
  // 2026-12-20: @adea-ai/ui 0.182.0 (ui!589): NativeSelect and Select lists with more than 8 options
  // open with a search row. Re-measured with `bun apps/desktop/scripts/client.ts` on the same machine:
  // main 835a534e 9,127,531 raw / 3,100,550 gzip / 739 files, this change 9,132,557 / 3,102,460 / 739
  // (+5,026 raw / +1,910 gzip, no new files). Chat +53 raw / +21 gzip and startup +3,192 raw /
  // +1,329 gzip; startup and every other view stay inside their caps. The total and Chat's raw cap are
  // set to the measured build, the total's gzip rounded up to 256 bytes.
  // 2026-12-20: the notification stack moved above the task composer (!1966). Protected
  // qualification job 19154541652 measured 9,132,575 raw / 3,102,438 gzip / 739 files on
  // 154aa12f (+18 raw, no new files). The same client build on macOS produced 9,132,575 raw /
  // 3,102,897 gzip / 739 files. All startup and view budgets hold; round the higher measured
  // gzip total up to 256 bytes, as above, to cover both build hosts.
  // 2026-12-20: a request about this machine (Octy's access to it among them) opens its dialog
  // wherever the person is and a toast reopens it, and the machine pill says why no machine runs
  // Octy and offers "Use this computer". Re-measured with `bun apps/desktop/scripts/client.ts` on
  // the same machine: main e8f0073 9,132,223 raw / 3,102,453 gzip / 739 files (Chat 343,820 /
  // 130,815), this change 9,136,087 / 3,103,576 / 739 (+3,864 raw / +1,123 gzip, no new files;
  // Chat +2,460 raw / +817 gzip, startup +569 raw / +153 gzip inside its cap). The total and
  // Chat's caps are set to the measured build, the total's gzip rounded up to 256 bytes.
  // 2026-12-20: Settings › Machines lists one row per machine with its paths under it, a Forget
  // confirm dialog, and Who can control this computer grouped by machine. Re-measured with
  // `bun apps/desktop/scripts/client.ts` on main f026579 plus this change: 9,144,353 raw /
  // 3,105,964 gzip / 739 files, against main's 9,136,087 / 3,103,576 / 739 (+8,266 raw / +2,388
  // gzip, no new files). Every startup and view cap holds. The total is set to the measured build,
  // its gzip rounded up to 256 bytes.
  // 2026-12-20: the profile photo and username belong to the signed-in account (read from and
  // saved to it, forgotten on sign-out), with a one-time offer to move a photo this device kept.
  // Re-measured on Linux with `bun apps/desktop/scripts/client.ts` on main 6a1a542 plus this
  // change: 9,147,413 raw / 3,107,167 gzip / 740 files (+1 file: the account profile module),
  // chat 346,350 raw / 131,644 gzip. Not measured on macOS; the gzip cap adds the 459-byte macOS
  // gap measured above (3,107,626) and rounds up to 256 bytes. The total raw and Chat's caps are
  // set to the measured build; startup and every other view stay inside their caps.
  // 2026-12-20: local app state belongs to the signed-in account: the window deletes another
  // account's Dev layouts, drafts, recents and caches as one signs in, and its own on sign-out,
  // before any view reads them. The check runs before the first view, so it is in startup.
  // Re-measured on Linux with `bun apps/desktop/scripts/client.ts` on main 03994b5: main 9,147,413
  // raw / 3,107,167 gzip / 740 files (startup 1,419,379 / 505,513, Chat 346,350 / 131,644); this
  // change 9,151,211 / 3,108,669 / 740 (+3,798 raw / +1,502 gzip, no new files; startup +3,782 raw
  // / +1,370 gzip, Chat +5 gzip). Not measured on macOS; the total's gzip adds the 459-byte macOS
  // gap measured above and rounds up to 256 bytes. Startup raw is rounded up to 100 bytes; Chat's
  // gzip and the total raw are set to the measured build.
  // 2026-12-20: a machine refusal is the turn's first reason, with the spend cap as a toast that
  // opens Settings › Octy (!1980), and Settings › Octy › Who pays sets the workspace spend cap.
  // Re-measured on Linux with `bun apps/desktop/scripts/client.ts`: main b04e114 9,153,667 raw /
  // 3,109,215 gzip / 740 files (startup 1,423,161 / 506,866, Chat 347,814 / 132,019: !1980 is
  // already past Chat's raw cap); this change 9,154,800 / 3,109,794 / 740 (+1,133 raw / +579 gzip,
  // no new files; startup +93 raw, Chat +26 gzip). Not measured on macOS; the total's gzip adds the
  // 459-byte macOS gap measured above and rounds up to 256 bytes. Startup raw is rounded up to 100
  // bytes; Chat's caps and the total raw are set to the measured build.
  // 2026-12-20: a finished Octy turn's Child jobs block no longer reads as an error when its
  // machine stops answering child reads (a failed read of a running turn is a toast), and a
  // reply's `stats` value that only says "checking..." reads "Not checked". Re-measured on Linux
  // with `bun apps/desktop/scripts/client.ts`: main ab9bfd270 9,155,039 raw / 3,109,801 gzip / 740
  // files (startup 1,423,254 / 506,901, Chat 347,814 / 132,022; main is already 239 bytes past
  // the total raw cap); this change 9,157,662 / 3,110,838 / 740 (+2,623 raw / +1,037 gzip, no new
  // files; startup +3 gzip, Chat +1,635 raw / +695 gzip). Not measured on macOS; the total's gzip
  // adds the 459-byte macOS gap measured above and rounds up to 256 bytes. Chat's caps and the
  // total raw are set to the measured build.
  // Tasks walk fixes (adea#444): the payer gate a task run passes before Octy starts it (one lazy
  // dialog chunk), the runner's cache settle, and Reopen on resolved tasks. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts`: main b0427b2 9,157,662 / 3,110,838 / 740 (startup
  // 1,423,254 / 506,904, Chat 349,449 / 132,717); this change 9,163,604 / 3,112,963 / 741 (+5,942
  // raw / +2,125 gzip / +1 file; startup +462 raw / +155 gzip; Chat +1,286 raw / +450 gzip). The
  // total's gzip adds the 459-byte macOS gap and rounds up to 256 bytes; the rest are set to the
  // measured build.
  // Messaging copy for signed-in desktops (adea#436): +115 raw on the total. Chat's raw is unchanged,
  // but its gzip moved by up to 13 bytes between builds of the same source (the chunk hashes its
  // imports name), so Chat's gzip cap takes 256 bytes over the measured 133,167.
  // Octy turn start and payer walk fixes (Dec 21): "Default" asks for the workspace's lead model,
  // the task runner sends it with the payer, the payer window counts to the turn's own deadline,
  // quiet single read failures, and Run now's payer gate and follow for automations. Measured on
  // Linux with `bun apps/desktop/scripts/client.ts`, together with the Tasks reload fix (data's
  // route watch) so that lands without moving the caps: main cbd17ac 9,163,699 / 3,112,924 / 741
  // (startup 1,423,696 / 507,020, Chat 350,735 / 133,166); this change 9,171,979 / 3,115,652 / 741
  // (+8,280 raw / +2,728 gzip / +0 files; startup +177 raw / +82 gzip; Chat +3,320 raw / +1,007
  // gzip). The total's gzip adds the 459-byte macOS gap and rounds up to 256 bytes; Chat's gzip
  // keeps its 256 bytes over the measured build; the rest are set to the measured build.
  // Results from Octy (adea#447): the shelf reads the conversation's reference to show what Octy
  // published there. Measured on Linux with `bun apps/desktop/scripts/client.ts` over main 6064a80:
  // 9,172,725 / 3,116,000 / 741 (+746 raw / +348 gzip / +0 files on the caps above; startup and
  // Chat within theirs). The total's raw is set to the measured build; its gzip cap still holds.
  // Signed-in Agent memory and model profiles (adea#440, adea#437): the api-client's sealed memory
  // and profile calls and Home's "Memory to review" items ride startup; the review card, the profile
  // dialog, the memory relay and the profile choice are lazy chunks. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts` on main 566f9e8: 9,196,200 / 3,125,757 / 748 (+23,475 raw /
  // +7 files over the caps above; startup 1,427,886 / 508,145, +4,013 raw; Chat 356,159 / 134,779,
  // +2,104 raw). The total's gzip adds the 459-byte macOS gap and rounds up to 256 bytes; Chat's
  // gzip keeps its 256 bytes over the measured build; the rest are set to the measured build.
  // Unattended sign-out fix (Dec 21): the desktop restore keeps the session through any failure but
  // ADEA's own refusal, and names why it signed out in a toast. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts` over main 85b694a: 9,197,542 / 3,126,254 / 748 (+1,342 raw
  // / +497 gzip / +0 files; startup +0 raw / +6 gzip; Chat within its caps). The total's raw is set
  // to the measured build; its gzip adds the 459-byte macOS gap and rounds up to 256 bytes.
  // Presence cadence for unattended windows (Dec 21, octy-web CPU): a window shown without focus
  // reads its machines every 5 minutes instead of every 30 seconds, and reads at once on focus.
  // Measured on Linux with `bun apps/desktop/scripts/client.ts` over main de346b2: 9,197,550 /
  // 3,126,242 / 748 (main is 8 raw bytes over the cap above; Chat 356,159 / 134,777); this change
  // 9,198,014 / 3,126,385 / 748 (+464 raw / +143 gzip / +0 files; startup unchanged; Chat +464 raw /
  // +210 gzip). The total's raw and Chat's raw are set to the measured build; both gzip caps hold.
  // Batched machine reads (Dec 21, octy-web CPU): the machine picker reads the keyring, runtime
  // nodes, presence and Octy host in one request, and the api-client's batched read rides startup.
  // Measured on Linux with `bun apps/desktop/scripts/client.ts` over main dcfc7d4: 9,198,014 /
  // 3,126,385 / 748 (startup 1,427,886 / 508,136, Chat 356,623 / 134,987); this change 9,199,321 /
  // 3,126,835 / 748 (+1,307 raw / +450 gzip / +0 files; startup +612 raw / +162 gzip; Chat +0 raw /
  // +7 gzip). The total's raw and the startup raw are set to the measured build; the total's gzip
  // adds the 459-byte macOS gap and rounds up to 256 bytes; Chat's caps hold.
  // Machine names in approvals (adea#448): Home, the Tasks sidebar and the conversation read the
  // workspace's machines when a machine change waits, and name its machine. Home loads that code only
  // then. Measured on Linux with `bun apps/desktop/scripts/client.ts` over main 3344158: 9,199,310 /
  // 3,127,001 / 748 (startup 1,428,498 / 508,317, Chat 356,606 / 134,987); this change 9,202,447 /
  // 3,128,695 / 750 (+3,137 raw / +1,694 gzip / +2 files; startup +584 raw / +229 gzip; Chat +175
  // raw / +78 gzip). The total's gzip adds the 459-byte macOS gap and rounds up to 256 bytes; Chat's
  // gzip keeps 256 bytes over the measured build; the rest are set to the measured build.
  // Phone page feedback below the header row (Dec 22, !2044): the remote shell's toasts start under
  // the way back. Measured on Linux with `bun apps/desktop/scripts/client.ts` over main 8798abe:
  // 9,202,462 / 3,128,507 / 750 (+15 raw; startup and Chat unchanged). The total's raw is set to the
  // measured build; its gzip cap holds.
  // Antigravity resume (Dec 22, adea#450): why a run cannot be resumed and the controls a harness
  // lacks, in the harness list and session history. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts` over main 5fcfd9d: 9,203,208 / 3,128,881 / 750 (+746 raw /
  // +374 gzip / +0 files; startup and Chat within their caps). The total's raw is set to the measured
  // build; its gzip cap already holds the 459-byte macOS gap.
  // Fewer requests while a turn runs (Dec 22, adea#292): sealed calls reuse the keyring, a live
  // turn's machine reads share its record, and reads back off from an overloaded server. Measured on
  // Linux with `bun apps/desktop/scripts/client.ts` over main 067bd67: 9,205,251 / 3,129,853 / 750
  // (+2,043 raw / +972 gzip / +0 files; startup +1,195 raw / +578 gzip; Chat within its caps). The
  // total's raw and the startup raw are set to the measured build; the total's gzip adds the 459-byte
  // macOS gap and rounds up to 256 bytes.
  // Contained built-in automations (Dec 22, adea#446): Cancel run and plain failure reasons in the
  // Automations tab, and Run now's no-source message. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts` over main 067bd67: 9,203,208 / 3,128,881 / 750; this change
  // 9,204,148 / 3,129,192 / 750 (+940 raw / +311 gzip / +0 files; startup unchanged). The total's raw
  // is set to the measured build; its gzip adds the 459-byte macOS gap and rounds up to 256 bytes.
  // Both together over main 201f95f: 9,206,161 / 3,129,869 / 750. The total's raw is set to it.
  // Device-walk fixes (Dec 22, adea#437, adea#450): an ended run reopens from the Agents panel and
  // the terminal menu, menu launches are recorded runs, and a profile list that cannot load says so.
  // Measured on Linux with `bun apps/desktop/scripts/client.ts` over main 067bd67: 9,210,990 /
  // 3,131,494 / 752 (+7,782 raw / +2,613 gzip / +2 files, the shared reopen flow). Startup takes +25
  // raw, the agent flag of an open request; the Dev shell, terminal and editor carry the menu. Raw
  // caps are the measured build; gzip caps add the 459-byte macOS gap on the total.
  // All three together over main 201f95f: 9,213,943 / 3,132,678 / 752; startup 1,430,302 raw. Raw
  // caps are set to it; the total's gzip adds the 459-byte macOS gap and rounds up to 256 bytes.
  // Octy's approval cards in chat and Home, and Resume from the run lists (Dec 22, adea#448,
  // adea#450): the chat now draws the card the task page had, in chunks both share. Measured on Linux
  // with `bun apps/desktop/scripts/client.ts` over main bf0216b: 9,219,122 / 3,135,355 / 756 (+5,179
  // raw / +2,677 gzip / +4 files; startup +20 raw). Raw caps are the measured build; the total's gzip
  // adds the 459-byte macOS gap and rounds up to 256 bytes. A failed answer that comes back in Home
  // and Notifications, and the Runs list's reason for no Resume, add 891 raw / 307 gzip (startup +216).
  // Why an explicit lead turn start ended (Dec 25, adea#454): a bounded record of the step and code,
  // in the chat's diagnostics. Measured on Linux with `bun apps/desktop/scripts/client.ts` over main
  // 3271605: Chat 357,483 raw (+425 over its cap); total, startup and Chat gzip stay within theirs.
  // Chat's raw is set to the measured build.
  // Slack and Discord bot setup (Dec 25, adea#436): the pre-filled Slack app link, New code and the
  // no-model status. Total 3,136,286 gzip on Linux (30 over its cap): the measured build, plus the
  // 459-byte macOS gap, rounded up to 256 bytes.
  // The New session menu's locked review and its lock mark (Dec 25, adea#452), measured on Linux
  // over main 77aa897b: 9,220,219 / 3,137,774 / 757. The total gzip adds the macOS gap; the view
  // gzip caps leave a little room for it.
  // The Dec 25 review sets: Home, Tasks, Dev View, Settings and Machines, accessibility, first run
  // and saved drafts, on top of what main had grown before them. Measured on Linux with
  // `bun apps/desktop/scripts/client.ts`: 9,849,463 / 3,391,427 / 870; startup 1,413,814 / 513,404;
  // Virtual 151,965 / 59,855; Chat 410,335 / 157,063; App Library 17,600 / 6,367; Dev shell 539,290
  // / 199,639; utility panes 619,423 / 223,237; terminal 1,173,484 / 375,790; editor 930,466 /
  // 329,625; location pane 18,856 / 7,973. Each cap is about 1% over its measurement; startup gzip
  // takes 0.5% and the shared utility host keeps its cap.
  // The code that takes queued tasks, posts Octy's brief and carries linked agents' messages loads
  // after Chat's first paint. Measured on Linux with `bun apps/desktop/scripts/client.ts` over main
  // 0804eca1: Chat 340,796 / 131,801, total 9,869,366 / 3,401,463 / 879. Chat's caps are about 1%
  // over it.
  // The second Dec 25 set of Home and notification fixes, on batch twenty-two: 885 files; Virtual
  // 154,386 raw, for the questions a turn asks. Only the file count and Virtual grow.
  // The last Dec 25 sets together: accessibility, Dev View, first run, Settings, App Library, data
  // safety and sandboxes. Measured on Linux with `bun apps/desktop/scripts/client.ts`: 9,971,772 /
  // 3,442,286 / 898; startup 518,622 gzip; Chat 347,640 / 134,200; editor 950,644 / 337,606. The
  // caps that grow leave under 1% of room.
  // The Agent View and folder sync fixes on top: startup 1,432,321 / 521,228; Virtual 155,025 /
  // 61,353; Chat 352,672 / 135,739.
  // The words and the check that say which spend caps stand in: total 9,992,165 / 3,450,425 / 901.
  // @adea-ai/ui 0.183.8 (keyboard, focus, names and contrast to WCAG 2.1 AA): its shared controls
  // ride startup. Measured in CI: total 10,016,918 / 3,460,026 / 903; startup 1,441,113 / 524,510;
  // App Library 17,720 / 6,461; Dev shell 543,091 / 201,767. The caps that grow leave under 0.5%.
  // The kept create keys, its own small chunk: total 10,019,614 / 3,461,464 / 906. Only the file
  // count grows.
  // The last fixes of the Dev View ticket (#512): unsaved text kept past a reload, the browser
  // pane's sign-in, suggestions and composed text, and older pull requests. Measured on Linux:
  // total 10,037,422 / 3,467,571 / 906; Dev shell 549,392 / 204,098; utility panes 632,824 /
  // 227,859; terminal 1,185,318 / 380,852; editor 958,494 / 340,734. The caps that grow leave
  // under 0.5%. With the last Settings fixes Chat measures 355,039 raw.
  // The last fixes of the Agent View and App Library tickets (#522) and @adea-ai/ui 0.183.12
  // (nested lists, code in lists and bare addresses in replies): startup 1,445,915 / 526,722;
  // Chat 359,773 / 138,416. The caps that grow leave under 0.5%.
  // @adea-ai/ui 0.183.14: search in the workspace switcher and theme menus, which the first screen
  // draws. Measured on Linux: startup 1,451,561 / 529,302. The startup caps leave under 0.5%.
  // Sealed names: the client that opens and seals them rides startup. Measured on Linux: total
  // 10,073,941 / 3,481,554 / 909; startup 1,457,329 / 531,461. The caps that grow leave under 0.5%.
  // The keyring words are one small chunk that the Agent and Dev views share: 911 files.
  // Text typed for a new session follows its agent into the terminal (#528): Dev view loads the
  // terminal conversation on demand, which the utility panes measure. On Linux: 640,820 / 231,370
  // (+4,333 / +2,089 on main 99ee0324); total 9,964,683 / 3,449,635 / 902. The cap leaves under 0.5%.
  // Combined Dev-view and workspace-ui caching wave (7b4b416fb, 3582881ab, b6b148e8e, f2b8ff909,
  // ffc8c5e73, 800c27e6c, ba843535b): each passed within headroom alone and combined on main
  // dd00e71e8 to total 10,007,253 / 3,473,186 / 904, Virtual 160,847 / 63,292, Chat 360,600 /
  // 139,423, and Dev utility panes 645,114 / 232,828 on Linux. Only those three caps grow (~1%).
  // Everything merged since dd00e71e8, measured on Linux over main 2c3110bf9: total 10,075,525 /
  // 3,498,497 / 903; startup 1,428,201 / 526,106. Only the total gzip cap grows, under 0.5% over it.
  // Agent view setup (2fea1e7bc) adds the setup state, model and host status chunks to Chat. Measured
  // on Linux over main 28b2e7f19: Chat 371,027 / 143,918 and total 10,080,840 / 3,501,568 / 911.
  // The two Chat caps grow to about 1% over it, and the file count gets seven spare files.
  total: { rawBytes: 10_110_000, gzipBytes: 3_510_000, fileCount: 918 },
  startup: { rawBytes: 1_463_000, gzipBytes: 533_800 },
  views: {
    // Octy says why a turn failed and prepares a late start again (Pi host 10.27.1): Virtual loads
    // the lead turn modules, and measures 158,653 raw / 62,841 gzip.
    virtual: { rawBytes: 162_500, gzipBytes: 64_000 },
    chat: { rawBytes: 374_700, gzipBytes: 145_300 },
    appLibrary: { rawBytes: 17_800, gzipBytes: 6_490 },
    devShell: { rawBytes: 551_800, gzipBytes: 205_000 },
    devUtilityPanes: { rawBytes: 651_600, gzipBytes: 235_200 },
    sharedUtilityOpen: { rawBytes: 855_400, gzipBytes: 252_800 },
    devTerminal: { rawBytes: 1_190_500, gzipBytes: 382_500 },
    devEditor: { rawBytes: 962_500, gzipBytes: 342_200 },
    devLocationPane: { rawBytes: 19_100, gzipBytes: 8_100 },
  },
}

// The entry's pane landmark (aria-label in dev-workspace-entry.tsx). The empty
// state copy lives in DevEmptyView, so it is not a marker for the entry itself.
const DEV_ENTRY_MARKERS = ['Developer workspace panes']
const DEV_LAYOUT_MARKER = 'Developer center panes'
const SHARED_UTILITY_HOST_MARKER = 'Shared developer utilities'

/** One emitted client chunk: its name, its text, and both of its measured sizes. */
export interface ClientChunk {
  file: string
  source: string
  bytes: number
  gzipBytes: number
  renderedModules?: readonly string[]
}

// Shared chunks appear in many route closures. Resolve their static imports once per inspection.
interface GraphChunk extends ClientChunk {
  staticTargets: readonly (string | undefined)[] | undefined
}

/** A chunk the graph is entered from. */
interface ChunkRoot {
  file: string
}

/** What one set of chunks measured. `files` is sorted, and `fileCount` is its length. */
export interface BundleMeasurement {
  rawBytes: number
  gzipBytes: number
  fileCount: number
  files: string[]
}

/** Every measured route, plus the aggregate. */
export interface ClientBundleReport {
  startup: BundleMeasurement
  views: {
    virtual: BundleMeasurement
    chat: BundleMeasurement
    appLibrary: BundleMeasurement
    devShell: BundleMeasurement
    devUtilityPanes: BundleMeasurement
    sharedUtilityOpen: BundleMeasurement
    devTerminal: BundleMeasurement
    devEditor: BundleMeasurement
    devLocationPane?: BundleMeasurement
  }
  total: { rawBytes: number; gzipBytes: number; fileCount: number }
}

/**
 * A sorted copy of `values`.
 *
 * `toSorted` says this directly, and the ES2022 library target has none, so the copy is
 * sorted in place.
 */
function sorted(values: Iterable<string>): string[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  return [...values].sort()
}

function chunkName(file: string): string {
  return path.posix.basename(file)
}

function uniqueChunk(
  chunks: readonly ClientChunk[],
  predicate: (chunk: ClientChunk) => boolean,
  label: string
): ClientChunk {
  const matches = chunks.filter(predicate)
  if (matches.length !== 1) throw new Error(`Expected one ${label} chunk, found ${matches.length}`)
  return matches[0]
}

function chunkByPrefix(chunks: readonly ClientChunk[], prefix: string, label: string): ClientChunk {
  return uniqueChunk(chunks, ({ file }) => chunkName(file).startsWith(prefix), label)
}

function staticImports(source: string): string[] {
  const imports = new Set<string>()
  for (const match of source.matchAll(/\bfrom\s*["']([^"']+)["']/g)) imports.add(match[1])
  for (const match of source.matchAll(/\bimport\s*["']([^"']+)["']/g)) imports.add(match[1])
  return [...imports]
}

function dynamicImports(source: string): string[] {
  const imports = new Set<string>()
  const pattern = /\bimport\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)/g
  for (const match of source.matchAll(pattern)) imports.add(match[1] ?? match[2] ?? match[3])
  return [...imports]
}

function resolveRelativeChunk(importer: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier))
  return resolved === '..' || resolved.startsWith('../') ? undefined : resolved
}

function dynamicChunkTargets(
  importers: Iterable<string>,
  chunksByFile: ReadonlyMap<string, ClientChunk>
): ClientChunk[] {
  const targets = new Set<string>()
  for (const importer of importers) {
    const chunk = chunksByFile.get(importer)
    if (!chunk) throw new Error(`Missing JavaScript chunk ${importer}`)
    for (const specifier of dynamicImports(chunk.source)) {
      const target = resolveRelativeChunk(importer, specifier)
      if (!target) continue
      if (!chunksByFile.has(target)) continue
      targets.add(target)
    }
  }
  return [...targets].map((file) => chunksByFile.get(file)!)
}

function staticClosure(
  roots: readonly ChunkRoot[],
  chunksByFile: ReadonlyMap<string, GraphChunk>
): Set<string> {
  const pending = roots.map(({ file }) => file)
  const visited = new Set<string>()

  while (pending.length > 0) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    const chunk = chunksByFile.get(file)
    if (!chunk) throw new Error(`Missing JavaScript chunk ${file}`)
    visited.add(file)

    chunk.staticTargets ??= staticImports(chunk.source).map((specifier) =>
      resolveRelativeChunk(file, specifier)
    )
    for (const resolved of chunk.staticTargets) {
      if (!resolved) continue
      if (chunksByFile.has(resolved)) {
        pending.push(resolved)
      } else if (resolved.endsWith('.js')) {
        throw new Error(`${file} statically imports missing JavaScript chunk ${resolved}`)
      }
    }
  }

  return visited
}

/** Follow a requested route and all of its nested lazy imports exactly once. */
function asyncClosure(
  roots: readonly ChunkRoot[],
  chunksByFile: ReadonlyMap<string, GraphChunk>,
  preloadedFiles: ReadonlySet<string> = new Set()
): Set<string> {
  const pending = roots.map(({ file }) => file)
  const visited = new Set<string>()
  const expanded = new Set<string>()

  while (pending.length > 0) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    const staticFiles = staticClosure([{ file }], chunksByFile)
    for (const staticFile of staticFiles) visited.add(staticFile)
    for (const staticFile of staticFiles) {
      if (preloadedFiles.has(staticFile) || expanded.has(staticFile)) continue
      expanded.add(staticFile)
      for (const target of dynamicChunkTargets([staticFile], chunksByFile)) {
        if (!visited.has(target.file)) pending.push(target.file)
      }
    }
  }

  return visited
}

/**
 * The shared file icon (editor deck, terminal route) loads its SVG renderer only when a file icon
 * is visible. Wherever a route's static closure renders the icon, that one package edge is expected.
 */
function expectFileIconRenderer(
  staticFiles: ReadonlySet<string>,
  expected: Map<string, string[]>,
  chunksByFile: ReadonlyMap<string, ClientChunk>
): void {
  for (const file of staticFiles) {
    const source = chunksByFile.get(file)
    if (!source?.renderedModules?.some((id) => id.endsWith('/file-icons/file-icon.tsx'))) continue
    const iconEngine = dynamicChunkTargets([file], chunksByFile).filter(({ renderedModules }) =>
      renderedModules?.some((id) => id.endsWith('/file-icons/engine.ts'))
    )
    if (iconEngine.length !== 1) throw new Error('Expected one on-demand file icon renderer')
    expected.set(file, [...(expected.get(file) ?? []), iconEngine[0]!.file])
  }
}

function assertDynamicRouteClosure(
  roots: readonly ChunkRoot[],
  expectedTargetsByFile: ReadonlyMap<string, readonly string[]>,
  ignoredFiles: ReadonlySet<string>,
  chunksByFile: ReadonlyMap<string, GraphChunk>,
  label: string
): void {
  for (const file of staticClosure(roots, chunksByFile)) {
    if (ignoredFiles.has(file)) continue
    const chunk = chunksByFile.get(file)!
    const actualTargets = new Set<string>(
      dynamicImports(chunk.source)
        .map((specifier) => resolveRelativeChunk(chunk.file, specifier))
        .filter(
          (target): target is string =>
            target !== undefined && target !== '' && chunksByFile.has(target)
        )
    )
    const expectedTargets = new Set(expectedTargetsByFile.get(file) ?? [])
    if (
      actualTargets.size !== expectedTargets.size ||
      [...actualTargets].some((target) => !expectedTargets.has(target))
    ) {
      throw new Error(
        `${label} dynamic chunk attribution changed in ${file}: expected ${sorted(expectedTargets).join(', ')}, found ${sorted(actualTargets).join(', ')}`
      )
    }
  }
}

function measure(
  files: ReadonlySet<string>,
  chunksByFile: ReadonlyMap<string, ClientChunk>
): BundleMeasurement {
  let rawBytes = 0
  let gzipBytes = 0
  for (const file of files) {
    const chunk = chunksByFile.get(file)!
    rawBytes += chunk.bytes
    gzipBytes += chunk.gzipBytes
  }
  return {
    rawBytes,
    gzipBytes,
    fileCount: files.size,
    files: sorted(files),
  }
}

function routeDelta(
  label: string,
  roots: readonly ChunkRoot[],
  startupFiles: ReadonlySet<string>,
  chunksByFile: ReadonlyMap<string, GraphChunk>,
  additionallyExcluded: ReadonlySet<string> = new Set()
): BundleMeasurement {
  for (const root of roots) {
    if (startupFiles.has(root.file)) {
      throw new Error(`${root.file} statically loads the ${label} entry`)
    }
  }
  const routeFiles = staticClosure(roots, chunksByFile)
  return measure(
    new Set(
      [...routeFiles].filter((file) => !startupFiles.has(file) && !additionallyExcluded.has(file))
    ),
    chunksByFile
  )
}

function asyncRouteDelta(
  label: string,
  roots: readonly ChunkRoot[],
  startupFiles: ReadonlySet<string>,
  chunksByFile: ReadonlyMap<string, GraphChunk>,
  additionallyExcluded: ReadonlySet<string> = new Set()
): BundleMeasurement {
  for (const root of roots) {
    if (startupFiles.has(root.file)) {
      throw new Error(`${root.file} statically loads the ${label} entry`)
    }
  }
  const preloadedFiles = new Set([...startupFiles, ...additionallyExcluded])
  const routeFiles = asyncClosure(roots, chunksByFile, preloadedFiles)
  return measure(new Set([...routeFiles].filter((file) => !preloadedFiles.has(file))), chunksByFile)
}

/**
 * Measure startup plus incremental view and pane graphs. Dynamic imports
 * remain lazy and count only when their route or pane opens; shared startup
 * chunks are charged once to startup.
 */
export function inspectClientBundle(input: unknown): ClientBundleReport {
  if (!Array.isArray(input) || input.length === 0)
    throw new Error('Missing built client JavaScript chunks')

  const chunks: GraphChunk[] = input.map((chunk) => {
    if (
      !chunk ||
      typeof chunk.file !== 'string' ||
      typeof chunk.source !== 'string' ||
      !Number.isSafeInteger(chunk.bytes) ||
      chunk.bytes < 0
    ) {
      throw new Error('Invalid client JavaScript chunk metadata')
    }
    const gzipBytes = chunk.gzipBytes ?? gzipSync(chunk.source).byteLength
    if (!Number.isSafeInteger(gzipBytes) || gzipBytes < 0)
      throw new Error(`Invalid gzip size for client chunk ${chunk.file}`)
    return { ...chunk, gzipBytes, staticTargets: undefined }
  })
  const chunksByFile = new Map(chunks.map((chunk) => [chunk.file, chunk]))
  if (chunksByFile.size !== chunks.length) throw new Error('Duplicate client JavaScript chunk path')

  // The bootstrap is the entry chunk, `index-<8-character hash>.js` (CLIENT_ASSET_CHUNK_PATTERN).
  // Other `client-*` chunks are ordinary modules named client, so a prefix match finds several.
  const startupRoots = [
    uniqueChunk(chunks, ({ file }) => ENTRY_CHUNK_NAME.test(chunkName(file)), 'client bootstrap'),
    chunkByPrefix(chunks, 'workspace-mount-', 'workspace mount'),
    chunkByPrefix(chunks, 'workspace-navigation-entry-', 'workspace navigation entry'),
  ]
  const startupFiles = staticClosure(startupRoots, chunksByFile)
  // The published provider's lazy entry keeps the 34-theme catalogue out of this graph
  // (ADR 0014). Display names exist only in the catalogue's data, so one in a startup
  // chunk means a static import reached @adea-ai/themes' data or lib/themes.
  for (const file of startupFiles) {
    const marker = THEME_CATALOGUE_MARKERS.find((name) =>
      chunksByFile.get(file)!.source.includes(name)
    )
    if (marker)
      throw new Error(
        `Workspace startup statically loads the themes catalogue (${marker} in ${file})`
      )
  }

  const virtualRoot = chunkByPrefix(chunks, 'workspace-shell-', 'Virtual view')
  const chatRoot = chunkByPrefix(chunks, 'conventional-workspace-entry-', 'Agent view')
  const libraryRoot = chunkByPrefix(chunks, 'app-library-view-', 'App Library route')
  const devEntry = uniqueChunk(
    chunks,
    ({ source }) => DEV_ENTRY_MARKERS.every((marker) => source.includes(marker)),
    'Dev View entry'
  )
  if (startupFiles.has(devEntry.file)) {
    throw new Error('Workspace startup statically loads the Dev View entry')
  }
  const devLayout = uniqueChunk(
    chunks,
    ({ source }) => source.includes(DEV_LAYOUT_MARKER),
    'Dev View layout renderer'
  )
  const terminalPane = chunkByPrefix(chunks, 'terminal-pane-', 'Dev terminal pane')
  const runtimeTerminalPane = chunkByPrefix(
    chunks,
    'runtime-terminal-pane-',
    'runtime terminal pane'
  )
  const runtimeDecoderContract = chunkByPrefix(
    chunks,
    'dev-runtime-contract-',
    'runtime decoder contract'
  )
  const runtimeTerminalStatic = staticClosure([runtimeTerminalPane], chunksByFile)
  if (!runtimeTerminalStatic.has(runtimeDecoderContract.file)) {
    throw new Error('runtime terminal pane must statically include its reply decoder contract')
  }
  if (
    startupFiles.has(runtimeTerminalPane.file) ||
    staticClosure([devEntry, devLayout], chunksByFile).has(runtimeTerminalPane.file)
  ) {
    throw new Error('Workspace startup and Dev View shell must keep the runtime terminal pane lazy')
  }
  if (
    startupFiles.has(runtimeDecoderContract.file) ||
    staticClosure([devEntry, devLayout], chunksByFile).has(runtimeDecoderContract.file)
  ) {
    throw new Error(
      'Workspace startup and Dev View shell must keep the runtime decoder contract lazy'
    )
  }
  const placementDialog = chunks.find(({ file }) => chunkName(file).startsWith('placement-dialog-'))
  if (
    placementDialog &&
    (startupFiles.has(placementDialog.file) ||
      staticClosure([devEntry, devLayout], chunksByFile).has(placementDialog.file))
  ) {
    throw new Error('Workspace startup and Dev View shell must keep machine placement lazy')
  }
  // The desktop bundler places CodeEditor inside the same lazy deck as its tabs.
  // Accept precisely one entry for the same route, not two independently charged copies.
  const codeEditor = uniqueChunk(
    chunks,
    ({ file }) => /^(?:code-editor|editor-deck)-/.test(chunkName(file)),
    'Dev code editor'
  )
  const editorMirror = chunkByPrefix(chunks, 'editor-mirror-', 'Dev editor renderer')
  const fileStream = chunkByPrefix(chunks, 'file-stream-', 'Dev editor file stream')
  const repoRegistryPanel = chunkByPrefix(
    chunks,
    'repo-registry-panel-',
    'Dev repository registry panel'
  )
  // The approved-folder location pane is a terminal route of its own: the runtime terminal pane
  // is its center and its Files and Source Control view is nested inside it. It is measured as
  // that route, like the runtime terminal pane and the code editor, not charged to the utility
  // panes. Absent only in fixtures; a real build always has it.
  const locationPane = chunks.find(({ file }) =>
    chunkName(file).startsWith('location-terminal-pane-')
  )
  // The folder's read-only Files and Source Control view loads from those panes when a location
  // is the selected one, so it belongs to this route and not to the panes' own weight.
  const locationFolderPanel = chunks.find(({ file }) => chunkName(file).startsWith('folder-panel-'))
  // The Dev sidebar's on-demand dialogs and mutations (ADR 0011) load from
  // the Dev entry like the repository registry panel they open: sidebar
  // actions, not utility panes. Matched by name; a build may inline either.
  const devSidebarOnDemand = chunks.filter(({ file }) =>
    ['dev-nav-dialogs-', 'dev-nav-actions-'].some((prefix) => chunkName(file).startsWith(prefix))
  )
  const sharedUtilityHost = uniqueChunk(
    chunks,
    ({ source }) => source.includes(SHARED_UTILITY_HOST_MARKER),
    'shared utility host'
  )
  if (startupFiles.has(sharedUtilityHost.file)) {
    throw new Error('Shared utility host is statically loaded by workspace startup')
  }
  const startupDynamicTargets = dynamicChunkTargets(startupFiles, chunksByFile)
  const sharedUtilityOpenRoots = startupDynamicTargets.filter((root) => {
    const closure = staticClosure([root], chunksByFile)
    // Dev imports the same host for its standalone fallback. Opening a
    // contextual utility must not charge the separate Dev route or its panes.
    // Design also borrows the host, but is a separate product route (packages/apps names its
    // view module design-app-view to match); its chunks remain counted in the aggregate
    // instead of this interaction.
    return (
      closure.has(sharedUtilityHost.file) &&
      !closure.has(devEntry.file) &&
      !chunkName(root.file).startsWith('design-app-')
    )
  })
  if (sharedUtilityOpenRoots.length !== 1) {
    throw new Error(
      `Expected one on-demand shared utility host route, found ${sharedUtilityOpenRoots.map(({ file }) => file).join(', ')}`
    )
  }
  // Dev's own lazy panes are direct Dev-entry imports. The shared host's lazy
  // pane roots are discovered only through its static module closure; scanning
  // every Dev descendant would misattribute dialogs such as project import.
  const devUtilityPaneRoots = [
    ...dynamicChunkTargets([devEntry.file], chunksByFile).filter(
      ({ file }) =>
        ![
          devLayout.file,
          runtimeTerminalPane.file,
          codeEditor.file,
          repoRegistryPanel.file,
          ...(locationPane ? [locationPane.file] : []),
          ...devSidebarOnDemand.map((chunk) => chunk.file),
        ].includes(file)
    ),
    ...dynamicChunkTargets(
      [...staticClosure([sharedUtilityHost], chunksByFile)].filter(
        (file) => !startupFiles.has(file)
      ),
      chunksByFile
    ),
  ]
  const uniqueDevUtilityPaneRoots = [
    ...new Map(devUtilityPaneRoots.map((root) => [root.file, root])).values(),
  ]
  if (uniqueDevUtilityPaneRoots.length === 0) {
    throw new Error('Dev View has no dynamically attributed utility panes')
  }
  // The terminal route's static closure contains the workspace shell chunk,
  // which carries the workspace nav's own preload-on-hover loaders — the
  // draft row and the ≤48rem contextual sidebar. Rollup attributes those to
  // the terminal route's closure now that the terminal empty state rides the
  // entry graph; both are long-standing nav affordances shared with the chat
  // route, not terminal code, so wherever the closure holds a chunk loading
  // them by their stable module-derived names, they are expected. Every
  // other dynamic edge stays pinned exactly.
  //
  // The pane loads its WebGL renderer after the base terminal is usable and its
  // search addon on first search (issue #396), so those two chunks are the
  // terminal pane's own dynamic edges. A static import of either would fold it
  // back into this route's static closure and the pane's initial download.
  const terminalAddons = [
    chunkByPrefix(chunks, 'addon-webgl-', 'Dev terminal WebGL addon'),
    chunkByPrefix(chunks, 'addon-search-', 'Dev terminal search addon'),
  ]
  const devTerminalStatic = staticClosure([runtimeTerminalPane, terminalPane], chunksByFile)
  for (const addon of terminalAddons) {
    if (devTerminalStatic.has(addon.file) || startupFiles.has(addon.file)) {
      throw new Error(`${addon.file} must load on demand, not with the terminal pane or startup`)
    }
  }
  const devTerminalExpected = new Map([
    [runtimeTerminalPane.file, [terminalPane.file]],
    [terminalPane.file, terminalAddons.map(({ file }) => file)],
  ])
  for (const file of devTerminalStatic) {
    const navLoaderTargets = dynamicChunkTargets([file], chunksByFile)
      .map(({ file: target }) => target)
      .filter(
        (target) =>
          /workspace-draft-row|mobile-contextual-sidebar/.test(target) ||
          (chunkName(file).startsWith('harness-mark-') &&
            chunkName(target).startsWith('harness-mark-more-'))
      )
    if (navLoaderTargets.length > 0)
      devTerminalExpected.set(file, [...(devTerminalExpected.get(file) ?? []), ...navLoaderTargets])
  }
  expectFileIconRenderer(devTerminalStatic, devTerminalExpected, chunksByFile)
  assertDynamicRouteClosure(
    [runtimeTerminalPane, terminalPane],
    devTerminalExpected,
    new Set([...startupFiles, devEntry.file]),
    chunksByFile,
    'Dev terminal route'
  )
  // Editor grammars remain on demand. Rolldown may name their chunks dist-*,
  // so classify by the actual rendered CodeMirror module rather than a filename.
  const editorGrammarRoots = dynamicChunkTargets([editorMirror.file], chunksByFile).filter(
    ({ renderedModules }) =>
      renderedModules?.some((id) =>
        /<dependencies>\/@codemirror\/(?:lang-(?:javascript|json|css|html|markdown|python|rust|go|yaml)\/|legacy-modes\/mode\/(?:shell|toml)\.js$)/.test(
          id
        )
      )
  )
  const editorStatic = staticClosure([codeEditor, editorMirror, fileStream], chunksByFile)
  if (editorGrammarRoots.some(({ file }) => editorStatic.has(file) || startupFiles.has(file)))
    throw new Error('Editor language grammars must not load with startup or initial editor code')
  // A save records device-local change-attribution evidence (#405). The attribution model loads
  // only when a save lands, so it is one expected on-demand edge of the editor deck.
  const saveAttribution = dynamicChunkTargets([codeEditor.file], chunksByFile).filter(
    ({ renderedModules }) =>
      renderedModules?.some((id) => id.endsWith('/source-control/attribution-model.ts'))
  )
  if (saveAttribution.length > 1) throw new Error('Expected one on-demand save attribution chunk')
  if (saveAttribution.some(({ file }) => editorStatic.has(file) || startupFiles.has(file)))
    throw new Error('Save attribution must not load with startup or initial editor code')
  // A file open from a paired machine is watched there and followed when it is renamed (adea#524).
  // A file on this computer never loads this.
  const pairedFile = dynamicChunkTargets([codeEditor.file], chunksByFile).filter(
    ({ renderedModules }) => renderedModules?.some((id) => id.endsWith('/editor/paired-file.ts'))
  )
  if (pairedFile.length > 1) throw new Error('Expected one on-demand chunk for a paired file')
  if (pairedFile.some(({ file }) => editorStatic.has(file) || startupFiles.has(file)))
    throw new Error('Following a paired file must not load with startup or initial editor code')
  const editorExpected = new Map([
    [
      codeEditor.file,
      [editorMirror.file, fileStream.file, ...[...saveAttribution, ...pairedFile].map(({ file }) => file)],
    ],
    [editorMirror.file, editorGrammarRoots.map(({ file }) => file)],
  ])
  expectFileIconRenderer(editorStatic, editorExpected, chunksByFile)
  assertDynamicRouteClosure(
    [codeEditor, editorMirror, fileStream],
    editorExpected,
    new Set([...startupFiles, devEntry.file]),
    chunksByFile,
    'Dev editor route'
  )

  const views = {
    virtual: routeDelta('Virtual view', [virtualRoot], startupFiles, chunksByFile),
    chat: routeDelta('Agent view', [chatRoot], startupFiles, chunksByFile),
    appLibrary: routeDelta('App Library route', [libraryRoot], startupFiles, chunksByFile),
    devShell: routeDelta('Dev View', [devEntry, devLayout], startupFiles, chunksByFile),
    devUtilityPanes: asyncRouteDelta(
      'Dev utility panes',
      uniqueDevUtilityPaneRoots,
      startupFiles,
      chunksByFile,
      new Set([
        ...staticClosure([devEntry, devLayout, terminalPane, runtimeTerminalPane], chunksByFile),
        ...staticClosure([devEntry, devLayout, codeEditor, editorMirror, fileStream], chunksByFile),
        ...(locationFolderPanel ? [locationFolderPanel.file] : []),
      ])
    ),
    // Chat and Virtual open this host from the workspace shell. Count the
    // shell's actual dynamic edge, its static host code, and all nested lazy
    // pane chunks once, excluding dependencies already downloaded at startup.
    sharedUtilityOpen: asyncRouteDelta(
      'shared utility host',
      sharedUtilityOpenRoots,
      startupFiles,
      chunksByFile
    ),
    devTerminal: routeDelta(
      'Dev terminal route',
      [devEntry, devLayout, terminalPane, runtimeTerminalPane],
      startupFiles,
      chunksByFile
    ),
    devEditor: routeDelta(
      'Dev code editor route',
      [devEntry, devLayout, codeEditor, editorMirror, fileStream],
      startupFiles,
      chunksByFile
    ),
    // What opening a location adds beyond the Dev shell: the pane, its folder files and changes
    // view and anything only they load. The terminal it hosts is the Dev terminal route above.
    ...(locationPane
      ? {
          devLocationPane: asyncRouteDelta(
            'Dev location pane',
            [locationPane, ...(locationFolderPanel ? [locationFolderPanel] : [])],
            startupFiles,
            chunksByFile,
            staticClosure([devEntry, devLayout, terminalPane, runtimeTerminalPane], chunksByFile)
          ),
        }
      : {}),
  }

  const total = measure(new Set(chunks.map(({ file }) => file)), chunksByFile)
  return {
    startup: measure(startupFiles, chunksByFile),
    views,
    total: { rawBytes: total.rawBytes, gzipBytes: total.gzipBytes, fileCount: total.fileCount },
  }
}

function assertByteBudget(
  label: string,
  measurement: BundleMeasurement,
  budget: BundleBudget
): void {
  if (measurement.rawBytes > budget.rawBytes) {
    throw new Error(
      `${label} exceeds raw byte budget: ${measurement.rawBytes} > ${budget.rawBytes} bytes`
    )
  }
  if (measurement.gzipBytes > budget.gzipBytes) {
    throw new Error(
      `${label} exceeds gzip byte budget: ${measurement.gzipBytes} > ${budget.gzipBytes} bytes`
    )
  }
}

export function assertClientBundleBudgets(
  report: ClientBundleReport,
  budgets: ClientBundleBudgetSet = CLIENT_BUNDLE_BUDGETS
): void {
  assertByteBudget('Workspace startup', report.startup, budgets.startup)
  assertByteBudget('Virtual route', report.views.virtual, budgets.views.virtual)
  assertByteBudget('Chat route', report.views.chat, budgets.views.chat)
  assertByteBudget('App Library route', report.views.appLibrary, budgets.views.appLibrary)
  assertByteBudget('Dev View shell', report.views.devShell, budgets.views.devShell)
  assertByteBudget('Dev utility panes', report.views.devUtilityPanes, budgets.views.devUtilityPanes)
  assertByteBudget(
    'Shared utility open',
    report.views.sharedUtilityOpen,
    budgets.views.sharedUtilityOpen ?? budgets.views.devUtilityPanes
  )
  assertByteBudget('Dev terminal route', report.views.devTerminal, budgets.views.devTerminal)
  if (report.views.devLocationPane) {
    assertByteBudget(
      'Dev location pane',
      report.views.devLocationPane,
      budgets.views.devLocationPane
    )
  }
  assertByteBudget('Dev code editor route', report.views.devEditor, budgets.views.devEditor)
  if (report.total.rawBytes > budgets.total.rawBytes) {
    throw new Error(
      `Total client JavaScript exceeds raw byte budget: ${report.total.rawBytes} > ${budgets.total.rawBytes} bytes`
    )
  }
  if (report.total.gzipBytes > budgets.total.gzipBytes) {
    throw new Error(
      `Total client JavaScript exceeds gzip byte budget: ${report.total.gzipBytes} > ${budgets.total.gzipBytes} bytes`
    )
  }
  if (report.total.fileCount > budgets.total.fileCount) {
    throw new Error(
      `Client JavaScript chunk-count budget exceeded: ${report.total.fileCount} > ${budgets.total.fileCount} files`
    )
  }
}
