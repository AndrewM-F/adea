# Changelog

## [0.178.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.177.0...v0.178.0) (2027-01-02)


### Features

* **agent-view:** set up providers, a model and apps the first time Agent view opens ([9940d0d](https://gitlab.com/adea-ai/ade/adea/commit/9940d0d8895ebab4bdba7183e9c99a6faf346ae0))
* **dev-view:** add whole projects to sidebar groups, and every session row ([94add82](https://gitlab.com/adea-ai/ade/adea/commit/94add8263222db2611574ea5500db5fe48500da9))
* **dev-view:** ask before closing a session tab with running agents ([5a4656e](https://gitlab.com/adea-ai/ade/adea/commit/5a4656e5eae48e978a3d0169e39cda7f73238246))
* **dev-view:** show grouped projects and sessions only in their group ([c8c08d4](https://gitlab.com/adea-ai/ade/adea/commit/c8c08d487790425bb70f9e1d37218c4e029ecbbf))
* **release:** open the Flatpak repository ([00a625d](https://gitlab.com/adea-ai/ade/adea/commit/00a625dc7df773e5bfa7ea6019a11cf9292c6743))


### Bug Fixes

* **agents:** preserve reviewed tasks after stale child observations ([805d036](https://gitlab.com/adea-ai/ade/adea/commit/805d036957d57bbf15594e21ef66b93fe01a4064))
* **build:** re-baseline the desktop Chat route after Agent view setup ([33dadb8](https://gitlab.com/adea-ai/ade/adea/commit/33dadb86e8179a730ed6fd054ea972b624acac37))
* **ci:** bundle the web app before the unit suites start ([15aa957](https://gitlab.com/adea-ai/ade/adea/commit/15aa95746cb4b1d3b4dafd85147333e9047b0ca0))
* commit valid zero-byte streamed file writes ([fae6887](https://gitlab.com/adea-ai/ade/adea/commit/fae6887a057b12e6cf739bcc831c31770fdff908))
* degrade when linked Git metadata cannot be watched ([2a91be6](https://gitlab.com/adea-ai/ade/adea/commit/2a91be6b9201e57df48a990227baba65838491e7))
* **deps:** keep the icon pack at the version the stored icons match ([f3947fd](https://gitlab.com/adea-ai/ade/adea/commit/f3947fd7ef7851a8a4eebb66dc993acd14b34498))
* **deps:** update adea-ai design system ([8a08575](https://gitlab.com/adea-ai/ade/adea/commit/8a085752b2cdc6e8da670b0321b91fa4b80b29a9))
* **deps:** update dependency @adea-ai/ui to v0.185.7 ([8c5c76f](https://gitlab.com/adea-ai/ade/adea/commit/8c5c76fc4441d1be5f59830b2c12c372a0a75b42))
* **dev-runtime:** keep message identity and receipt retention independent ([5c68bd4](https://gitlab.com/adea-ai/ade/adea/commit/5c68bd43ccb2dfbb6bc7615725862614a9d73a11))
* **dev-runtime:** page projects without losing or exposing filtered inventory ([d6de0cf](https://gitlab.com/adea-ai/ade/adea/commit/d6de0cfd7f146ad7ab69d654752374ac89bcf64b))
* **dev-runtime:** reject stale hunk unstaging after HEAD advances ([150b4d6](https://gitlab.com/adea-ai/ade/adea/commit/150b4d639b36070fd430660c28853d50871c0385))
* **dev-runtime:** reprove launch identity before retaining process metrics ([0cb23ec](https://gitlab.com/adea-ai/ade/adea/commit/0cb23ec113d77fbd9a23dc89853cd438eb992e53))
* **dev-view:** keep Source control open without a commit list ([3ae6afd](https://gitlab.com/adea-ai/ade/adea/commit/3ae6afdf254a875cf2d6635eb959509bc40abf45))
* **dev-view:** prevent stale attribution and reduce diff evidence scans ([58e4c88](https://gitlab.com/adea-ai/ade/adea/commit/58e4c88bf724429ea8726f9541dbe79f8c803d92))
* **dev-view:** tint only the open row in sidebar groups ([5b22483](https://gitlab.com/adea-ai/ade/adea/commit/5b22483e301db99667bf2de44047b45831df04cf))
* **dev:** stop retired console wrappers recording new sessions ([ca0253c](https://gitlab.com/adea-ai/ade/adea/commit/ca0253ce71bffa8b7b49e450a8f2cc6deff51da5))
* diagnose non-object JSON project manifests ([20a1871](https://gitlab.com/adea-ai/ade/adea/commit/20a18711fd899c0caf31a44dd075f2a0df02090f))
* preserve peer journal appends during metadata races ([8df8ad7](https://gitlab.com/adea-ai/ade/adea/commit/8df8ad73d7fc4b5feb647bf4125a76505932b862))
* release failed peer terminal viewer attachments ([8d40333](https://gitlab.com/adea-ai/ade/adea/commit/8d4033389f15d4f969144bd09ffcca505def6213))
* **roam:** erase more than 500 board items in calls the host accepts ([a921b9f](https://gitlab.com/adea-ai/ade/adea/commit/a921b9fbdfc0f5c82aebaba56b1bed1666d21082))
* **web:** enforce peer stream grant and queue lifecycle ([80aed06](https://gitlab.com/adea-ai/ade/adea/commit/80aed06a5bf7f0e5b875873b59ed8e7f0294668b))
* **web:** release consumed desktop stream frames ([9ac805c](https://gitlab.com/adea-ai/ade/adea/commit/9ac805ceb1587e893f65288e50f0b3bfcd0b677e))
* **web:** verify carried storage before removing drafts ([69f2731](https://gitlab.com/adea-ai/ade/adea/commit/69f2731ffc0b154febfb33b9ad7030a7b3d34376))


### Performance

* **db:** batch and slim read-state queries and marks ([dbd1f9c](https://gitlab.com/adea-ai/ade/adea/commit/dbd1f9c5f0403df4b7e51a3a9078c32492933da0))
* **db:** batch message child reads and trim redundant checks ([eb4abe0](https://gitlab.com/adea-ai/ade/adea/commit/eb4abe069840b0d22ad2b6fc0789e54aaf50feb6))
* **db:** streamline lead-turn reads, writes and group proofs ([1ee8e2d](https://gitlab.com/adea-ai/ade/adea/commit/1ee8e2de65cd5732b57dfaecb941c47fc59201a1))
* **desktop:** streamline local agent store hot paths ([46198dc](https://gitlab.com/adea-ai/ade/adea/commit/46198dc23c1e80567eb4af4c004527c72f49efd0))
* **dev-runtime:** bound harness run projections and inventory reads ([4d8f1ad](https://gitlab.com/adea-ai/ade/adea/commit/4d8f1ad49fec03405db0f66d1bdf3d27697c1bca))
* **dev-runtime:** cache index hot-path lookups and projections ([48642c0](https://gitlab.com/adea-ai/ade/adea/commit/48642c07bf84b51a94a5c09d8010981f3504cfb9))
* **dev-runtime:** streamline execution provider hot paths ([4cf4610](https://gitlab.com/adea-ai/ade/adea/commit/4cf46108f37a4ef07835df4bf794b4d0487d0b4b))
* **dev-view:** reuse status projection and parse history once ([ed76688](https://gitlab.com/adea-ai/ade/adea/commit/ed76688a69fff5e8dcb42bb3e8fb8c8d51e27eeb))
* **web:** avoid account deletion open wrapper allocation ([2190d6a](https://gitlab.com/adea-ai/ade/adea/commit/2190d6a87b0329707f5e6609307e12fe6e473efa))
* **web:** bound lead handoff scans and projection copies ([09ffb09](https://gitlab.com/adea-ai/ade/adea/commit/09ffb09dde7ff31273956f84bc4afaf337375979))
* **web:** cache desktop runtime cloud URLs and client options ([578c6cf](https://gitlab.com/adea-ai/ade/adea/commit/578c6cf0f3f0dddbe5e58c37126b2a72567db8a7))
* **web:** cache kept-chat notice date formatting ([a538022](https://gitlab.com/adea-ai/ade/adea/commit/a53802265365d2fcdc99fa56554cf50566049eef))
* **web:** cache launch projections and bound decision work ([456d583](https://gitlab.com/adea-ai/ade/adea/commit/456d583296fb9cb8e96d36731736859a7fe46aab))
* **web:** cache opacity layer load and streamline capture state normalization ([eb1782b](https://gitlab.com/adea-ai/ade/adea/commit/eb1782bf123cd266acb21da2d10a87f16a9acedd))
* **web:** cache peer routing projections and bound scan/queue work ([60c686c](https://gitlab.com/adea-ai/ade/adea/commit/60c686c8a9fa3160de71e5065b49cc88cca6eea1))
* **web:** cache remote chat projections and bound scans ([3f31260](https://gitlab.com/adea-ai/ade/adea/commit/3f31260506f8248c5a9b72d8f992a5f6f7ccacf6))
* **web:** coalesce desktop workspace connection refreshes ([60fafa8](https://gitlab.com/adea-ai/ade/adea/commit/60fafa813bc31e02c1cd9c3f97693dba2d34b64a))
* **web:** cut relay route parsing, scan and auth hot-path work ([612e8af](https://gitlab.com/adea-ai/ade/adea/commit/612e8af9bb339ec6126f252938efdab9c8f29f73))
* **web:** optimize remote home projections and reads ([abca96a](https://gitlab.com/adea-ai/ade/adea/commit/abca96a6e885b0728f4e81992643dc3971cc4aa7))
* **web:** optimize sim frame scene decode and lifecycle ([3051045](https://gitlab.com/adea-ai/ade/adea/commit/30510450970605f596129cbc2fc04843b7d8cdf1))
* **web:** reduce desktop bridge storage and picker hot-path work ([e7d47ad](https://gitlab.com/adea-ai/ade/adea/commit/e7d47ad85c009ef1488edaeaab1bb174f61e5cad))
* **web:** share terminal launch reads and streamline choice ([5b04070](https://gitlab.com/adea-ai/ade/adea/commit/5b04070b6a784e4b1598dae7e63e8b87502bb144))
* **web:** skip redundant preference normalization and scans ([f6b8dec](https://gitlab.com/adea-ai/ade/adea/commit/f6b8dec29375d7c0b1eac173fe4a963d38316340))
* **web:** streamline desktop automation decoding ([f028928](https://gitlab.com/adea-ai/ade/adea/commit/f0289284d0aad79080f752ec9c9fbc6cd36ad558))
* **web:** streamline desktop carry-over storage moves ([86ccbf0](https://gitlab.com/adea-ai/ade/adea/commit/86ccbf0d9540cb5c43d66a1bfa393abe08fdec0d))
* **web:** streamline desktop chat host lookups and draft mirroring ([c27523b](https://gitlab.com/adea-ai/ade/adea/commit/c27523baf74e3d0f5cdbaa95dce11b443b56d753))
* **web:** streamline desktop dev runtime projection and event paths ([e99763a](https://gitlab.com/adea-ai/ade/adea/commit/e99763ad1310013128ef5e50f93e22cba76b0712))
* **web:** streamline desktop dev scope selections ([69bfd0d](https://gitlab.com/adea-ai/ade/adea/commit/69bfd0d83073c49bfdde5f869e16e7aa1dbb24e1))
* **web:** streamline desktop stream framing and queues ([b5ab4fb](https://gitlab.com/adea-ai/ade/adea/commit/b5ab4fbb77f9860dd717dbe16bff202d6f66697d))
* **web:** streamline desktop workspace deletion paths ([f720151](https://gitlab.com/adea-ai/ade/adea/commit/f720151099d03898ee0cc1afd27b15c2467cc271))
* **web:** streamline dev control bridge scans and buffering ([32789c4](https://gitlab.com/adea-ai/ade/adea/commit/32789c427d186260f3155023b5e37c5b98c84884))
* **web:** streamline peer terminal output filter hot path ([4f33e43](https://gitlab.com/adea-ai/ade/adea/commit/4f33e4361c576bdb8f3c841432b78fa3a165b0e8))
* **web:** streamline pi-device relay hot paths ([82134fd](https://gitlab.com/adea-ai/ade/adea/commit/82134fd7543a4550340daa39e8176020ed65ff8d))
* **web:** streamline remote approvals reads and reuse projections ([40d4738](https://gitlab.com/adea-ai/ade/adea/commit/40d4738375a46246156e8ecfd084f90f2d5a35a0))
* **web:** streamline remote review projections ([725712b](https://gitlab.com/adea-ai/ade/adea/commit/725712bb2ef88b016b46aa55772894dd3616c8f4))
* **web:** streamline remote terminal decode, paste and input paths ([d4a465c](https://gitlab.com/adea-ai/ade/adea/commit/d4a465c33841c8c82de3ba876cde3a95897ea036))
* **workspace-ui:** cache and bound usage balance formatting ([a342c2c](https://gitlab.com/adea-ai/ade/adea/commit/a342c2c58a549d4df9c4f0fa5a900af2c7f190c6))
* **workspace-ui:** streamline message composer projections and mentions ([c32004f](https://gitlab.com/adea-ai/ade/adea/commit/c32004fd310ff3a75591d9a0bc5cb2d5fc412783))


### Documentation

* correct the guides and remove old history ([05c3d2d](https://gitlab.com/adea-ai/ade/adea/commit/05c3d2d1f58dfddb5c0098eec33c4341370c483f))


### Tests

* **desktop:** start the overlapping keyring reads in order ([3427006](https://gitlab.com/adea-ai/ade/adea/commit/342700602a240ddcb7d49a1e98212f906b2a1559))
* **dev-view:** give the 1,000-session sidebar test time on a busy runner ([1e6528a](https://gitlab.com/adea-ai/ade/adea/commit/1e6528a6e349ee719550dad20133f5b389494343))
* **e2e:** expect General settings to read the guest link switch ([05d0bef](https://gitlab.com/adea-ai/ade/adea/commit/05d0bef0c22e3c63c5bb438364687c12f65909e5))


### CI

* **release:** publish the Linux repositories with each Stable and build the Flatpak one ([562b4d4](https://gitlab.com/adea-ai/ade/adea/commit/562b4d4ef18df45d60a710692635ec1ce4969bc2))


### Maintenance

* **deps:** lock file maintenance ([28b2e7f](https://gitlab.com/adea-ai/ade/adea/commit/28b2e7f1978f903c29d83cdedc74bb126d69248d))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.6 ([b90bcab](https://gitlab.com/adea-ai/ade/adea/commit/b90bcabaa200f327485b80d5b628c85b180533af))
* **deps:** update dependency adea-ai/ade/control-plane to v10.35.5 ([02225b2](https://gitlab.com/adea-ai/ade/adea/commit/02225b2998a71244f8324564d735acb082f012bb))
* **desktop:** remove the Roam qualification and read pilot lane ([6dad427](https://gitlab.com/adea-ai/ade/adea/commit/6dad42746e805f42b942c9e6fdd4ce6cd9eb23fa))
* **dev-runtime:** reuse shared branch name validation ([d309a34](https://gitlab.com/adea-ai/ade/adea/commit/d309a34f80e3d86bb182ad5f24639615128babbb))
* replace hand-kept caches with plain code ([e89fee6](https://gitlab.com/adea-ai/ade/adea/commit/e89fee6c94abb7fb054dd2c4ddc16a17eb854592))
* **skills:** share install and inventory folder name normalization ([26c342e](https://gitlab.com/adea-ai/ade/adea/commit/26c342e8a514d604db4ed8f1797427ac06288343))
* **workspace-ui:** remove the leftover Cost, Balanced and Latency preference ([8b2c9e2](https://gitlab.com/adea-ai/ade/adea/commit/8b2c9e2219ff2f8d7b22d2f321fb99ca0433a345))

## [0.177.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.176.1...v0.177.0) (2027-01-01)


### Features

* **groups:** start a group in a project, and name coworkers in a saved copy ([7eddea9](https://gitlab.com/adea-ai/ade/adea/commit/7eddea9a1747054b09d7b13c1eff603c5110d395))
* **mobile:** lock Octy on Android with a fingerprint, a face or the screen lock ([41d0a36](https://gitlab.com/adea-ai/ade/adea/commit/41d0a363b092991c506e3706db0c204821b27df4))
* **release:** open the APT, Fedora and Pacman repositories ([ec3408e](https://gitlab.com/adea-ai/ade/adea/commit/ec3408e249cc2696692dd25562f552d89111fa54))


### Bug Fixes

* **agents:** enforce attachment size limits while reading ([c792c12](https://gitlab.com/adea-ai/ade/adea/commit/c792c123870b3ebfb224c6f150c0658d73e9c6e9))
* **agents:** honor disabled sharing before attachment delivery ([a19c425](https://gitlab.com/adea-ai/ade/adea/commit/a19c4250b42f2eed648bbcb507c6e2df0d834c61))
* **api-client:** preserve cancellation precedence across awaited reads ([576a71e](https://gitlab.com/adea-ai/ade/adea/commit/576a71eb4ba46023296d81c0966c1d8ecbb35dcf))
* **build:** keep the desktop bundle budget and the database tests passing in 2027 ([cdd48e4](https://gitlab.com/adea-ai/ade/adea/commit/cdd48e4d2d2673f77e2aeaa883e185d9834df6e3))
* **deps:** update dependency @adea-ai/ui to v0.185.3 ([2efdb77](https://gitlab.com/adea-ai/ade/adea/commit/2efdb772e6c161ffef3791a4769144601909717a))
* **desktop:** send small cloud writes whole so a turned-away one is still served ([448a0d2](https://gitlab.com/adea-ai/ade/adea/commit/448a0d228329628cb2e24671b7b66bdaff806f41))
* **dev-runtime:** close a session log's write handle when it is not in use ([4f75bf2](https://gitlab.com/adea-ai/ade/adea/commit/4f75bf28f71075f7e3e250f9bbf3c0f34a7139b9))
* **dev-view:** leave the keyboard at the top of the page as the first session opens ([f6b8a03](https://gitlab.com/adea-ai/ade/adea/commit/f6b8a03c634232d105f6f97a5a19390f321c8af5))
* **external-agents:** share only the picked file, and end its links when sharing is off ([c7619e7](https://gitlab.com/adea-ai/ade/adea/commit/c7619e7eae66964d1b39172c462a2aaf9b2bd292))
* keep the chat alive when a turn ends, and show an app each time it is installed ([35eeab6](https://gitlab.com/adea-ai/ade/adea/commit/35eeab686daa9625df73f79f94d494690f308b38))
* **release:** take the Flatpak's tray libraries from Ubuntu's dated snapshots ([9f71ffe](https://gitlab.com/adea-ai/ade/adea/commit/9f71ffe049996342632a94e2b224f6b6ac8aa1f2))
* **ui:** keep open screens current after the performance work ([ce47f8c](https://gitlab.com/adea-ai/ade/adea/commit/ce47f8ce2d8fbd2db7b1b6033febe40a8335ed16))
* **web:** download shared files whose names aren't ASCII ([a74435d](https://gitlab.com/adea-ai/ade/adea/commit/a74435d49928772b108bc2a16c30571e9ea7ca87))
* **web:** keep offline drafts and unsent messages when the page is hidden mid-write ([4f31c97](https://gitlab.com/adea-ai/ade/adea/commit/4f31c9764b0d63c2643a04976f7449cc1e346584))
* **web:** restore parallel request resource cleanup ([8ae4f06](https://gitlab.com/adea-ai/ade/adea/commit/8ae4f0651e914f3ebe9d2ed03a94172a3f7afa3e))


### Performance

* **desktop:** load the placement planner's schemas with its first plan ([2fa0d9b](https://gitlab.com/adea-ai/ade/adea/commit/2fa0d9b7cc97e12dedc5e89b49873d7ff34edd38))
* **dev-view:** cache and streamline terminal program resolution ([a995e58](https://gitlab.com/adea-ai/ade/adea/commit/a995e5874046cb4fda3d39237e0ae84be490d41a))
* **dev-view:** cache chat card render projections ([3ff6520](https://gitlab.com/adea-ai/ade/adea/commit/3ff6520838e84ee25ac1e3a7dae35c3002c63b52))
* **web:** avoid app-package refresh scans and copies ([0a705a9](https://gitlab.com/adea-ai/ade/adea/commit/0a705a9e7ee63e4776b8ce86585a81ef19218594))
* **web:** cut account directory scan and page projection copies ([2f3f631](https://gitlab.com/adea-ai/ade/adea/commit/2f3f6318e480589c70790c21fc29eab6829c1ded))
* **web:** defer workspace prefetch until after first paint ([7708dd1](https://gitlab.com/adea-ai/ade/adea/commit/7708dd159f11407630a0a819273e380e57aa3df8))
* **web:** project workspace refreshes without JSON serialization ([f5c238a](https://gitlab.com/adea-ai/ade/adea/commit/f5c238abefbff53c1225e60d2c2a0f64cf3e204e))
* **web:** reuse and streamline remote Dev projections ([8b7c3d8](https://gitlab.com/adea-ai/ade/adea/commit/8b7c3d89f973c05c35d3b5fcdf9ba537bd61edd6))
* **web:** reuse remote task projections and index lookups ([a19430b](https://gitlab.com/adea-ai/ade/adea/commit/a19430bdf103834d55999638384a7b117c5c69a3))
* **workspace-ui:** cache and bound home settings projections ([f1ce0e2](https://gitlab.com/adea-ai/ade/adea/commit/f1ce0e2151665c5f3dbb63a1052cfee60693ed13))
* **workspace-ui:** project task board rows and lanes without rescans ([58a1116](https://gitlab.com/adea-ai/ade/adea/commit/58a111676c2de1029f49744ca99b7b329d1ff4e1))
* **workspace-ui:** streamline Home widget projections and formatting ([585f28f](https://gitlab.com/adea-ai/ade/adea/commit/585f28fb79d1c77bfcdd9d06e4ae261810e7219b))


### Tests

* cover sign-in, permission and export edges near the coverage limit ([f07ec77](https://gitlab.com/adea-ai/ade/adea/commit/f07ec77c656917a0bb9e6809add1876df045f2f0))
* **desktop:** assert platform-specific journal handle counts ([c7f9019](https://gitlab.com/adea-ai/ade/adea/commit/c7f9019ae8eaed04b0521627accfb1602117da7c))
* **mobile:** cover that an Android restart doesn't open its old link again ([976d829](https://gitlab.com/adea-ai/ade/adea/commit/976d8299ac84603ff1cdeaa2827e00aabce77544))
* **scripts:** check that a stopped command ends and a refused preflight never passes ([c0bcc4b](https://gitlab.com/adea-ai/ade/adea/commit/c0bcc4baae4b7b3014a2615b50d6f9ad21159686))
* **scripts:** check what the release and database tools decide ([50ae1cf](https://gitlab.com/adea-ai/ade/adea/commit/50ae1cf4fbdcabf093c29a8198b4c7c5519ba413))


### CI

* run the coverage check on every ready merge request ([5e37ace](https://gitlab.com/adea-ai/ade/adea/commit/5e37acefd5189393d5d629e3f1f49988cfeea927))


### Maintenance

* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.3 ([e1df7be](https://gitlab.com/adea-ai/ade/adea/commit/e1df7be22c992b0e970218351d290dbb9b2ab4f8))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.4 ([31d5987](https://gitlab.com/adea-ai/ade/adea/commit/31d59871dc1545bfab67e32d38816949b07ef4a1))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.5 ([ebcbdef](https://gitlab.com/adea-ai/ade/adea/commit/ebcbdef223fc7eb9aadc3e833493426ef03b39e4))
* **deps:** update dependency adea-ai/ade/control-plane to v10.35.2 ([627685a](https://gitlab.com/adea-ai/ade/adea/commit/627685a3afedd4ab71a9cf0432470405aee38397))
* **deps:** update dependency adea-ai/ade/control-plane to v10.35.4 ([c394c89](https://gitlab.com/adea-ai/ade/adea/commit/c394c89945f81ff900353b17a616912cd84633a9))
* remove code nothing uses ([f6499b0](https://gitlab.com/adea-ai/ade/adea/commit/f6499b0ca697a770501f1b81c23f66fa369e68b4))
* remove finished one-time moves and retired names ([2c3110b](https://gitlab.com/adea-ai/ade/adea/commit/2c3110bf9263d38d1eaf546c91cb47e7b00aeebe))

## [0.176.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.176.0...v0.176.1) (2026-12-31)


### Bug Fixes

* **build:** re-baseline desktop bundle budgets after perf wave ([ba63ee6](https://gitlab.com/adea-ai/ade/adea/commit/ba63ee6bddc9fa72c232735b907f26efa62a82f4))
* **db:** qualify channel participant and authorization boundaries ([0e75afe](https://gitlab.com/adea-ai/ade/adea/commit/0e75afe6a784fea58550a42c67490f4d0fcb38fe))
* **deps:** update dependency @adea-ai/ui to v0.185.2 ([1be66df](https://gitlab.com/adea-ai/ade/adea/commit/1be66df00cf868e83a575d8ec075f3167c51fcc2))
* **deps:** update glob override to 15.0.14 ([888bfd2](https://gitlab.com/adea-ai/ade/adea/commit/888bfd2cc4fede571904336266c7af426bfb95dc))
* **deps:** update js-yaml to 4.3.3 ([40a0685](https://gitlab.com/adea-ai/ade/adea/commit/40a0685cf1cba7457725d15ce755c0e38d28147c))
* **desktop:** evict local search cache at workspace cleanup fence ([6e0be69](https://gitlab.com/adea-ai/ade/adea/commit/6e0be692ffcc7dfec9fcfa12ffab607ddc4f03f5))
* **dev-view:** snapshot mutable live history overrides ([059344b](https://gitlab.com/adea-ai/ade/adea/commit/059344b54a88ddcd2c9969dd71e1d77c5259ce3a))
* **release:** clean Windows fixture after policy failures ([6fa5fa0](https://gitlab.com/adea-ai/ade/adea/commit/6fa5fa09de62be5b0768f17d3453294f1a913eb0))
* **release:** preserve exact WinGet validation warning exit identity ([58f06fa](https://gitlab.com/adea-ai/ade/adea/commit/58f06face00b77e0143b3a6fd720ca155402ca06))
* **ui:** preserve history loader without shared rule suppression ([0a719a3](https://gitlab.com/adea-ai/ade/adea/commit/0a719a3a85fdd936a5e46b96931d21a6407e5673))
* **workspace-ui:** keep result ages current on unchanged polls ([df03a09](https://gitlab.com/adea-ai/ade/adea/commit/df03a09975630910c76e644b87f0982c55c7e3cc))
* **workspace-ui:** refresh agent section display time context ([76299d2](https://gitlab.com/adea-ai/ade/adea/commit/76299d27140cb8b2d5985f186dc08cce76bda5e4))
* **workspace-ui:** refresh project override disabled state after save ([6532c3e](https://gitlab.com/adea-ai/ade/adea/commit/6532c3ec49846f92d403d60fd53e0299a2943da0))


### Performance

* **api-client:** avoid quadratic outbox scans and copies in device sync ([94bb4ab](https://gitlab.com/adea-ai/ade/adea/commit/94bb4ab3fb901dbb64a8daa7bd2a26990aad38fc))
* **api-client:** avoid response projection copies and reuse opened seals ([764dde7](https://gitlab.com/adea-ai/ade/adea/commit/764dde78ab3301e0571738e603129a1cd7d9a394))
* **api-client:** avoid timestamp reparsing and reuse synced item projections ([f9817b5](https://gitlab.com/adea-ai/ade/adea/commit/f9817b5b67299747fd0d9c01b76923cac86fe7ca))
* **api-client:** skip unchanged children pages across fresh title seals ([3b80dd3](https://gitlab.com/adea-ai/ade/adea/commit/3b80dd3cf9deeae7cd8aa45af1f8648df415c680))
* **db:** batch channel participant queries and grant inserts ([13b0edd](https://gitlab.com/adea-ai/ade/adea/commit/13b0eddd225bb611062dbd63df923f01f6b9ed49))
* **desktop:** batch local agent session list ownership reads ([c3dac7e](https://gitlab.com/adea-ai/ade/adea/commit/c3dac7e3ee49ac0c789c8b43ee6f3f36424fbb7b))
* **desktop:** cache app package and source indexes ([134fbaa](https://gitlab.com/adea-ai/ade/adea/commit/134fbaaf7015ad43de51658c1ce757629578617f))
* **desktop:** cache local-content palette search folds and index snapshots ([3a333a8](https://gitlab.com/adea-ai/ade/adea/commit/3a333a878ce6192cc8c63594ad1e7cb422c091a2))
* **desktop:** cache verified relay keyring reads ([95320d4](https://gitlab.com/adea-ai/ade/adea/commit/95320d4edc03cf60b457fac773e24f5133959a2c))
* **desktop:** index pi-device bookkeeping state and lookups ([5d5b5aa](https://gitlab.com/adea-ai/ade/adea/commit/5d5b5aac04d0099516936e3330419e798689aa33))
* **desktop:** read provider profile sign-ins once per listing ([bad627c](https://gitlab.com/adea-ai/ade/adea/commit/bad627ca976749009e2135002fe154ea5a15e4fb))
* **dev-runtime:** avoid per-character transcript filtering and truncation ([989491f](https://gitlab.com/adea-ai/ade/adea/commit/989491fe7c230cbda4b376b7aeb24de56e4f58dd))
* **dev-runtime:** bound browser diagnostic payloads before joining ([023bc2a](https://gitlab.com/adea-ai/ade/adea/commit/023bc2aca4e52e205a808f62351d61c5088de3b2))
* **dev-runtime:** bound sandbox status and listing parsing work ([70d5a76](https://gitlab.com/adea-ai/ade/adea/commit/70d5a768afa12ffc992a94868123752a78ca80e4))
* **dev-runtime:** bound terminal list and resize projection scans ([50e397b](https://gitlab.com/adea-ai/ade/adea/commit/50e397b9426d28ae8168b687897724e6d264caf0))
* **dev-runtime:** cache authority reads and bound session list ([9909b92](https://gitlab.com/adea-ai/ade/adea/commit/9909b929a5c204f6f4118a135b1661965ec857d2))
* **dev-runtime:** overlap worktree status probes ([326da87](https://gitlab.com/adea-ai/ade/adea/commit/326da873470087ca4d0e6c5cd8c793f45ef87731))
* **dev-runtime:** parse only requested status pages and skip redundant ordering ([a34dd2b](https://gitlab.com/adea-ai/ade/adea/commit/a34dd2b4f635fb11a4c1b3c9c0d07cd44019bd9a))
* **dev-runtime:** reuse search path proofs per file ([e3c1454](https://gitlab.com/adea-ai/ade/adea/commit/e3c1454e3c16535dacb3d28d64b7c0fa3c2bba6b))
* **dev-runtime:** reuse warm PR/MR reads and avoid per-checkout git scans ([610c34f](https://gitlab.com/adea-ai/ade/adea/commit/610c34f356611f011951d1154ebf8a0a53a05468))
* **dev-view:** cache all-sessions history search chunks ([a87e1e8](https://gitlab.com/adea-ai/ade/adea/commit/a87e1e859c641f56e608441f1726a4ae342452af))
* **dev-view:** cache ordered conversation search rows ([091f213](https://gitlab.com/adea-ai/ade/adea/commit/091f21382a306f9cd146d739e2717082a7fb769e))
* **dev-view:** cut repeated Markdown scans and allocations ([6eec28f](https://gitlab.com/adea-ai/ade/adea/commit/6eec28fae5d20c1f057354c9e1c7f6a614ddf3e7))
* **dev-view:** index session selection for switches ([c6a6a16](https://gitlab.com/adea-ai/ade/adea/commit/c6a6a16cffd4521e44c42315d136c9f40f782d05))
* **dev-view:** memoize browser pane projections and stabilize idle diagnostics tail ([c17b07b](https://gitlab.com/adea-ai/ade/adea/commit/c17b07b1368b51d5d496504137fa55f64e09402e))
* **dev-view:** reuse incremental chat view frame facts ([524b7b1](https://gitlab.com/adea-ai/ade/adea/commit/524b7b1a66bd1e6caff8eceb8d4ff23618970f5b))
* **dev-view:** stabilize unchanged sidebar source and cache row menus ([cd8f602](https://gitlab.com/adea-ai/ade/adea/commit/cd8f602d2d9674bf19df095f59af659c382d3ec1))
* **ui:** index transcript anchors for bounded restore work ([2c30f83](https://gitlab.com/adea-ai/ade/adea/commit/2c30f836f7fd7a8d34681d51505e46b5a5df61b6))
* **web:** index workspace navigation agent lookups ([a6df926](https://gitlab.com/adea-ai/ade/adea/commit/a6df9269ac1cee697e73b5f2b1413a16bf28478e))
* **web:** load Control Plane SDK and cold relay handlers on demand ([d92b4f3](https://gitlab.com/adea-ai/ade/adea/commit/d92b4f363edf6c417c6ad7b1894c73a1259808d2))
* **workspace-ui:** avoid repeated memory list work ([b159aa2](https://gitlab.com/adea-ai/ade/adea/commit/b159aa2f72914ab9b2302b987a760656803cae07))
* **workspace-ui:** avoid reprojecting unchanged agent roster rows ([77fa8a2](https://gitlab.com/adea-ai/ade/adea/commit/77fa8a2e08e5d677fd4a3dcbfe03a4342ae41d79))
* **workspace-ui:** avoid rescans and reformatting in guest share dialog ([4d17c61](https://gitlab.com/adea-ai/ade/adea/commit/4d17c612db23fe6ccd1b876447735c4bae3d8d2d))
* **workspace-ui:** avoid transcript re-sort and window rescans ([391af91](https://gitlab.com/adea-ai/ade/adea/commit/391af9194313fac7d0d2bdb5d21847c489f0f65d))
* **workspace-ui:** cache agent automation formatting and reconcile polls ([2d493ca](https://gitlab.com/adea-ai/ade/adea/commit/2d493ca2ba36443db2028d13f3b89f3e663a9611))
* **workspace-ui:** cache and prepare settings search index ([3b11c75](https://gitlab.com/adea-ai/ade/adea/commit/3b11c75b86789f7a18dc7b51efed7e9c14581261))
* **workspace-ui:** cache and reconcile agent result projections ([dd00e71](https://gitlab.com/adea-ai/ade/adea/commit/dd00e71e8e588aca88f6ba3f7afa5b299593ca1e))
* **workspace-ui:** cache automation timestamps and reconcile unchanged polls ([bb16db0](https://gitlab.com/adea-ai/ade/adea/commit/bb16db057936391a272696e2680f9061796cd9a3))
* **workspace-ui:** cache lead model projections and row derivations ([93a4670](https://gitlab.com/adea-ai/ade/adea/commit/93a4670359867e838af7472097aae8162344355d))
* **workspace-ui:** cache marketplace catalog parsing and projections ([e28390c](https://gitlab.com/adea-ai/ade/adea/commit/e28390ce814c18f27b5624ce2efe02c30550bdf5))
* **workspace-ui:** cache message row projections and formatting ([47ab9ca](https://gitlab.com/adea-ai/ade/adea/commit/47ab9ca1f5fd4f769b86d7a8e2c84c7f56256a0a))
* **workspace-ui:** cache setup previews and group review items once ([8879968](https://gitlab.com/adea-ai/ade/adea/commit/8879968cbb6cf11270fc2b838b0c4665fbe41d0c))
* **workspace-ui:** cache source control projections and worktree options ([80f9fd0](https://gitlab.com/adea-ai/ade/adea/commit/80f9fd0e76931db0eaf02b4a073c359e57e2df69))
* **workspace-ui:** cache subtask handoff projections and formatting ([8960175](https://gitlab.com/adea-ai/ade/adea/commit/896017549549d38e14aebc530aa8a9996b23df29))
* **workspace-ui:** cache task detail child handoff projections ([163e516](https://gitlab.com/adea-ai/ade/adea/commit/163e516b0c25156364176faf74670f55a8c95e29))
* **workspace-ui:** cache task overview sort, query and follow-up projections ([d9e0073](https://gitlab.com/adea-ai/ade/adea/commit/d9e00736e1ca17bfab08ec5890c27180a0247bb5))
* **workspace-ui:** cut app packages projection and poll scans ([ae2b64a](https://gitlab.com/adea-ai/ade/adea/commit/ae2b64a0792a9afd15c058b6b78340b8556c823f))
* **workspace-ui:** index app library catalog lookups and search text ([054fdd8](https://gitlab.com/adea-ai/ade/adea/commit/054fdd81c481a3cfab683a5e86048c2e7ba6df23))
* **workspace-ui:** index connection projections and memoize pane views ([33706ba](https://gitlab.com/adea-ai/ade/adea/commit/33706ba5ed433c988212a1e31b02febb97108e3d))
* **workspace-ui:** index dependents and cache dependency search folds ([9017d33](https://gitlab.com/adea-ai/ade/adea/commit/9017d3308edb32afedc41b26198c038e5e386739))
* **workspace-ui:** keep task projection stable across polls and clock ticks ([0928939](https://gitlab.com/adea-ai/ade/adea/commit/0928939330b9d60e8a29128ba5680b432cbe1d6e))
* **workspace-ui:** keep workspace directory rows across refreshes ([c33f415](https://gitlab.com/adea-ai/ade/adea/commit/c33f41556a2a04e37d338d89cb6f661d6181bd6b))
* **workspace-ui:** memoize agent profile projections and index skill scans ([f96737c](https://gitlab.com/adea-ai/ade/adea/commit/f96737c71fc80072902e9dc8e0786fd3df784169))
* **workspace-ui:** memoize lead-turn funding and scan latest status ([8347de4](https://gitlab.com/adea-ai/ade/adea/commit/8347de4f6aab7c6278b7d5ce9bd699fdaf012b16))
* **workspace-ui:** memoize project override options and projections ([b26e966](https://gitlab.com/adea-ai/ade/adea/commit/b26e9666a576dab0a227efbaec29933ba109392a))
* **workspace-ui:** memoize selected conversation shell projections ([70a41b7](https://gitlab.com/adea-ai/ade/adea/commit/70a41b7289876f9d419047092e1008744dffe074))
* **workspace-ui:** project lead turn events and deadlines once per change ([17da075](https://gitlab.com/adea-ai/ade/adea/commit/17da075c47f4004bb09d387ace4bd601c2ab9fc9))
* **workspace-ui:** reconcile cortana proposal polls without JSON serialization ([52464f7](https://gitlab.com/adea-ai/ade/adea/commit/52464f7628918d6769ec7f0112ece4c8c9a457d1))
* **workspace-ui:** reconcile device sync polls and cache projections ([f86ef1b](https://gitlab.com/adea-ai/ade/adea/commit/f86ef1bb4a912c326849db5e6822681680093a17))
* **workspace-ui:** reuse agent section projections across renders ([fe4b156](https://gitlab.com/adea-ai/ade/adea/commit/fe4b15686fb6083bed84628a8395603417fa4503))
* **workspace-ui:** reuse agent status and avatar projections ([96366df](https://gitlab.com/adea-ai/ade/adea/commit/96366df57edb5532c4fd40a8c38c150f65d6de1e))
* **workspace-ui:** reuse catalog entry projections in the plugins dialog ([616b249](https://gitlab.com/adea-ai/ade/adea/commit/616b2496f0d696f5e107833c9a132c9494a012f2))
* **workspace-ui:** reuse external-agent delivery projections ([f5cb6a9](https://gitlab.com/adea-ai/ade/adea/commit/f5cb6a9ab6650602141566b32ad5b21cc51d3f29))
* **workspace-ui:** reuse group audience index and picker search folding ([e17baed](https://gitlab.com/adea-ai/ade/adea/commit/e17baed943dcefdb0a220776ddae946db7e55b46))
* **workspace-ui:** reuse Home task projections and parse Needs you order once ([ae1d71b](https://gitlab.com/adea-ai/ade/adea/commit/ae1d71b4a5526d6a95802aac283f16fb23b8f7e6))
* **workspace-ui:** reuse messaging dialog projections and rows ([ae668e0](https://gitlab.com/adea-ai/ade/adea/commit/ae668e09cb6cd90065845793f271a39025280b2a))
* **workspace-ui:** reuse model profile projections and index lookups ([6360c61](https://gitlab.com/adea-ai/ade/adea/commit/6360c61b17f7f4db89eb22766050a86a9d01afe7))
* **workspace-ui:** reuse new conversation projections and cache search folds ([152dfdd](https://gitlab.com/adea-ai/ade/adea/commit/152dfdd24d420c789c59e1102dc22ff4e277eae1))
* **workspace-ui:** reuse Octy settings projections and skip unchanged updates ([fe6a370](https://gitlab.com/adea-ai/ade/adea/commit/fe6a3700e36a7cd8b7f9adfed5ea6761cc3029b2))
* **workspace-ui:** reuse persistence snapshots and skip unchanged writes ([662637e](https://gitlab.com/adea-ai/ade/adea/commit/662637e6367366402f5c1c7dddc9448b42d90df3))
* **workspace-ui:** reuse unchanged task run note maps ([b5966a8](https://gitlab.com/adea-ai/ade/adea/commit/b5966a8e2906ba268357a6ad12333caa553ffd85))
* **workspace-ui:** reuse usage-limit row projections ([fe35870](https://gitlab.com/adea-ai/ade/adea/commit/fe35870ad8724684b98a106e8f90caf8ce443964))
* **workspace-ui:** reuse workspace search projections and cache match work ([8e57535](https://gitlab.com/adea-ai/ade/adea/commit/8e575354bc9fd8516e8f109a19541538e1cf4187))
* **workspace-ui:** reuse workspace settings panel projections ([c1b1d5d](https://gitlab.com/adea-ai/ade/adea/commit/c1b1d5d8acf6b42568e2340fefc4e06e4c31d66e))
* **workspace-ui:** scan task runner board in single passes ([8ba12ba](https://gitlab.com/adea-ai/ade/adea/commit/8ba12ba6b69fe898dbd0d7f3413bf45f7802cf3e))
* **workspace-ui:** skip layout scans for unchanged Home updates ([b05694f](https://gitlab.com/adea-ai/ade/adea/commit/b05694fe1dd2e1ee1c655756aeaff82cc4460c31))
* **workspace-ui:** skip unchanged transcript reprojection and project in one pass ([bd99078](https://gitlab.com/adea-ai/ade/adea/commit/bd990786f2572fca8e6a665dd9d48493748bbc2c))
* **workspace-ui:** stabilize group addressing projections and index lookups ([df14cc2](https://gitlab.com/adea-ai/ade/adea/commit/df14cc20f9c17988fd1ac0d090974e34ca30ea04))
* **workspace-ui:** stabilize runtime machine projection and cache render derivations ([0a3f2d5](https://gitlab.com/adea-ai/ade/adea/commit/0a3f2d51d3339e78eed75b48865f5e84a08ab998))
* **workspace-ui:** stabilize sidebar refresh and selection lookup ([13a6aa2](https://gitlab.com/adea-ai/ade/adea/commit/13a6aa2c4663972b065a4199b2596e2d5e5430f4))
* **workspace-ui:** streamline synced surface projections and rows ([4f448a2](https://gitlab.com/adea-ai/ade/adea/commit/4f448a2cfe937896675fc0f2c451da6fddc2fed5))
* **workspace-ui:** streamline workspace model projections ([eff0a2c](https://gitlab.com/adea-ai/ade/adea/commit/eff0a2cecc1e8e4b59eebcc5f502dc035873139e))


### Tests

* **web:** capture bounded keyboard certification focus diagnostics ([7f50b5f](https://gitlab.com/adea-ai/ade/adea/commit/7f50b5fd5f11eda5f6aaf5c23f8a0f7fcdf7bb64))
* **web:** verify Home projection timestamp cache freshness ([e2b5e99](https://gitlab.com/adea-ai/ade/adea/commit/e2b5e99bbbab7ae34816084134432e59f0c4369b))
* **workspace-ui:** avoid central settings test path collision ([f601866](https://gitlab.com/adea-ai/ade/adea/commit/f601866d9b1df45e1d48147e73d03ca5ba0ae45a))


### Maintenance

* **deps:** scope the weekly release-age policy to Renovate ([3f5103a](https://gitlab.com/adea-ai/ade/adea/commit/3f5103ab3399a98598e1eab8df15f5c679b9615f))

## [0.176.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.175.0...v0.176.0) (2026-12-30)


### Features

* **db:** refuse a migration that breaks the running version without a reason ([fc1b9d9](https://gitlab.com/adea-ai/ade/adea/commit/fc1b9d9b36d5a2ecbd654aa91331e9e065bee140))
* **dev:** answer OpenCode's questions from any device ([fcc4ecd](https://gitlab.com/adea-ai/ade/adea/commit/fcc4ecd0ae43babfcac8816fb446515b161f9dbb))
* **external-agents:** add one-click Test connection, round-trip timing, and clearer setup diagnostics ([3ad754f](https://gitlab.com/adea-ai/ade/adea/commit/3ad754fb331d23f33379eb19f40af30a20dbedb6))
* **external-agents:** add push delivery relay and link-based two-way post tool ([07c804b](https://gitlab.com/adea-ai/ade/adea/commit/07c804bdd6310375cd620f3aad609934047ffd11))
* **external-agents:** add Retry button and clear status for failed deliveries ([f4dfede](https://gitlab.com/adea-ai/ade/adea/commit/f4dfedeed280e02a6600db48a9199969adaea8d5))
* **external-agents:** add transient working status MCP tool and indicator ([c03be7f](https://gitlab.com/adea-ai/ade/adea/commit/c03be7f1da6f1811fa39dddb25fe5afc84d3b10b))
* **external-agents:** cap recentHistory size and order claim/text first ([5345e4b](https://gitlab.com/adea-ai/ade/adea/commit/5345e4b873cfc46afc35cdb97a493b664a73452b))
* **external-agents:** order multi-part replies, add receipts, and send attachment metadata ([2873146](https://gitlab.com/adea-ai/ade/adea/commit/2873146f8df240cbdc592aea7bdf976a8c0ffaa5))
* **external-agents:** share attached files with the agent by default ([f52d036](https://gitlab.com/adea-ai/ade/adea/commit/f52d03697bf33ef9e26915da911164a195a44f11))
* **external-agents:** share published Octy result files ([75de536](https://gitlab.com/adea-ai/ade/adea/commit/75de536290936169c5fb3871472d3cb6b86ae77f))
* **external-agents:** support optional https attachments on reply and post tools ([6edf666](https://gitlab.com/adea-ai/ade/adea/commit/6edf66685fc291531da49bcda12d60e4349a912d))
* **mobile:** fit the Android widget and work in progress to every size ([bb2d5ca](https://gitlab.com/adea-ai/ade/adea/commit/bb2d5ca0c94116301cd18187d82888e02817380b))
* **octy:** show work in progress on phones without notifications ([fee60c5](https://gitlab.com/adea-ai/ade/adea/commit/fee60c54e02eef077f4d9115e038d934c8309c83))
* **workspace-ui:** align Grok Bot, OpenAI dot, and Pi Roam chat UX ([00e931c](https://gitlab.com/adea-ai/ade/adea/commit/00e931cfed3af2a0c755da6aa8582dae90410b22))
* **workspace-ui:** start a group with coworkers from New conversation ([b401b62](https://gitlab.com/adea-ai/ade/adea/commit/b401b62ad60b237fa71f9d95a5308754483888c2))


### Bug Fixes

* **chat:** open a conversation at its newest message, and bring three checks up to date ([754472b](https://gitlab.com/adea-ai/ade/adea/commit/754472b2ee22ecfaadfcc3f7897b6f414ec50c7e))
* **data:** retain independent account refreshes for read messages ([d0539d9](https://gitlab.com/adea-ai/ade/adea/commit/d0539d93ad99e8962d4502b3de48aac6a55dd0d3))
* **db:** clear a group from the window of someone removed from it ([56616fb](https://gitlab.com/adea-ai/ade/adea/commit/56616fb60a7e99897445406365ed44b9263d18f8))
* **deps:** clear the vite-plus, tar and minimatch advisories ([b6c6e29](https://gitlab.com/adea-ai/ade/adea/commit/b6c6e29dd14bc88e7ab2755a5aa48321d1a76b7f))
* **deps:** pin the published Pi host 10.34.5 ([18ef675](https://gitlab.com/adea-ai/ade/adea/commit/18ef675ca7ca9f55f8ddc97bbccf218158e6c747))
* **dev-view:** bootstrap resource metric history epoch ([ced0e68](https://gitlab.com/adea-ai/ade/adea/commit/ced0e685cb65e2bf37d900c3eae3de7e5db57c3d))
* **dev-view:** replay shared watch revisions to late subscribers ([83ca083](https://gitlab.com/adea-ai/ade/adea/commit/83ca083adfaac0fb407e858651a795b86131c08b))
* **dev-view:** stop sessions on sign-out and count running terminals ([c27909f](https://gitlab.com/adea-ai/ade/adea/commit/c27909feff88f9ea1aacff685d797c81bd537b32))
* **external-agents:** send queued messages right after a busy pass, retry rate-limited webhooks ([719e4bc](https://gitlab.com/adea-ai/ade/adea/commit/719e4bc2ebf7efb80df983d3a189b73012b42f98))
* **external-agents:** tell agents to download shared attachment links ([c8e3a15](https://gitlab.com/adea-ai/ade/adea/commit/c8e3a1538c554839aae848ece9fcc47b3269ef13))
* **release:** accept older WinGet 1.12.0 schema-header warning during validation ([c81418a](https://gitlab.com/adea-ai/ade/adea/commit/c81418a5844762a9e5d32459fe1a22e8a4c820fa))
* **release:** let the WinGet check start the unsigned Setup without a prompt ([91ecf59](https://gitlab.com/adea-ai/ade/adea/commit/91ecf59bc5340c802db141cda48a9f10560a0f43))
* **release:** let Windows Setup close an open Adea before it installs ([fa76eb4](https://gitlab.com/adea-ai/ade/adea/commit/fa76eb42ed7b69d28952d117ce838371a3d7523d))
* **release:** normalize feed URLs, retry listed feed assets, and clear settled GPG gate ([b017a0e](https://gitlab.com/adea-ai/ade/adea/commit/b017a0e01cd6f472e34f33826c4bae5f313f2b2d))
* **release:** validate WinGet and isolate optional fixture diagnostics ([c2917d9](https://gitlab.com/adea-ai/ade/adea/commit/c2917d9503f356286cff7be4fa871e435086d7c2))
* **roam:** guard Windows archive partition overlap ([6ff001d](https://gitlab.com/adea-ai/ade/adea/commit/6ff001dd9bdbc985e6bf1e54334578016002738b))
* **web:** keep core offline fallback ready before idle ([efc9570](https://gitlab.com/adea-ai/ade/adea/commit/efc95701e091236055ad7b81e7f9f5d8c09cd431))
* **workspace-ui:** ask only the Agent a group mention names ([42c0fa1](https://gitlab.com/adea-ai/ade/adea/commit/42c0fa1dddcae48204f356d32c070fcb0dc57be1))
* **workspace-ui:** keep visible display observations current ([87ef04b](https://gitlab.com/adea-ai/ade/adea/commit/87ef04b88d0a987fc124550ef2581ac110415983))
* **workspace-ui:** let a late answer land after its group is gone ([eb388db](https://gitlab.com/adea-ai/ade/adea/commit/eb388db385627cb4f41d898dd918b739a2659ef7))
* **workspace-ui:** name child jobs by their titles ([b6e0813](https://gitlab.com/adea-ai/ade/adea/commit/b6e0813c552bccff1ec8f863e1fd878d679c2820))
* **workspace-ui:** name coworkers and tie each group answer to its question ([a347fa9](https://gitlab.com/adea-ai/ade/adea/commit/a347fa9b2fbb45e77ec396bbc5ae7f340ab2e43c))
* **workspace-ui:** say what an outside agent in a group receives ([632ca9a](https://gitlab.com/adea-ai/ade/adea/commit/632ca9a709f49f154e076b995c0cb30a6af7421d))
* **workspace-ui:** show each running Agent with its own picture ([60aede7](https://gitlab.com/adea-ai/ade/adea/commit/60aede74239be431f945fdd15c280224df018d49))


### Performance

* **data:** index cached message channels for event refreshes ([08d1a00](https://gitlab.com/adea-ai/ade/adea/commit/08d1a005aaaba8408b0733fe35fc5e45939c9419))
* **data:** share only changed read-state entries and snapshot records ([fd95bf2](https://gitlab.com/adea-ai/ade/adea/commit/fd95bf245ebeb5dbf1174396e5a576d80ad0ae07))
* **data:** skip empty addressed-turn replay fold ([cedb067](https://gitlab.com/adea-ai/ade/adea/commit/cedb067262c2d56a40681c175e0f0100cd590868))
* **data:** skip redundant account refreshes and slow idle readiness polling ([fd5ccc6](https://gitlab.com/adea-ai/ade/adea/commit/fd5ccc6fa45716b80dbe1b03387298c6ab4d9ff8))
* **desktop:** cover all hashed client assets in manifest ([0897125](https://gitlab.com/adea-ai/ade/adea/commit/0897125ad3291d7029698cf007cfc9d9cda6702e))
* **desktop:** keep Home settings and shortcut editing off startup ([e2578f8](https://gitlab.com/adea-ai/ade/adea/commit/e2578f8ea4c59aef6c1432e0541c638fb33098ce))
* **desktop:** memoize usage-limit poll lookups per read ([03e31df](https://gitlab.com/adea-ai/ade/adea/commit/03e31df7d873d59079d5813243639c2512001bbf))
* **desktop:** open sealed replies once and prune hand-overs incrementally ([c6f0e11](https://gitlab.com/adea-ai/ade/adea/commit/c6f0e115a12f63686120ae6d5f1b7de0dd8dc0a3))
* **desktop:** stream cloud proxy uploads and clean up abort listeners ([75d0291](https://gitlab.com/adea-ai/ade/adea/commit/75d02910bd8fc095abee09d0d36372801ef472cd))
* **dev-runtime:** index session event log appends ([51dfff7](https://gitlab.com/adea-ai/ade/adea/commit/51dfff736a99598db07ca699cd6821684e5a3650))
* **dev-runtime:** optimize session history paging ([7830ddd](https://gitlab.com/adea-ai/ade/adea/commit/7830ddd3da9a947e29b933bcb159116a9190a657))
* **dev-runtime:** reuse journal write handle and defer compaction ([aa487d5](https://gitlab.com/adea-ai/ade/adea/commit/aa487d5df0b7d4d5082d08adfe478f4a40745d4b))
* **dev-runtime:** send incremental resource metric snapshots ([eb90f67](https://gitlab.com/adea-ai/ade/adea/commit/eb90f676cefd06a049de5f6e441132f0874f748d))
* **dev-view:** avoid resources deep clone and sorted metric rebuild ([26d6573](https://gitlab.com/adea-ai/ade/adea/commit/26d6573629abf5e95b79e8b05c2beba5e9016097))
* **dev-view:** cache files tree projection descriptors and update geometry incrementally ([23b729b](https://gitlab.com/adea-ai/ade/adea/commit/23b729bff50ac14e84584d8be6b794da0b1f4057))
* **dev-view:** coalesce terminal scroll updates and batch output buffers ([6c5d555](https://gitlab.com/adea-ai/ade/adea/commit/6c5d555aa5a2d862090ad6f38128a0f2e6e32532))
* **dev-view:** cut quick-open ranking allocations and preview copies ([7fad197](https://gitlab.com/adea-ai/ade/adea/commit/7fad197095cbe47aa77f20975b68fb384639e500))
* **dev-view:** group sleep planner runs once per snapshot ([4ca65c0](https://gitlab.com/adea-ai/ade/adea/commit/4ca65c01e3ec8d0dd4d92a8c6cd56c8cdf276f9a))
* **dev-view:** index sidebar terminals and project folders ([454cfd2](https://gitlab.com/adea-ai/ade/adea/commit/454cfd263feaacbb78ebcab87b461d2d3e33d101))
* **dev-view:** keep editor gutter recompute cheap on large diffs ([9cb8238](https://gitlab.com/adea-ai/ade/adea/commit/9cb82383dc95f551338e6692d57505dde50be516))
* **dev-view:** keep transcript rail rows stable while streaming ([a4ddd22](https://gitlab.com/adea-ai/ade/adea/commit/a4ddd2228735fd87eaa969c09006bae3b4ae75ec))
* **dev-view:** pause hidden and idle diagnostics and action polls ([4d2ace8](https://gitlab.com/adea-ai/ade/adea/commit/4d2ace84d2f4aa530d2ee0a4845c975c2316d90d))
* **dev-view:** pause hidden display timers and catch up on show ([1263f83](https://gitlab.com/adea-ai/ade/adea/commit/1263f83c97d0db3d0991882698eb0d252e30e826))
* **dev-view:** reuse incremental chat frame projections ([10c78ff](https://gitlab.com/adea-ai/ade/adea/commit/10c78ff0b1e5296ee5f7dcad271ecc350a16219f))
* **dev-view:** scan file bytes without per-byte iterators ([ca99cb3](https://gitlab.com/adea-ai/ade/adea/commit/ca99cb3c585ef9b0d2040035c08638442194f0e6))
* **dev-view:** send compact diff render payloads and compare structurally ([1175358](https://gitlab.com/adea-ai/ade/adea/commit/117535888858cc9b67157f5d3d8eb72750692dd9))
* **dev-view:** share peer worktree watch polls across subscribers ([79e9365](https://gitlab.com/adea-ai/ade/adea/commit/79e93650683e0f36580435f90d55f1fd9de8700b))
* **web:** batch SSE cursor signing and page framing ([f56b637](https://gitlab.com/adea-ai/ade/adea/commit/f56b63709401b4782852402985eb0a5219b6aef0))
* **web:** combine cookie event-stream reauth reads ([8f718b5](https://gitlab.com/adea-ai/ade/adea/commit/8f718b5e1ea7ae7d6fc470ae00aa056e909a6acd))
* **web:** defer offline warmup until idle ([f2c3c63](https://gitlab.com/adea-ai/ade/adea/commit/f2c3c63b10dbc2c8cc052905fa82f91924b1a52e))
* **web:** load small shared pieces together, so the desktop build is under its file limit ([fb6366a](https://gitlab.com/adea-ai/ade/adea/commit/fb6366ab09444a3fc7d3c60848da3bfd4561f1d1))
* **web:** load the icons of the terminal and side panes together ([b3fb481](https://gitlab.com/adea-ai/ade/adea/commit/b3fb481feaccb738b1a7dc79fffd0a1458dd4e5c))
* **web:** resolve external agent bearer and reply claim in one read ([746a350](https://gitlab.com/adea-ai/ade/adea/commit/746a350b6d9831d76b0619c3a5a21b69356ac9ce))
* **web:** reuse offline IndexedDB connection ([f7fee06](https://gitlab.com/adea-ai/ade/adea/commit/f7fee06c7a2314f257ed95a65b8a9269139447e7))
* **web:** reuse verified relay keyring on lead-turn polls ([5d3d76a](https://gitlab.com/adea-ai/ade/adea/commit/5d3d76a62f1a6a58ff902a9e2e23e291d7920b86))
* **workspace-nav:** stabilize tree rows and scope selection updates ([aa4d263](https://gitlab.com/adea-ai/ade/adea/commit/aa4d263ebacd31ff55c55af320cba6ec791e1318))
* **workspace-ui:** avoid refolding agent mentions on each keystroke ([6ae7167](https://gitlab.com/adea-ai/ade/adea/commit/6ae7167d8ec59fd63fdf1dfe413c0b39f9a6031a))
* **workspace-ui:** bound retained roam draft state ([7f4f299](https://gitlab.com/adea-ai/ade/adea/commit/7f4f2996f12cc1ef942c4f7c4f74c10675f69e70))
* **workspace-ui:** cache task overview filtering and stable poll projection ([f7e19e6](https://gitlab.com/adea-ai/ade/adea/commit/f7e19e6d1b91a3796a2cc6bb81b8192a1ce1700f))
* **workspace-ui:** lazy-load ChatHistoryRail and register entry point ([637dcf8](https://gitlab.com/adea-ai/ade/adea/commit/637dcf89fafd86dcc71c15200b4e966b17c98881))
* **workspace-ui:** lazy-load the thread panel with the chat history rail ([41c54c1](https://gitlab.com/adea-ai/ade/adea/commit/41c54c119dbba90bbbfbac0972bee6a9664c53f0))
* **workspace-ui:** pause hidden and idle display clocks ([3a381dc](https://gitlab.com/adea-ai/ade/adea/commit/3a381dcaef41437a29df6de939bc53ef5ff65114))
* **workspace-ui:** pause hidden and idle runtime-node and stale-clock timers ([f25d52f](https://gitlab.com/adea-ai/ade/adea/commit/f25d52ff4a1e20f4d221ad63694377308fa638e3))
* **workspace-ui:** pause hidden lead turn status polling ([4eb3d12](https://gitlab.com/adea-ai/ade/adea/commit/4eb3d12114415ed00f4fa6f923208fb7f8879e8e))
* **workspace-ui:** reuse sidebar read-state projections and keyed session rows ([b14b836](https://gitlab.com/adea-ai/ade/adea/commit/b14b836ec8e94537c287e4c820db0c1f1ee69eb9))


### Documentation

* clarify desktop Alpha and mobile Developer Preview ([9051044](https://gitlab.com/adea-ai/ade/adea/commit/905104436f1ee45ce6c72fd8f41d8bb43a7bd797))
* say desktop is in Alpha and mobile in Developer Preview ([dcb67a9](https://gitlab.com/adea-ai/ade/adea/commit/dcb67a917f69a60f3b18b95c648de1ac0dba6c8c))


### Tests

* bring four checks up to date with shared agent files and the event stream read ([d8659c9](https://gitlab.com/adea-ai/ade/adea/commit/d8659c9d6325d8e83fdc90f6ba0d58dee019b598))
* cover the three files that fail the unit coverage check ([fcd784c](https://gitlab.com/adea-ai/ade/adea/commit/fcd784c87fad6923f9a08d4f5efceb0e03cfc73f))
* **desktop:** follow the sign-out block that applies Roam ([3181338](https://gitlab.com/adea-ai/ade/adea/commit/31813381e4c17cfd9e03348449784316350c8ea7))
* **desktop:** isolate Omarchy opacity fixture ([aff093c](https://gitlab.com/adea-ai/ade/adea/commit/aff093ca2ca6dc0f8ec7d3c30913c5963c9b3ec7))
* **dev-view:** tell the terminal pane's reads from the sidebar's ([0302f71](https://gitlab.com/adea-ai/ade/adea/commit/0302f71909b1843fb59f6ef4f2f590adfa93d622))
* **release:** expect the user scope in the rendered WinGet installer ([aff0496](https://gitlab.com/adea-ai/ade/adea/commit/aff0496b4a5558d629e0a6407866fa2dbba62246))
* **release:** run Setup by hand over an open Adea in the Windows check ([194fb8e](https://gitlab.com/adea-ai/ade/adea/commit/194fb8efcb14fbb3739ec81cca1c09c92bb6d30d))
* **web:** keep the answers before the workspace list drops them ([9a5a27c](https://gitlab.com/adea-ai/ade/adea/commit/9a5a27c4af4e5b64c3b7cfc3445926b322472bf8))
* **web:** name an owner for the external agent relay ([57be8e7](https://gitlab.com/adea-ai/ade/adea/commit/57be8e734d42e739b43e4c87532c62cc1a813d0f))
* **web:** send a valid file in the member reach check of agent file uploads ([1fd4ed1](https://gitlab.com/adea-ai/ade/adea/commit/1fd4ed1bfc5b14d8cac4096fb92c3a7d4444a160))
* **web:** wait for the second tab to read the unsent messages ([941af9e](https://gitlab.com/adea-ai/ade/adea/commit/941af9e1d23eea320b83e709460115698769ad41))


### CI

* **mobile:** build an Octy test app for Android with each release ([8a2a72e](https://gitlab.com/adea-ai/ade/adea/commit/8a2a72e018e898f580ebb6af8d0d326c26b7c27f))
* run main's own pipeline while a request from main is open ([064955b](https://gitlab.com/adea-ai/ade/adea/commit/064955bf46725a79722ecab5ef2f10896eb75d1b))
* **web:** make octy.ink follow main, database changes first ([e53e2d9](https://gitlab.com/adea-ai/ade/adea/commit/e53e2d957443eefe9f2a959dc117d9a4fd2a5b3e))


### Maintenance

* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.1 ([ca7dd5c](https://gitlab.com/adea-ai/ade/adea/commit/ca7dd5cb51054e5ab6edef34f29fcc133563105d))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.22.2 ([1358ad1](https://gitlab.com/adea-ai/ade/adea/commit/1358ad105995718bd8ddbc9b7543bfb312d1901c))
* **deps:** update dependency adea-ai/ade/control-plane to v10.35.0 ([ea0583a](https://gitlab.com/adea-ai/ade/adea/commit/ea0583a8b5126c134b0823014637e435eb56dd4f))
* **deps:** update dependency adea-ai/ade/control-plane to v10.35.1 ([a83e938](https://gitlab.com/adea-ai/ade/adea/commit/a83e9386eb70ea1bb6e51aebed4e48aeb324e721))
* **desktop:** clean up timer and resource leaks ([e82ce2b](https://gitlab.com/adea-ai/ade/adea/commit/e82ce2b79692792e8bbd10b8f7e2ee431c167303))
* **renovate:** let the Pi host update merge once its checks pass ([c75d5ee](https://gitlab.com/adea-ai/ade/adea/commit/c75d5ee0ac8688460e9dbd71cea6f29231272509))

## [0.175.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.174.0...v0.175.0) (2026-12-29)


### Features

* **automations:** delete one of your own automations ([1dafb45](https://gitlab.com/adea-ai/ade/adea/commit/1dafb45e2cee5d9321bcde0e952e0dc7119d7bf5)), refs [#529](https://gitlab.com/adea-ai/ade/adea/issues/529)
* **chat:** draw an agent's steps as quiet, closed lines ([5dc9c04](https://gitlab.com/adea-ai/ade/adea/commit/5dc9c047838868cb74b7d1cfdfe3dbe83d896c31))
* **chat:** show Pi Roam chats in Conversations ([86fb3fb](https://gitlab.com/adea-ai/ade/adea/commit/86fb3fb6f70e27c8187d9c92371ee1ffd9c04248))
* **chat:** show the same busy indicator while any agent answers ([d8ca0d2](https://gitlab.com/adea-ai/ade/adea/commit/d8ca0d2d702df17b4d6fe2e3c8558921db8a7b2d))
* **desktop:** ask in the chat before a tool runs that the workspace pays for ([7136b36](https://gitlab.com/adea-ai/ade/adea/commit/7136b364b02196c21ec0ec638a3bb087e512ce53))
* **desktop:** run the person's tools on the computer from inside a Flatpak ([356250c](https://gitlab.com/adea-ai/ade/adea/commit/356250ce7fee36f3edfee20fc06fe44757e4fba7))
* **external-agents:** keep the connection key at hand, and guide the dot's setup ([750a626](https://gitlab.com/adea-ai/ade/adea/commit/750a6260523f76d43cecde2c24899c8d9f544288))
* **external-agents:** show linked bots under their own icon and name ([a42d23c](https://gitlab.com/adea-ai/ade/adea/commit/a42d23c4b41445829730365e3b78571f70859bde))
* **home:** put the agent setup card below the widgets, two columns wide ([b6cfe93](https://gitlab.com/adea-ai/ade/adea/commit/b6cfe939257090f5595203c1265f83a74180838c))
* **octy:** add the widget and work in progress to the phone apps ([406dd38](https://gitlab.com/adea-ai/ade/adea/commit/406dd387a788b44e57c37a4f9c22fe7c967181cc))
* **release:** build the Flatpak with access to the computer ([6a3c019](https://gitlab.com/adea-ai/ade/adea/commit/6a3c0192eac25ac0764c1fe81104ce6f371210a3))
* **settings:** add Appearance group with Top bar customization ([56881ef](https://gitlab.com/adea-ai/ade/adea/commit/56881ef1bcc1d7f2a02abf8150a1ea0c79430c89))
* **settings:** make provider settings clearer ([6f8760a](https://gitlab.com/adea-ai/ade/adea/commit/6f8760a31c3b5c4c87fbd4963a03c60453821972))
* **settings:** one editable name for the account, used everywhere ([9869f03](https://gitlab.com/adea-ai/ade/adea/commit/9869f03025275a848ce83b41ac5991e47db21da0))
* **settings:** show Grok Build's usage limits in place of Cursor's ([79697f1](https://gitlab.com/adea-ai/ade/adea/commit/79697f176e61afc936792eed9d0442e804fe6052))
* **settings:** show section groups as dropdowns in narrow windows ([6033a8f](https://gitlab.com/adea-ai/ade/adea/commit/6033a8fd7b4d2e2781288d1f2feeb48cd3a1f67c))
* **settings:** show the signed-in email in account settings ([ac42851](https://gitlab.com/adea-ai/ade/adea/commit/ac42851ea1516f50050a7bb16f4f7dbe62cdbba2))


### Bug Fixes

* **auth:** email the owner when a sign-up uses a taken address ([ee9afbb](https://gitlab.com/adea-ai/ade/adea/commit/ee9afbb4c44b7e003be99cc377aef9f4029a7686))
* **chat:** keep reconnect gap notice transient ([48049d0](https://gitlab.com/adea-ai/ade/adea/commit/48049d0f74a575725b615757c2c0c954dee22185))
* **chat:** keep the time under your own message at its right edge ([08cdaa2](https://gitlab.com/adea-ai/ade/adea/commit/08cdaa2f7387c34cbebd64cc29384d94f36edf77))
* **chat:** show a command's expected exit code as an ordinary step ([3100685](https://gitlab.com/adea-ai/ade/adea/commit/3100685ec549b3740062f49d51b5bf7137b091a3))
* **ci:** adopt hosted release toolchain lock ([f6a8a5b](https://gitlab.com/adea-ai/ade/adea/commit/f6a8a5b1456971155913f8099496e4830f95bc49))
* **ci:** coordinate shared Linux mise installs ([37595ed](https://gitlab.com/adea-ai/ade/adea/commit/37595ed695ba8f1f446ed4a560e8c25d2a075414))
* **ci:** pin guarded Linux security scan bootstrap ([ba379d8](https://gitlab.com/adea-ai/ade/adea/commit/ba379d8eb1b9f16199edb5228bdc6c3b089fe431))
* **cli:** say what to do when a server can't take back an approved session ([8927917](https://gitlab.com/adea-ai/ade/adea/commit/89279172de9d5cb1855e212c1ba1125385aa1e43))
* **deps:** align Playwright 1.66.1 browser pins ([69aac71](https://gitlab.com/adea-ai/ade/adea/commit/69aac71b30f8b95307a69188c508e5b2622f187d))
* **deps:** coordinate sandbox runtime 0.0.84 patch ([18d894d](https://gitlab.com/adea-ai/ade/adea/commit/18d894dd4cb2b3c6c6dac489f4a7c93addccb93c))
* **deps:** keep explicit release age on patched UI SDK ([ba862f4](https://gitlab.com/adea-ai/ade/adea/commit/ba862f4aa765d37ae4d9d3ac2ced7af6c462ae3b))
* **deps:** pin the published Pi host 10.34.2 ([8b1e273](https://gitlab.com/adea-ai/ade/adea/commit/8b1e273da7f85a3b5bca684da671d38eb0c3117a))
* **deps:** reconcile UI 0.183.54 with framework bump ([4b0c378](https://gitlab.com/adea-ai/ade/adea/commit/4b0c37899e207de5f1ec40b5dfae46d3a1b36168))
* **deps:** replay compatible external updates on current main ([24c1b71](https://gitlab.com/adea-ai/ade/adea/commit/24c1b711a0e4ab0c1c84216bfee7c3b2badd08d3))
* **deps:** update adea-ai design system ([169a3c4](https://gitlab.com/adea-ai/ade/adea/commit/169a3c42946b975970cc3501ad2144001296a580))
* **deps:** update App Framework to 0.85.0 and release tools to 0.22.0 ([64feea1](https://gitlab.com/adea-ai/ade/adea/commit/64feea131ec32bc52c6b51d68bb718e67a8e17af))
* **deps:** update dependency @adea-ai/ui to v0.185.1 ([772f306](https://gitlab.com/adea-ai/ade/adea/commit/772f306304d9df4808739df55af436235d674613))
* **deps:** update external non-major dependencies ([aa17976](https://gitlab.com/adea-ai/ade/adea/commit/aa1797675a3833dcae269e87ea024606e7148cb6))
* **desktop:** download Pi Roam at its first use, not when the window lists models ([8863ea6](https://gitlab.com/adea-ai/ade/adea/commit/8863ea6eae6d7d98c84ad4075d19149a16137421))
* **desktop:** keep errors off the window while Adea (Dev) updates ([9b56f68](https://gitlab.com/adea-ai/ade/adea/commit/9b56f689dde0257e5a2d94c603a69fcfb31991d3))
* **desktop:** keep image models with an OpenRouter key, and name them in Settings ([64d1bdd](https://gitlab.com/adea-ai/ade/adea/commit/64d1bdd426fa4a1d0ae024697ce9b6deb158eb85))
* **desktop:** keep keys whole in a Linux keyring without a password ([da9c9d7](https://gitlab.com/adea-ai/ade/adea/commit/da9c9d74a7a51ee1e9def35c034e38389cbea30b))
* **desktop:** let hover focus reach the page on Linux and keep Adea in front between its windows ([154395b](https://gitlab.com/adea-ai/ade/adea/commit/154395be8fc68af5ab0053252090238f7c9046a4))
* **desktop:** name the picked model in the preparation of a signed-in turn ([709d661](https://gitlab.com/adea-ai/ade/adea/commit/709d661947cc8f59668d34729bbc53f8b2b37b99))
* **desktop:** preserve Linux keyring values the encoder cannot emit ([35e40bb](https://gitlab.com/adea-ai/ade/adea/commit/35e40bb3dd0bb9392648ae6e6347d99325b1b7d2))
* **desktop:** signed-out projects and sessions follow the sign-in ([ce34169](https://gitlab.com/adea-ai/ade/adea/commit/ce34169d2891e33272da894b459b92e631181401))
* **desktop:** signing out opens the local workspace and keeps running agents in reach ([1978f8a](https://gitlab.com/adea-ai/ade/adea/commit/1978f8a3a6f47e1038ad846f6249b548d7c697fa))
* **dev-view:** paste clipboard text on Ctrl+V off macOS and keep raw 0x16 fallback ([aedf439](https://gitlab.com/adea-ai/ade/adea/commit/aedf439e3c29025443807774dd14b3c15e3f97af))
* **dev-view:** show and answer agents' questions wherever they are asked ([1363057](https://gitlab.com/adea-ai/ade/adea/commit/13630576132cd7b6c47e5d3a55916018ead76a41)), refs [#528](https://gitlab.com/adea-ai/ade/adea/issues/528)
* **dev:** make Dev sessions on another machine answer, stop and follow up from a phone ([d640c71](https://gitlab.com/adea-ai/ade/adea/commit/d640c71acce38948d257a625a672d4bc10570034))
* **external-agents:** give Grok Bot setup full Bot and manual steps ([7f1c75f](https://gitlab.com/adea-ai/ade/adea/commit/7f1c75f39705de8d70ee56d0c48dfea4ae558741))
* **external-agents:** support MCP 2.0 discovery and replies ([2702db2](https://gitlab.com/adea-ai/ade/adea/commit/2702db258e513acabb9d17211081c8c0558b810e))
* **lint:** stop when Bun is too old to have a linter ([b5bea12](https://gitlab.com/adea-ai/ade/adea/commit/b5bea12e66f98a95130bba15eeee52f80220d024))
* **octy:** keep names, navigation and the focused task in view with large text ([e4385d0](https://gitlab.com/adea-ai/ade/adea/commit/e4385d0f489c99b884afa9d1c4590c435a6d27fb))
* **octy:** show the whole status button and task the keyboard is on with large text ([5d729a5](https://gitlab.com/adea-ai/ade/adea/commit/5d729a5aef6aceda01b54cb2dc4c4ff483732a88))
* **release:** normalize cross-channel APT suite and support Podman in package-channel-proof ([b05e746](https://gitlab.com/adea-ai/ade/adea/commit/b05e746bd7f9d5f9a51d5d018cd89abf1af89d36))
* **release:** recover a finished installer build after the wait for it failed ([2a3ff8d](https://gitlab.com/adea-ai/ade/adea/commit/2a3ff8d943e36b9b6162836344a3bae5fced8cf3))
* **release:** wait out GitHub's rate limit while the installers build ([b1fb52e](https://gitlab.com/adea-ai/ade/adea/commit/b1fb52ea9221ab2b7053457877f45e08536417f9))
* run a message that waited for an offline machine ([685d779](https://gitlab.com/adea-ai/ade/adea/commit/685d779ea81c8a8e674bd93ba7139200422d77ac))
* **settings:** open the Appearance panel from the narrow dropdowns ([d60bfb9](https://gitlab.com/adea-ai/ade/adea/commit/d60bfb944878e14a578846f02caa5589b9073332))
* **settings:** put Antigravity's Claude and GPT limits on a second line ([ea9e9be](https://gitlab.com/adea-ai/ade/adea/commit/ea9e9be516fd726d593596fca3bac34a691bdbb2))
* **settings:** tidy the Connect a provider dropdown ([1f49545](https://gitlab.com/adea-ai/ade/adea/commit/1f49545549893fdfe93e4736bcb0bfe5ad57a619))
* **toasts:** keep every error until it is closed ([8894777](https://gitlab.com/adea-ai/ade/adea/commit/8894777d721586cdb106ca7c8419223aaa7cb448))
* **web:** list the Roam spending routes under the owner they have ([2651279](https://gitlab.com/adea-ai/ade/adea/commit/265127933538a1f769bf7bda14af8d0d513a078b))
* **web:** open a conversation on Octy once it knows who answers in it ([07a82f2](https://gitlab.com/adea-ai/ade/adea/commit/07a82f282de56ecf3f5f5b97ad26f8558abbd9e6))
* **web:** slow the per-conversation sweep of older desktop apps ([fc57e95](https://gitlab.com/adea-ai/ade/adea/commit/fc57e956ab16993bd47b6c35cac58bec80cdef39))
* **web:** stop fetching older history when Chat closes ([99ee032](https://gitlab.com/adea-ai/ade/adea/commit/99ee032487e4d02422c63f66b03c044b8d17487c))
* **workspace-ui:** give shared avatar fixtures a browser origin ([f0fd198](https://gitlab.com/adea-ai/ade/adea/commit/f0fd19831021f31921d4a2599150519880b6097e))


### Performance

* **desktop:** skip redundant static preload hints ([8590b81](https://gitlab.com/adea-ai/ade/adea/commit/8590b81b9fd2914f428673b978984918970a9445))
* **dev-runtime:** write the operation map as a compact table ([2324b64](https://gitlab.com/adea-ai/ade/adea/commit/2324b644fb79881dfd42de5e8fb680b23deb1e44))
* **roam:** unpack Pi Roam in parts on Windows and show how far it is ([afad856](https://gitlab.com/adea-ai/ade/adea/commit/afad8564393ddc46315df0a251dfa72414f4545e))


### Documentation

* **security:** review the design for self-managed Git hosts ([6459dab](https://gitlab.com/adea-ai/ade/adea/commit/6459dab4655d70ef7e4746cb6ed3d43c05fbdcc8))


### Tests

* **db:** isolate inbox plans without table maintenance privileges ([1cb8dff](https://gitlab.com/adea-ai/ade/adea/commit/1cb8dff97abf132312ec07d1f6f4071e21a2bd0c))
* **desktop:** check that a first start makes no network request ([0e351ec](https://gitlab.com/adea-ai/ade/adea/commit/0e351ec16b6b79f42291673070fda1fe0eeee688))
* **desktop:** keep a replaced folder's inode from being reused ([36ff3e8](https://gitlab.com/adea-ai/ade/adea/commit/36ff3e83d8f796bf9ea191403c0b536f9c5e9453))
* **dev-view:** register only the sign-out test for the build at hand ([ebae6d1](https://gitlab.com/adea-ai/ade/adea/commit/ebae6d1d6c689e52ca50803f471a721273c87eeb))
* **dev:** verify pane persistence through real resize ([5ddb1b0](https://gitlab.com/adea-ai/ade/adea/commit/5ddb1b0dfa8049fa50da67c19fc4dc7c512f3082))
* **e2e:** retake the pictures and follow the merged chat and settings changes ([3034631](https://gitlab.com/adea-ai/ade/adea/commit/303463102cdd91b85eb22ef9a74c972137333d9b))
* repair the three checks the nightly found stale ([5ab0af8](https://gitlab.com/adea-ai/ade/adea/commit/5ab0af822ccf9387bcb2da107124c8080df927d4))
* **sidebar:** cover machine-local conversations in the shared section ([3bc1589](https://gitlab.com/adea-ai/ade/adea/commit/3bc158992f46fcf518bdf6e67f4a1e9da7cc1f0e))
* **web:** find lead model rows by name ([ae4bdad](https://gitlab.com/adea-ai/ade/adea/commit/ae4bdad1292056b042fa8690b9a92a2248307012))
* **web:** follow errors that stay until they are closed ([28c8844](https://gitlab.com/adea-ai/ade/adea/commit/28c88448f57f3157a74bb9ee8d5dd2684b93fb27))
* **web:** make approval status failure deterministic ([a2a3ec0](https://gitlab.com/adea-ai/ade/adea/commit/a2a3ec0d77ccd88b618380d664f05537bb738ab5))
* **web:** model empty carried projects in auth rotation fixture ([8a0deec](https://gitlab.com/adea-ai/ade/adea/commit/8a0deec998689c1071ebe389360644a1954a3b7e))
* **web:** retake the conversation pictures ([45d6ec4](https://gitlab.com/adea-ai/ade/adea/commit/45d6ec405677d601321cfd277377427bc182c1c6))


### CI

* build the Flatpak every day on a GitHub-hosted machine ([1e705dd](https://gitlab.com/adea-ai/ade/adea/commit/1e705ddb2fa58bfeb9d5527c3b2eb234d2818079))
* **release:** use the release helper with one proposal writer and version guards ([d99a4c7](https://gitlab.com/adea-ai/ade/adea/commit/d99a4c7e8a4cf746e9abdbbe3f08e75764b85405))


### Maintenance

* **db:** remove the unused retention periods ([eda9479](https://gitlab.com/adea-ai/ade/adea/commit/eda94795b67e4a93f228c4772c13b62f4c4f00ab))
* **deps:** say when the @ui-sdk/core patch can go ([4b39ff6](https://gitlab.com/adea-ai/ade/adea/commit/4b39ff6be5bff435255540b611b842274718e9a2))
* **deps:** update @adea-ai/ui to 0.185.0 ([dcb6167](https://gitlab.com/adea-ai/ade/adea/commit/dcb6167af0814a8cb57b38661262859289419fe7))
* **external-agents:** tighten the Grok routine instruction prompt ([7517cdc](https://gitlab.com/adea-ai/ade/adea/commit/7517cdccae75e5a70e227158a1d43ea3772f3415))

## [0.174.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.173.4...v0.174.0) (2026-12-28)


### Features

* **desktop:** run every agent in Pi Roam only ([3ad38b7](https://gitlab.com/adea-ai/ade/adea/commit/3ad38b7462874526339e1c903390008614bc4080))


### Bug Fixes

* **deps:** update adea-ai design system ([c521ebd](https://gitlab.com/adea-ai/ade/adea/commit/c521ebd5c2f9c209ee626093c98f1177a922d4a6))
* **deps:** update app-framework to 0.84.43 ([2545846](https://gitlab.com/adea-ai/ade/adea/commit/254584612c1c99e562e97a6d13a79c9073fd264e))
* **deps:** update dependency @adea-ai/ui to v0.183.50 ([27bf9ef](https://gitlab.com/adea-ai/ade/adea/commit/27bf9efade53f61f8c552d9632aea5efd9d91434))
* **deps:** update dependency ccusage to v20.1.4 ([06a188f](https://gitlab.com/adea-ai/ade/adea/commit/06a188f79ea49c17e8cbb8cf93b9878c5185b8e9))
* **deps:** update external non-major dependencies ([27c9e8b](https://gitlab.com/adea-ai/ade/adea/commit/27c9e8bde800bd83082c651ae6bfe0014293fde8))
* **desktop:** give Octy's Pi Roam chats the microphone and voice mode ([a5d1cfa](https://gitlab.com/adea-ai/ade/adea/commit/a5d1cfa69fe8daf9f5f154c40653faaeb0349afc))
* **desktop:** say when the keyring is missing, and leave no live link handler ([7bd7383](https://gitlab.com/adea-ai/ade/adea/commit/7bd7383e5bca7e8acc5e1178e1d19aceea0c5a32))


### Tests

* **web:** follow the addresses cf 1.2.0 asks for ([be52253](https://gitlab.com/adea-ai/ade/adea/commit/be52253a2465e9a5bb29e008d9cc4e0994722156))


### CI

* **release:** try a broken-off installer download up to five times ([e7b1dca](https://gitlab.com/adea-ai/ade/adea/commit/e7b1dca5f1e78d1369d3f1ddc0b262e733dbc9c5))

## [0.173.4](https://gitlab.com/adea-ai/ade/adea/compare/v0.173.3...v0.173.4) (2026-12-27)


### Bug Fixes

* **deps:** update adea-ai design system ([b63347d](https://gitlab.com/adea-ai/ade/adea/commit/b63347d42b72fdbf68f3f1a749e18cb026902b67))
* **deps:** update adea-ai design system ([450dce1](https://gitlab.com/adea-ai/ade/adea/commit/450dce1232878040e01f305a0fbfdcd40591e333))
* **deps:** update adea-ai design system ([b6d6078](https://gitlab.com/adea-ai/ade/adea/commit/b6d6078abf4cbe766d32091abcfe81fb4fe41803))
* **deps:** update dependency @adea-ai/ui to v0.183.41 ([b4c09c1](https://gitlab.com/adea-ai/ade/adea/commit/b4c09c1fd06552596907e507675d0ad30062e4cc))
* **desktop:** bundle the Pi host that works with paired devices on Windows ([6f411cb](https://gitlab.com/adea-ai/ade/adea/commit/6f411cb629f885ff816d2fb618dde215fd102d4c))
* **dev-view:** yield app-wide shortcuts from terminals and list Omarchy Ctrl+Space ([a1c3267](https://gitlab.com/adea-ai/ade/adea/commit/a1c3267d49456c2bbea456420e24233ac279cedd))
* **dev:** preserve damaged drafts and validate review ranges ([403df11](https://gitlab.com/adea-ai/ade/adea/commit/403df11237b2aa6601812e9b60d490c19359a147))
* **release:** allow verified manual exact-tag Stable promotion ([61dde0b](https://gitlab.com/adea-ai/ade/adea/commit/61dde0b05245bd64236a04d92aa95561c57525a6))
* **release:** bind hosted Adea updates to the reviewed Pi host pin ([bf6f845](https://gitlab.com/adea-ai/ade/adea/commit/bf6f84586c412186dc7b00690750f9a1ae93cb8c))
* **release:** install and update Adea on Intel Macs and ARM64 Linux ([4f270d7](https://gitlab.com/adea-ai/ade/adea/commit/4f270d7d7c6331cb1642764d78e76421b0cf3e28))
* **release:** read coordinator evidence with its own read-only token ([50ddcff](https://gitlab.com/adea-ai/ade/adea/commit/50ddcff938a8eca4c119087ebb7f73347f00a817))
* **release:** retain publisher receipts and identify failed evidence reads ([87d7d11](https://gitlab.com/adea-ai/ade/adea/commit/87d7d11c643c5567211f15d220b18c453c2da503))


### Performance

* **app-sdk:** skip ordinary declaration text when scoping stylesheets ([08f02c4](https://gitlab.com/adea-ai/ade/adea/commit/08f02c4c92398f1fa3f6f09cc74f55871e3ffba6))
* **checks:** scan declaration sources once per package ([c525474](https://gitlab.com/adea-ai/ade/adea/commit/c525474b931879522bc51bfbfd8fdbb689ffc551))
* **dev-view:** encode terminal styles directly without a cache ([5cf9764](https://gitlab.com/adea-ai/ade/adea/commit/5cf9764fe850024dde7cca0f42456f8191d57329))
* **dev-view:** pair split diff rows without temporary change lists ([bd5c69f](https://gitlab.com/adea-ai/ade/adea/commit/bd5c69ffdd94e69eadaca77c1f2ac49fe6ef6a04))
* **dev-view:** reduce source control text rendering and check summary work ([cc56262](https://gitlab.com/adea-ai/ade/adea/commit/cc562620c0630875c033a22e522d6d2a509fff5f))
* **dev-view:** reuse decoded static icons ([fb9215d](https://gitlab.com/adea-ai/ade/adea/commit/fb9215d2779cf756ebd22b807586a0e52be2a5d1))
* **dev-view:** reuse usage chart date formats and append grouped report rows ([a9e2c07](https://gitlab.com/adea-ai/ade/adea/commit/a9e2c070a30b9fefbbb3f64091c38593eb389dad))
* **dev-view:** scan literal Markdown runs before matching inline syntax ([373dacd](https://gitlab.com/adea-ai/ade/adea/commit/373dacd6e96e8ca3faaebb8a19e6af1960156f51))
* **dev:** avoid sorting ordered history windows ([a4143f5](https://gitlab.com/adea-ai/ade/adea/commit/a4143f503fdeac05835dbefbb1a1bf28b40fc1ec))
* **files:** flatten visible rows directly and skip gaps in local path scoring ([d407215](https://gitlab.com/adea-ai/ade/adea/commit/d4072156f7d6befc29543fcc71e1922eb73cefc6))
* **home:** align usage credits without repeatedly scanning subscriptions ([6a49811](https://gitlab.com/adea-ai/ade/adea/commit/6a49811a879d7e5106e5f66cacef7e825c9a50c0))
* **library:** assemble ordered and enabled apps in one pass over preferences ([e49bd2b](https://gitlab.com/adea-ai/ade/adea/commit/e49bd2baf7278dc22deeaa388e4004357359d4c8))
* **test:** scan release headings without matching every prose line ([d98a8d4](https://gitlab.com/adea-ai/ade/adea/commit/d98a8d44efd6b2282f49928014dd734ebc582cc7))
* **workspace:** reuse static display data and catalog projections ([61cf995](https://gitlab.com/adea-ai/ade/adea/commit/61cf9955cd2cbdfbee0de565fa7f50d137f7b282))
* **workspace:** share App Library filter results across tiles ([fb759d3](https://gitlab.com/adea-ai/ade/adea/commit/fb759d3b233b6899ce2ce57846bd04dfa99f7ae1))


### Documentation

* **desktop:** require an available predecessor for profile qualification ([cf739f0](https://gitlab.com/adea-ai/ade/adea/commit/cf739f013b101e34935a1f6f50aa1146ca9bcbcf))


### Tests

* **chat:** refresh verified Linux rail captures ([f01c4e7](https://gitlab.com/adea-ai/ade/adea/commit/f01c4e71664055ab25b29bdfeddabfb2dba697b0))
* cover display edge cases and local CLI help consistency ([5334fd8](https://gitlab.com/adea-ai/ade/adea/commit/5334fd8c59b211cfbdc4a5ecb978b4a64e37e985))
* **web:** retake the workspace pictures without the search keycap row ([0bfd143](https://gitlab.com/adea-ai/ade/adea/commit/0bfd14355612e95788d5a7a51d13e6a9a03f8f7f))


### Maintenance

* **deps:** adopt release tools 0.21.9 for desktop upgrade discovery ([1cc2a1a](https://gitlab.com/adea-ai/ade/adea/commit/1cc2a1acc46ca1b9277175973dbc638000c7e4b1))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.21.8 ([d81a610](https://gitlab.com/adea-ai/ade/adea/commit/d81a610090a95a6ec6533583601f7ce1423eaabb))
* **deps:** update dependency adea-ai/ade/control-plane to v10.32.30 ([f465e36](https://gitlab.com/adea-ai/ade/adea/commit/f465e365d70f7d79376c84f1f46df3dad6e0dd95))

## [0.173.3](https://gitlab.com/adea-ai/ade/adea/compare/v0.173.2...v0.173.3) (2026-12-27)


### Bug Fixes

* **release:** check the installer steps the workflow really has ([98a8d17](https://gitlab.com/adea-ai/ade/adea/commit/98a8d1749fbee0c513afe822466b6a2bf9d85209))
* **release:** require platform-specific hosted build evidence ([4d67905](https://gitlab.com/adea-ai/ade/adea/commit/4d6790557967e3aad963f578362c1a614bad535f))


### Tests

* **install:** cover incomplete server metadata and unavailable Windows channels ([8fe2f77](https://gitlab.com/adea-ai/ade/adea/commit/8fe2f771e7df5e183b6c5480a0fa6e34a6be8c13))
* **tasks:** count waiting reads across the sidebar lifecycle ([b67ac7c](https://gitlab.com/adea-ai/ade/adea/commit/b67ac7cd0afee3a440bc9668daa8650fa60d4c4c))
* **web:** wait for an unsent message to be handed over ([f9d4062](https://gitlab.com/adea-ai/ade/adea/commit/f9d40622b85d5afd9d0fd34227c0cb3d9b365656))

## [0.173.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.173.1...v0.173.2) (2026-12-26)


### Bug Fixes

* **release:** unpack the Voice helpers of a Windows build ([c291903](https://gitlab.com/adea-ai/ade/adea/commit/c29190313632ba1f29df3e09f23e659aa682f5f9))


### Tests

* **desktop:** do not count timer ticks while a worktree is removed ([c8600c6](https://gitlab.com/adea-ai/ade/adea/commit/c8600c61ef33feb3acc84dbd3d81f45fb32d2ff5))

## [0.173.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.173.0...v0.173.1) (2026-12-26)


### Bug Fixes

* **chat:** a conversation read elsewhere no longer stays unread ([562a6e9](https://gitlab.com/adea-ai/ade/adea/commit/562a6e93395541f04d4a129459a59f59063d3bcb))
* **e2e:** build the background work page with the app's stylesheet sources ([e692e65](https://gitlab.com/adea-ai/ade/adea/commit/e692e6526a5381b22af70b058faa7709db2670ad))

## [0.173.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.172.1...v0.173.0) (2026-12-26)


### Features

* **desktop:** agents in Pi Roam work on the workspace's computers ([9e24ce3](https://gitlab.com/adea-ai/ade/adea/commit/9e24ce3b2dd570ce4de263b9fbd841013d7a793b))
* **desktop:** run chats, groups and subagents in Pi Roam ([1f547e9](https://gitlab.com/adea-ai/ade/adea/commit/1f547e94f34f7b380fc8cedab8de9a6811eda2a6))
* **desktop:** turn Pi Roam on by default for this computer's own chats ([a6c0dc1](https://gitlab.com/adea-ai/ade/adea/commit/a6c0dc1dcb3e8f2180762e16b4b3a3ed938c1afc))


### Bug Fixes

* **automations:** let webhooks be turned on in the app ([44af271](https://gitlab.com/adea-ai/ade/adea/commit/44af271c15001608cb1d9384315c9c0a61e50e66))
* **deps:** update adea-ai design system ([cd3df4c](https://gitlab.com/adea-ai/ade/adea/commit/cd3df4c88d7f0263356d9902f783f3c686b2c788))
* **deps:** update adea-ai design system ([eaf2bcc](https://gitlab.com/adea-ai/ade/adea/commit/eaf2bcc14a49b85c9a08633e367d88380bdf3c60))
* **deps:** update adea-ai design system ([4cae82a](https://gitlab.com/adea-ai/ade/adea/commit/4cae82aa1cccdc1df89179f0843b8dbae49b9eb6))
* **deps:** update dependency @adea-ai/ui to v0.183.20 ([26afd89](https://gitlab.com/adea-ai/ade/adea/commit/26afd8987561cd6e54c6b55a6bc74630c4e5f79f))
* **deps:** update dependency @adea-ai/ui to v0.183.22 ([228ae15](https://gitlab.com/adea-ai/ade/adea/commit/228ae158bb7f4e7290cfec7fecd7ceedd1c95540))
* **deps:** update dependency @adea-ai/ui to v0.183.33 ([fd33ae0](https://gitlab.com/adea-ai/ade/adea/commit/fd33ae0a6b2d0ed372a6947d7c3fc15aaa70241f))
* **desktop:** correct the live shell Retina icon and refresh stale sizes ([d477417](https://gitlab.com/adea-ai/ade/adea/commit/d477417e03552e4d05613c7a9bd1d89226e779c4))
* **desktop:** do not bring back the old folder of a moved project ([3b47e51](https://gitlab.com/adea-ai/ade/adea/commit/3b47e514a502987f33b4e21981f1885a5a22820b))
* **dev-view:** keep merge conflicts unstaged by Stage all with newer Git ([b98e63d](https://gitlab.com/adea-ai/ade/adea/commit/b98e63d5f0422ff04239955893158cca59a75400))
* **help:** open release notes on the official GitHub mirror ([a4e0c51](https://gitlab.com/adea-ai/ade/adea/commit/a4e0c5195a922914c2bec5bd90d7ffba1b04b5d2))
* **release:** align synthetic Debian and portable bundle layouts ([88da4ec](https://gitlab.com/adea-ai/ade/adea/commit/88da4ec8956db2e5a241b4986924b58653b2cf46))
* **release:** preserve feed directory links and clean failed proof staging ([72482b1](https://gitlab.com/adea-ai/ade/adea/commit/72482b1a617b2987c8371300a669dfb2d1f40bd0))
* **release:** verify Linux package ownership, upgrade and removal ([d263783](https://gitlab.com/adea-ai/ade/adea/commit/d263783cc4f27cab96c304d0376646651e6641ec))
* **release:** verify Windows upgrade cleanup and client coverage ([bd311c9](https://gitlab.com/adea-ai/ade/adea/commit/bd311c9b3ef37c7c53f71aa4daf8532c18d5a44d))
* **serve:** start again after a hard stop when an old process id is in use ([ce04d8e](https://gitlab.com/adea-ai/ade/adea/commit/ce04d8e6649d677a7ff4674e349de2a3bcd4c6ad))


### Performance

* **build:** resolve static imports once per bundle inspection ([0128c56](https://gitlab.com/adea-ai/ade/adea/commit/0128c5648e778e9a1b23e0ca6986b596418c5e9d))
* **cli:** avoid regex splits when parsing long options ([ca069a7](https://gitlab.com/adea-ai/ade/adea/commit/ca069a781066974b459c0612e5199c827d2b569a))
* **cli:** defer dev help imports and avoid redundant model scans ([c822fd3](https://gitlab.com/adea-ai/ade/adea/commit/c822fd33638a322eac8a4533fbd75765b992ba0b))
* **cli:** defer Roam runtime imports for local status and model lists ([e60792a](https://gitlab.com/adea-ai/ade/adea/commit/e60792a18a88f09476d6d14e96559f81b41f2086))
* **desktop:** keep the Vite build map outside the packaged client ([2b65f67](https://gitlab.com/adea-ai/ade/adea/commit/2b65f67fbc5c52d8fd5ac1e09629f5c5019ba29a))
* **release:** bound local package staging memory and reproduce fixtures ([1cfc761](https://gitlab.com/adea-ai/ade/adea/commit/1cfc76159fd4ca9c5de0eed274b223cd2c8b6aac))
* **tasks:** avoid repeated scope filtering and timestamp parsing ([8ba98c4](https://gitlab.com/adea-ai/ade/adea/commit/8ba98c444fb1503f64cc402390004351eedfad4d))
* **web:** compress the terminal symbol font with WOFF2 ([c9f01dc](https://gitlab.com/adea-ai/ade/adea/commit/c9f01dc6a12a5d553a512a1410f08b82e0cde543))
* **workspace-ui:** format day dividers only for mounted transcript rows ([1e342fb](https://gitlab.com/adea-ai/ade/adea/commit/1e342fb68d3b4e2cca0b82b90cdf804faddbdd2f))


### Tests

* accept both outcomes of an older Pi host, and wait for a returned message ([a862c17](https://gitlab.com/adea-ai/ade/adea/commit/a862c177ae9580bde85199fddc8cb13b14638422))
* **app-sdk:** find the app under test by its id ([26f306a](https://gitlab.com/adea-ai/ade/adea/commit/26f306ab2c5da0920a5b17bcd91b70df86f96ca3))
* **cli:** cover output precedence and shutdown polling cleanup ([bbd5a64](https://gitlab.com/adea-ai/ade/adea/commit/bbd5a64e5a375ad45916bff505d72f6998d71476))
* **desktop:** cover writing the preloads into the built client ([1952f80](https://gitlab.com/adea-ai/ade/adea/commit/1952f803472302e1b8749be98fcc21fcf05cb9c3))
* **desktop:** register the 100,000-file case only where it runs ([04d448b](https://gitlab.com/adea-ai/ade/adea/commit/04d448bf7fa72c79e55ba9561ea1620b0a9f6cad))
* **types:** cover repeated and overnight quiet hours ([c5602e2](https://gitlab.com/adea-ai/ade/adea/commit/c5602e23951e8417cddd72867779194f8cb80106))
* **web:** follow the Sync text and wait for the saved Dev layout ([87e3cc9](https://gitlab.com/adea-ai/ade/adea/commit/87e3cc9b466a56b577063ab89b2a8d82700ee199))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.32.8 ([4d9fc52](https://gitlab.com/adea-ai/ade/adea/commit/4d9fc527f8c5d56d26681074dd26962f6c17d287))

## [0.172.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.172.0...v0.172.1) (2026-12-26)


### Bug Fixes

* **deps:** update adea-ai design system ([7907319](https://gitlab.com/adea-ai/ade/adea/commit/7907319f3f993684b0a0bd1b44a50e7b8c25fbd5))
* **deps:** update dependency @adea-ai/ui to v0.183.18 ([d2c9e02](https://gitlab.com/adea-ai/ade/adea/commit/d2c9e020c4e4dd22d2cebecb31c154b2aaa76a28))
* **desktop:** link to installer releases and align runtime documentation ([7e0f71c](https://gitlab.com/adea-ai/ade/adea/commit/7e0f71cddba8e4d9879edec55421277289f65ec5))
* **release:** bound publication evidence readback ([7b6c896](https://gitlab.com/adea-ai/ade/adea/commit/7b6c8969b6e86dea0e2c988d823de3261246395a))
* **release:** include Intel Mac and ARM64 Linux in the installer plan ([d091a4f](https://gitlab.com/adea-ai/ade/adea/commit/d091a4f2c1c2662cae0a59667c30fd229c1b4f2a))
* **release:** keep package agreement flags off WinGet uninstall ([0d1f1d2](https://gitlab.com/adea-ai/ade/adea/commit/0d1f1d29408e27311d7748b67f97ccc3897246e7))
* **release:** qualify Windows channels from the public Setup EXE ([8cc1c0f](https://gitlab.com/adea-ai/ade/adea/commit/8cc1c0f09dffcf6e8ef68ac0654fc721bbfd28ea))


### Performance

* **desktop:** release dismissed toasts and shrink lazy icon catalogs ([bff3f21](https://gitlab.com/adea-ai/ade/adea/commit/bff3f21681781a9c4cfb49dfa1daa59a4588d509))


### Documentation

* **agents:** sync environment version control guidance ([e90f0f2](https://gitlab.com/adea-ai/ade/adea/commit/e90f0f20c24aeb0e969cbee0870dc03d7c387b64))


### Maintenance

* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.21.4 ([075f07b](https://gitlab.com/adea-ai/ade/adea/commit/075f07bd387fff269ee65651c415a9198922032f))

## [0.172.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.171.0...v0.172.0) (2026-12-26)


### Features

* **auth:** answer a lost session refresh again for the device that asked ([9269560](https://gitlab.com/adea-ai/ade/adea/commit/92695607f7cef1faebb36e8c5934967e0669398f))
* **cli:** run Pi Roam chats under adea serve for paired machines ([b33b114](https://gitlab.com/adea-ai/ade/adea/commit/b33b11461a33616fcf7d5156f81f3dead30f705d))
* **desktop:** answer Telegram, Slack and Discord in Pi Roam, behind roamTurns ([1da35ed](https://gitlab.com/adea-ai/ade/adea/commit/1da35ed3c0ca0ecc0bfc4a60ca5997547183b9ae))
* **desktop:** choose what cloud sync copies and drop the shared folder ([8bbec36](https://gitlab.com/adea-ai/ade/adea/commit/8bbec36ba36e0c3f6c75ceee4a523492c07d4647))
* **desktop:** delete the synced copy from ADEA's servers ([8ea3c13](https://gitlab.com/adea-ai/ade/adea/commit/8ea3c13cec1caf43c82f21590b7353805ac301f0))
* **desktop:** let the Pi host leave its engine off, unused by default ([8ad9797](https://gitlab.com/adea-ai/ade/adea/commit/8ad97975992f84656330ebc393360b05073b2372))
* **desktop:** offer paired machines' Pi Roam to agents, groups included ([9e7671e](https://gitlab.com/adea-ai/ade/adea/commit/9e7671e1fa75b4f0e14982cb70604169ae8f4ce7))
* **desktop:** order, shared context and stopping for groups on Pi Roam ([2525323](https://gitlab.com/adea-ai/ade/adea/commit/25253238bcc0969818b4c06a85d69bb366bde878))
* **desktop:** run a signed-in group's turns in Pi Roam, behind roamTurns ([0d7962e](https://gitlab.com/adea-ai/ade/adea/commit/0d7962e5dbc4965b824be1ccee1c5bb0a57a8c12))
* **desktop:** run agent turns in Pi Roam behind an off setting ([9bfe0bb](https://gitlab.com/adea-ai/ade/adea/commit/9bfe0bb91df79fc1d9ef7e6ea98aabcc9768045e))
* **desktop:** run an agent's turns in a paired machine's Pi Roam ([10a99a8](https://gitlab.com/adea-ai/ade/adea/commit/10a99a81d45088770413f2a8ae7338b753609c27))
* **desktop:** run groups with other people in Pi Roam, by agents that only answer ([f415e95](https://gitlab.com/adea-ai/ade/adea/commit/f415e952a32ac9a63f2e72746c15ae1a2185e88c))
* **desktop:** run the chats a workspace pays for in Pi Roam, behind roamTurns ([35cb332](https://gitlab.com/adea-ai/ade/adea/commit/35cb332ca776b2664d6f0d4a820ad4f957bf2b73))
* **desktop:** show who pays beside each model where a workspace pays ([ffb83d4](https://gitlab.com/adea-ai/ade/adea/commit/ffb83d435e11f6f39dfcf783f311f72c9d0f61c1))
* **dev-view:** work in folders inside a repository and folders without Git ([0cbc04c](https://gitlab.com/adea-ai/ade/adea/commit/0cbc04cecc288ca2ec745bf5057149673168a016)), refs [#524](https://gitlab.com/adea-ai/ade/adea/issues/524)
* **groups:** other agents of the workspace answer in signed-in groups ([01e90b0](https://gitlab.com/adea-ai/ade/adea/commit/01e90b014b56eba977f7e6725f504d5803e20b1c)), refs [#506](https://gitlab.com/adea-ai/ade/adea/issues/506)
* let group members ask agents on their own computers ([c3ddfd5](https://gitlab.com/adea-ai/ade/adea/commit/c3ddfd5a34578b9a82c54a66ce3c469d5e684f12)), refs [#503](https://gitlab.com/adea-ai/ade/adea/issues/503)
* **octy:** say why a turn failed, keep it through a host outage, and run Pi host 10.27.1 ([364e9d3](https://gitlab.com/adea-ai/ade/adea/commit/364e9d3443fe6d89a4a55e495528f4f105bfab84))
* **privacy:** seal the names stored before a workspace sealed them ([08ca91e](https://gitlab.com/adea-ai/ade/adea/commit/08ca91ea60dede79f635e81e736e8cc6aaf933b4))
* seal chat titles, task text and artifact file names ([0edfc31](https://gitlab.com/adea-ai/ade/adea/commit/0edfc31b97440435d116e0a8edcfced9847fde1a))


### Bug Fixes

* **a11y:** close the remaining gaps in the app ([4559377](https://gitlab.com/adea-ai/ade/adea/commit/455937733ecb51615f29a88f16e933dd3aaaa355))
* **a11y:** let the keyboard leave a control that changes the page on blur ([fe56655](https://gitlab.com/adea-ai/ade/adea/commit/fe5665550f18065adad24d87d18118c10feea899))
* agent questions, sandboxes, voice helpers and the last review sets ([06887ef](https://gitlab.com/adea-ai/ade/adea/commit/06887ef4e125119dcc7ce8cefa6af202c90c0719))
* Agent View, folder sync on a missing drive, and saved work ([be808aa](https://gitlab.com/adea-ai/ade/adea/commit/be808aa8a75feb12d06edcf15d242208d2461f1d)), refs [#510](https://gitlab.com/adea-ai/ade/adea/issues/510)
* **agent-view:** fix the leftover Agent View bugs ([0d59218](https://gitlab.com/adea-ai/ade/adea/commit/0d592184052c453f9a34ac0a2fd37ada820f1a77)), refs [#522](https://gitlab.com/adea-ai/ade/adea/issues/522)
* **app:** open the app again after the app commands change ([146e361](https://gitlab.com/adea-ai/ade/adea/commit/146e361454e69a500adc22ccc05840fbcf474886))
* **apps:** clear the App Library leftovers ([e897142](https://gitlab.com/adea-ai/ade/adea/commit/e897142f8c584ff3104b47ffce79806588389ef9))
* **auth:** keep a sign-in when the session store does not answer ([97c10c0](https://gitlab.com/adea-ai/ade/adea/commit/97c10c04a5992c4212880b854dcdcbf90ac9ea69))
* **auth:** keep the caller's address off the session row ([6338aa3](https://gitlab.com/adea-ai/ade/adea/commit/6338aa32424810e577ce4bc18f1d20e183b6937a))
* close the proven ways to lose data left in [#517](https://gitlab.com/adea-ai/ade/adea/issues/517) ([1d0e8ce](https://gitlab.com/adea-ai/ade/adea/commit/1d0e8ce09c64e6cc54c26d260cc842e04c76042c))
* close the remaining ways to lose or double saved work ([61ff6a9](https://gitlab.com/adea-ai/ade/adea/commit/61ff6a9e90e08a47f0c34463a481edb5e3ae7e64)), refs [#517](https://gitlab.com/adea-ai/ade/adea/issues/517)
* **deps:** update @adea-ai/ui to 0.183.13 ([a2a1212](https://gitlab.com/adea-ai/ade/adea/commit/a2a12122cba7372226b1e2c2bda472088868957a))
* **deps:** update @adea-ai/ui to 0.183.15 ([256ce60](https://gitlab.com/adea-ai/ade/adea/commit/256ce60bb008973cdf55a709cae492d6ba65786d))
* **deps:** update adea-ai design system ([2afd8a7](https://gitlab.com/adea-ai/ade/adea/commit/2afd8a7a4eff768f2173bd41d091f8432c844fd7))
* **deps:** update adea-ai design system ([ef4d483](https://gitlab.com/adea-ai/ade/adea/commit/ef4d483d66acb75899b388ff7d820579a6439e93))
* **desktop:** find device tools on the current PATH, and keep file names in remote diffs ([16270a9](https://gitlab.com/adea-ai/ade/adea/commit/16270a94f05c9a5122e31daa6ce9047e6eaf881d))
* **desktop:** keep the last spend caps when their file cannot be read ([eeeee23](https://gitlab.com/adea-ai/ade/adea/commit/eeeee23e3ab6fce16019b9710353fe5bb38c41e8))
* **desktop:** start Adea (Dev) again on Windows after its window was closed ([65e876c](https://gitlab.com/adea-ai/ade/adea/commit/65e876cdc14b74150a4aa9900325159c7976495a)), refs [#521](https://gitlab.com/adea-ai/ade/adea/issues/521)
* **dev-view:** fix the leftover Dev View bugs ([10c97a1](https://gitlab.com/adea-ai/ade/adea/commit/10c97a17520b39cb8bdefd6134ebd7146852fa06))
* **dev-view:** open a sandbox's servers in the browser pane ([131e3e7](https://gitlab.com/adea-ai/ade/adea/commit/131e3e72da8d7f4a08271d2acd4fdca7b432318a)), refs [#525](https://gitlab.com/adea-ai/ade/adea/issues/525)
* **dev-view:** use the spacing token in the browser pane popups ([5d3e93d](https://gitlab.com/adea-ai/ade/adea/commit/5d3e93db3d6c0fe63f5a58c014c557d4afc05acf))
* **dev:** start OpenCode 2 and keep sent follow-ups in the chat ([2bd9729](https://gitlab.com/adea-ai/ade/adea/commit/2bd9729e0e3e7662454b4e0c765dad8bc32f7481))
* **e2e:** let the browser specs load again ([c44d77a](https://gitlab.com/adea-ai/ade/adea/commit/c44d77ae85e6522f4d332a754ea1698c6a81009c))
* **groups:** an agent added later is not told what was said before it joined ([1b27be3](https://gitlab.com/adea-ai/ade/adea/commit/1b27be30401dd799271a9f71e9a23de968199bc4))
* **harness:** recognise an OpenCode 2 sign-in ([46693d0](https://gitlab.com/adea-ai/ade/adea/commit/46693d0935f02532f082d83aa3c910c45e6be026))
* **home:** fix the bugs left in Home and notifications ([b7580b5](https://gitlab.com/adea-ai/ade/adea/commit/b7580b56aef7b6cea8ea606a531017705a4d1134))
* leftover first-run, sign-in and workspace problems ([1f42d41](https://gitlab.com/adea-ai/ade/adea/commit/1f42d41b6ce578ced371d30f7091588151522b21))
* leftovers of the layout and canvas checks ([882a2c9](https://gitlab.com/adea-ai/ade/adea/commit/882a2c9ec5e090c040d89cd7df0f09f3899bc2a7)), refs [#513](https://gitlab.com/adea-ai/ade/adea/issues/513)
* let a second message sent at once wait its turn ([e095733](https://gitlab.com/adea-ai/ade/adea/commit/e095733075203e7e15bc172ab321b05c2ac8a3ee))
* **machines:** ask again for approved folders when a removed machine is added back ([9d5e7a5](https://gitlab.com/adea-ai/ade/adea/commit/9d5e7a58ae2e1a3979fc0e7dfe0a69dc878863d1))
* **notifications:** notify for finished replies and let a taken-down suggestion return ([8bb2866](https://gitlab.com/adea-ai/ade/adea/commit/8bb286699badd069997bc8b90c0a8c3e64f3f8d6))
* **octy:** ask only about requests that can run, and close them once refused ([6a4b372](https://gitlab.com/adea-ai/ade/adea/commit/6a4b37285137661e175795101e87e231ad9e5a9d)), refs [#527](https://gitlab.com/adea-ai/ade/adea/issues/527)
* **octy:** keep a chat usable after an update while a question waited ([c094878](https://gitlab.com/adea-ai/ade/adea/commit/c0948784d2de8d7f436963c735f4147f17059dd7)), refs [#526](https://gitlab.com/adea-ai/ade/adea/issues/526)
* pass the repository checks again ([876dfba](https://gitlab.com/adea-ai/ade/adea/commit/876dfbaa7fb3f872c2e9468c46cb7e7499e6c7fa))
* **release:** accept one second hosted attempt after a lost runner ([aea59b9](https://gitlab.com/adea-ai/ade/adea/commit/aea59b9e713f891c6c1b6498786856f1420a6418))
* **release:** support standalone Windows setup and private Linux build directories ([ba7320b](https://gitlab.com/adea-ai/ade/adea/commit/ba7320b57525ebc288ea597a57cc326f81fffc6b))
* repair the browser tests and the three faults they found ([ad0a150](https://gitlab.com/adea-ai/ade/adea/commit/ad0a15099e6cecb3fbc3b6f4e9bb8b063ea41610))
* restore main after 0.171.0, and answer tasks from anywhere ([d71d60a](https://gitlab.com/adea-ai/ade/adea/commit/d71d60a09134469303febe292dc0c5f8f2dea803))
* **roam:** open old conversations on macOS and keep the account name on this computer ([5c1242d](https://gitlab.com/adea-ai/ade/adea/commit/5c1242d83898bb293dca19eee38cf30d3228d3db))
* **settings:** fix the leftover Settings and Machines bugs ([ba577cc](https://gitlab.com/adea-ai/ade/adea/commit/ba577ccf97669b475068ad6879842cc7afcfd718))
* **sidebar:** keep the sheet closed at exactly 48rem ([dc46309](https://gitlab.com/adea-ai/ade/adea/commit/dc463095c7fd2c8cb81ac6c4e472e280ff528591))
* **test:** finish capture cleanup before restoring signal defaults ([f4c8162](https://gitlab.com/adea-ai/ade/adea/commit/f4c8162d60b2c4049edbd09d4b0dce6f85fef101))


### Performance

* **groups:** record a running group turn in one statement ([8e2ab99](https://gitlab.com/adea-ai/ade/adea/commit/8e2ab99c563aaa181c0bf7bc85e157eb524fdbba))


### Tests

* **dev-view:** a renamed worktree goes by its name ([4e5e63a](https://gitlab.com/adea-ai/ade/adea/commit/4e5e63a91bcf9c31798fd747490237ba3e94b4d4))
* **e2e:** retake the workspace screenshots ([f1ae476](https://gitlab.com/adea-ai/ade/adea/commit/f1ae4769f9d610bb43798217e624136671650cd7))
* give the untouched page test a page ([0e093b2](https://gitlab.com/adea-ai/ade/adea/commit/0e093b203204a6397694f2943d705d8617a6daa1))
* let the browser stand-ins answer for jobs and archived projects ([9473c4a](https://gitlab.com/adea-ai/ade/adea/commit/9473c4a6af05b2f85eebf3fdc0154b0b8cfb5564))
* remove the timing two flaky tests depended on ([fbb2fec](https://gitlab.com/adea-ai/ade/adea/commit/fbb2fecaee1f020ec5fa20deacf153e417f373a0))
* repair coverage fixtures and exercise Windows planning recovery ([53b68f1](https://gitlab.com/adea-ai/ade/adea/commit/53b68f1eb5fecf51f616a6b4875efad192e20051))
* track workspace dependencies of boot and relay checks ([eadb5ed](https://gitlab.com/adea-ai/ade/adea/commit/eadb5ed565b7e6d0619aa67fe2de60d133536b82))
* **types:** exercise sealed text recovery in the coverage lane ([b24daea](https://gitlab.com/adea-ai/ade/adea/commit/b24daea97716eef74c0175c6525a202fdb2bf605))
* **web:** follow the new dialog, tooltip and installed apps behaviour ([3ba9a72](https://gitlab.com/adea-ai/ade/adea/commit/3ba9a72168ebaa7bd015107a5f5695fe48880a26))
* **web:** refresh the screenshots for ui 0.183.8 ([2ac57cf](https://gitlab.com/adea-ai/ade/adea/commit/2ac57cf75296f9d2f873435217b6c468610b5a6e))
* **workspace-ui:** let the automation preview fall in any month ([247d4c4](https://gitlab.com/adea-ai/ade/adea/commit/247d4c4e5032be9bc8f7d11169f16ba09ddbdf89))


### CI

* **release:** install the release tool before the Stable promotion ([c814c2a](https://gitlab.com/adea-ai/ade/adea/commit/c814c2a01cd3339ab416a1eafc3c5886c4d17433))
* start release requests at the commit their files were read from ([5b4b9b7](https://gitlab.com/adea-ai/ade/adea/commit/5b4b9b7b27e96c9355c92dbbe6e8877bd53c2ba9))

## [0.171.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.170.0...v0.171.0) (2026-12-25)


### Features

* **desktop:** describe the workspace-paid Roam provider ([77aa897](https://gitlab.com/adea-ai/ade/adea/commit/77aa897b9690849aafc41f780067f293b3fcfe54))
* **desktop:** download the pinned Pi Roam runtime on first use ([8e809c2](https://gitlab.com/adea-ai/ade/adea/commit/8e809c266fa9228116857a9f0667331fd35bed06))
* **desktop:** keep earlier conversations readable without the old chat service ([1731a86](https://gitlab.com/adea-ai/ade/adea/commit/1731a868b5764da5651fb25c91f4b300b496b35a))
* **desktop:** keep Pi Roam chats in encrypted copies and give them reviewed memory ([21d4b40](https://gitlab.com/adea-ai/ade/adea/commit/21d4b4001bdd57245c9e49524d45c9fb7c5ca61a))
* **desktop:** reach a running Pi Roam from the app ([e05d495](https://gitlab.com/adea-ai/ade/adea/commit/e05d4956db6a2575af49b6a1a9e987d82b5bb5c4))
* **desktop:** reach a signed-in workspace's agents from chat apps ([7d43b5c](https://gitlab.com/adea-ai/ade/adea/commit/7d43b5ceb459b36f74f2412af9cb59fd99d7711f))
* **desktop:** shorten chat bot setup and explain unanswered messages ([c520f0a](https://gitlab.com/adea-ai/ade/adea/commit/c520f0a0aea4298279e6f8692aea7e20a81fcb9e))
* **dev-runtime:** lock a review's network and list it in the New session menu ([1d033e6](https://gitlab.com/adea-ai/ade/adea/commit/1d033e67b81a29ccebaf250e6d4a67a0d4c2ab98))
* **groups:** let linked external agents answer in signed-in groups ([f2c22d6](https://gitlab.com/adea-ai/ade/adea/commit/f2c22d690701d6058f2a606373aed419ff465836))
* **octy:** add data use and offline copies to Settings ([694f239](https://gitlab.com/adea-ai/ade/adea/commit/694f239c10ce67bb90ebec6d93b8e0472ad70e2d))
* **octy:** add Home, Agents, Tasks, Machines, notifications and offline ([532673f](https://gitlab.com/adea-ai/ade/adea/commit/532673fa0ebeb1b7b9a56e97a2f5d8dc9190e15b))
* **octy:** add the phone app and the mobile and web shell ([e74c893](https://gitlab.com/adea-ai/ade/adea/commit/e74c89365848479b94654bcc988dbca127f3c652))
* **release:** build, sign and publish the APT and DNF repositories ([aa8ac2b](https://gitlab.com/adea-ai/ade/adea/commit/aa8ac2bd0a1c6e4d83900cf5aef0556eac278b90))
* **roam:** add the Pi Roam views, and run it on Windows ([6efa5a8](https://gitlab.com/adea-ai/ade/adea/commit/6efa5a8509ed2a1f5b754e731b10e9fde8c49d66))
* **roam:** MCP servers, instructions and prompt preview for Roam workspaces ([48d52f5](https://gitlab.com/adea-ai/ade/adea/commit/48d52f5ae866dfa0cf3a9b9657e6acc392b351ac))
* **roam:** Pi Roam conversations on phones and in the browser ([90d2ea5](https://gitlab.com/adea-ai/ade/adea/commit/90d2ea582b775d6112a37d7b62f7a354f00fd58f))
* **roam:** start own-key chats on Pi Roam in a signed-in personal workspace ([112191e](https://gitlab.com/adea-ai/ade/adea/commit/112191ebcffee055c6e7d5ad6ac119a182011bf2))
* **roam:** start Pi Roam from Adea and use it in Agent view ([c66885e](https://gitlab.com/adea-ai/ade/adea/commit/c66885e26bc51efb497477f1c5053c0180674b52))
* **tasks:** say why a check is late and start it on time ([2d0ffb8](https://gitlab.com/adea-ai/ade/adea/commit/2d0ffb83ff00635ce68fbab16f64f0b4c627bbb0))
* **web:** answer who may spend in Roam and issue daily tickets ([a5c4e47](https://gitlab.com/adea-ai/ade/adea/commit/a5c4e4783f407bd1bdff33bf8a125e88cb5e9fba))


### Bug Fixes

* Agent View, Tasks and Kanban, desktop security and long sessions ([c2571b5](https://gitlab.com/adea-ai/ade/adea/commit/c2571b52334b5c0237cd1ac38d1dc8893fc357c6))
* **agent-view:** approvals scroll with the conversation, old ones clear, payer text fits ([1cd1cb2](https://gitlab.com/adea-ai/ade/adea/commit/1cd1cb2f63462c611c9ac069fed9379079c692e1))
* **agent-view:** pause Octy on every computer, and stop hung starts blocking tasks ([1751399](https://gitlab.com/adea-ai/ade/adea/commit/17513998f1f227e94ead4e17e35286074c63605b))
* browser approvals, payer line and removed members in groups ([b20a580](https://gitlab.com/adea-ai/ade/adea/commit/b20a580ad3de9e953e8a4db617f1b4be7715993a))
* **build:** fit the chat bundle cap and the sim fixture record to main ([18c98dd](https://gitlab.com/adea-ai/ade/adea/commit/18c98ddcb95798242fcfea0c68a66582bf797fcf))
* chat, App Library and first follow-ups of tonight's review ([328f357](https://gitlab.com/adea-ai/ade/adea/commit/328f35766e117d0b1665767a768624bf663eb8d2))
* **cli:** run the Windows service without a terminal window ([2846d7b](https://gitlab.com/adea-ai/ade/adea/commit/2846d7bf21df8789067718936b505188d48e8662))
* **desktop:** draw 3D on Linux and open workspaces created after start ([ae39934](https://gitlab.com/adea-ai/ade/adea/commit/ae39934aeaa593d060419ee6550be962b39d790a))
* **desktop:** keep the shell running when an external agent check fails ([29a26e7](https://gitlab.com/adea-ai/ade/adea/commit/29a26e7092d02e27a40d610a67a7c136e54fa071))
* **desktop:** let Grok Bots and OpenAI dots connect ([2027efb](https://gitlab.com/adea-ai/ade/adea/commit/2027efb694b2d836f580c94cb01c2368594e359b))
* **desktop:** parse local agent paths against loopback ([3165c60](https://gitlab.com/adea-ai/ade/adea/commit/3165c60dadcb0fbc7c7d776ac9194f8fed10d93c))
* **dev-runtime:** keep a steer's delivery status across a host restart ([f7599bc](https://gitlab.com/adea-ai/ade/adea/commit/f7599bc5b299caa53188918000d2c13497ad2699))
* **dev-view:** accept GitButler 0.23.6 commits on an existing branch ([0338fb4](https://gitlab.com/adea-ai/ade/adea/commit/0338fb413d1f4004edff6dc4cdafc20545a44faa))
* **dev-view:** send commands to PowerShell in one piece ([c31139e](https://gitlab.com/adea-ai/ade/adea/commit/c31139e60fe80c98e73619c121b7b37563d12359))
* first run, accessibility and lost phone messages ([a808104](https://gitlab.com/adea-ai/ade/adea/commit/a808104a723fda0a0459a2369e8cbee850dac85e))
* **groups:** close the gaps a two-person group run found ([ebcc033](https://gitlab.com/adea-ai/ade/adea/commit/ebcc0337e3420ce6d85826cd4b9543c6d5c7847a))
* **groups:** hand each asked agent a prompt its machine can open ([da87907](https://gitlab.com/adea-ai/ade/adea/commit/da87907d7367a16b93fe79fead29e5b7eae29fd6))
* **groups:** stop reading every message's request on each poll ([dd57e72](https://gitlab.com/adea-ai/ade/adea/commit/dd57e72375f7640ea182af40bf8c699920f4c54c))
* **groups:** stop withdrawn turns and keep their late answers out ([a3fe813](https://gitlab.com/adea-ai/ade/adea/commit/a3fe81303c413b4bfb6ea6b853c90247ed39a6a7))
* Home, Tasks, Dev View and members-only fixes ([8975416](https://gitlab.com/adea-ai/ade/adea/commit/8975416592708f8efd150d641fb7f1f524613cfb))
* keep saved work and ask payers again ([27a1f1b](https://gitlab.com/adea-ai/ade/adea/commit/27a1f1b2175ced8532f779a20cff2c2751882b61))
* layout round two, smaller desktop client, sign-in and saved data ([05cfb65](https://gitlab.com/adea-ai/ade/adea/commit/05cfb6545d6173cce828107c44aa51be4a420e23))
* messages, approvals, task questions and server access, and Pi host 10.23.0 ([69627d4](https://gitlab.com/adea-ai/ade/adea/commit/69627d4d069a30b598e5f68276e85b0bc79945ef))
* narrow layouts, safer links and sign-ins, morning brief, fewer database reads ([0a833d4](https://gitlab.com/adea-ai/ade/adea/commit/0a833d44ecebbe20511122f0fae3c749456414d7)), refs [#446](https://gitlab.com/adea-ai/ade/adea/issues/446)
* open the first page after a server start and read group chats less ([3fa060b](https://gitlab.com/adea-ai/ade/adea/commit/3fa060b47fbd2ebbfe57153e626019e8635e5e07))
* **performance:** let the 24-hour chat soak start with its defaults ([7412847](https://gitlab.com/adea-ai/ade/adea/commit/741284788b527939cd82726cef0004950108ff2c))
* relay key checks, Octy page styles, steadier Roam and desktop tests ([c17728b](https://gitlab.com/adea-ai/ade/adea/commit/c17728b8a4a94f2a7da74e644a2f07a10465cb5d))
* **release:** keep the package install proof in step with the channel policy ([8d0f283](https://gitlab.com/adea-ai/ade/adea/commit/8d0f2833f648bd51786da810be870ca5c8d64ca1))
* **release:** sign update descriptors for the CLI on hosted Dailies ([520ca8b](https://gitlab.com/adea-ai/ade/adea/commit/520ca8bf15a2cb2f0d741dbc0e1a5bbcfdac8eba))
* removed machine keys, dictation and web tests that fail on main ([2046d6f](https://gitlab.com/adea-ai/ade/adea/commit/2046d6f02eb4a8086aae409fdfc786581b2f3f2d))
* restore the package exports the 0.171.0 release commit dropped ([b7d4d1b](https://gitlab.com/adea-ai/ade/adea/commit/b7d4d1bc5d4621790679e142403b13c7a12dd78c))
* **roam:** fourth batch, earlier chats read-only and Roam found again after a crash ([1729775](https://gitlab.com/adea-ai/ade/adea/commit/1729775e55f4da8562e0ccb2bf383a24adce1bfa))
* **roam:** keep chats writable until Pi Roam has a provider, and fifth batch of fixes ([e0775bd](https://gitlab.com/adea-ai/ade/adea/commit/e0775bd6c3bfda79323f3c10e4c3bb9f8c923340))
* **roam:** keep unsent text over a restart, and sixth batch of fixes ([03c48d0](https://gitlab.com/adea-ai/ade/adea/commit/03c48d0ba41a4ad18a88be101c3f61a60be37e87))
* **roam:** second batch of Pi Roam fixes, and Home backups that couldn't be made ([6cd30c0](https://gitlab.com/adea-ai/ade/adea/commit/6cd30c005ac88f006c02441b4dca378891d82f67))
* **roam:** start Pi Roam again after a start that failed ([7cef27f](https://gitlab.com/adea-ai/ade/adea/commit/7cef27fd16bd6e586df0a09f9c836068f2e5855d))
* **roam:** third batch of Pi Roam fixes and the current bridge ([9c668c3](https://gitlab.com/adea-ai/ade/adea/commit/9c668c3fbaa17cc2830fb5c0d1af5f4957c67bfb))
* server review findings, and chats that follow a turn from another device ([a615194](https://gitlab.com/adea-ai/ade/adea/commit/a61519409a0d5ad117d18243229bdcdab1315b95))
* **server:** answer Dev requests from phones and browsers on headless machines ([0804eca](https://gitlab.com/adea-ai/ade/adea/commit/0804eca1996cd8bb721556c043bdc9c8d5ca31f8))
* tasks, kanban, private agents and long-open desktop windows ([cb47b99](https://gitlab.com/adea-ai/ade/adea/commit/cb47b992de6907602b3e49626b1887eba1aceb17))
* **tasks:** let a closing workspace clear its runner notes ([3048f69](https://gitlab.com/adea-ai/ade/adea/commit/3048f69689b0d813d4989393bf025a5f0408b0bc))
* **tasks:** start tasks whose titles are longer than a conversation's ([9f05e67](https://gitlab.com/adea-ai/ade/adea/commit/9f05e678fa1d3a906204d45274ad84f8fc82eac9))
* usage limits, Home backgrounds, access after own writes, pacman feed ([59801c5](https://gitlab.com/adea-ai/ade/adea/commit/59801c50d76624866b3ccff6ae1950392a652a84))
* **virtual:** open after a reload, follow the chosen world and keep each workspace's character ([2e89348](https://gitlab.com/adea-ai/ade/adea/commit/2e89348c2815cbd03ada6e20edca5b204ee66c1c))
* **web:** record the deployed revision and allow the final readiness check ([e446fff](https://gitlab.com/adea-ai/ade/adea/commit/e446ffff4cdd293e95b2889ea4b84f8ef165f503))
* **workspace-ui:** record why an explicit lead turn start ended ([3271605](https://gitlab.com/adea-ai/ade/adea/commit/3271605f67dc22b5e6b9a4fdaeca86ae02221302))


### Performance

* **agent-view:** stop restyling the view and redrawing Tasks on every change ([cb67e9d](https://gitlab.com/adea-ai/ade/adea/commit/cb67e9d3dd415ba1ae64abf01f5177f5ef53214f))
* **ci:** balance e2e shards and let the unit lane run in two halves ([c9cf6e5](https://gitlab.com/adea-ai/ade/adea/commit/c9cf6e5f8b1fafdb3f8881c81560a0ed2b505a42))
* **db:** prove a polled agent turn in one statement ([278d56c](https://gitlab.com/adea-ai/ade/adea/commit/278d56c44f08e20f3ec12e69e758af105ac30bc7))
* **desktop:** load the window while the shell starts, and ship a smaller Linux app ([a2acc55](https://gitlab.com/adea-ai/ade/adea/commit/a2acc550f24c089e2d14f88c6e974499bf40e7c3))
* **desktop:** poll page messages less often on Windows while in the background ([64873a3](https://gitlab.com/adea-ai/ade/adea/commit/64873a3c8c01d468b564893e9eea7ea921a66a04))
* **desktop:** stop waking the app 270 times a second while idle ([ae5bec1](https://gitlab.com/adea-ai/ade/adea/commit/ae5bec1feb318e6d8b114ebefa615ad452946b4d))
* **dev-view:** keep fast typing together and open terminals with fewer layouts ([1ced5c0](https://gitlab.com/adea-ai/ade/adea/commit/1ced5c0fab396b1d1ecd69779559346194ed1c59))
* **dev-view:** show many changed files without building every row ([0277784](https://gitlab.com/adea-ai/ade/adea/commit/0277784b5eeaeefa5e7b62b404eaa4e94e7aa3a8))
* **groups:** read an open group's turns less often and in fewer statements ([ffccfcc](https://gitlab.com/adea-ai/ade/adea/commit/ffccfcc64a5220e3ed14d0ca80ad4b9722201a95))
* **web:** cut the database queries of polled turns and idle windows ([116d280](https://gitlab.com/adea-ai/ade/adea/commit/116d280506d5ef42f90f0e1a8bf1f2cd1c96920f))
* **web:** stop view switches and dialogs from restyling the whole window ([15294bb](https://gitlab.com/adea-ai/ade/adea/commit/15294bb4ae7cd019ac3f7d40ce35aa106a8618b6))
* **workspace-ui:** mount fewer Kanban cards before a lane scrolls ([f325376](https://gitlab.com/adea-ai/ade/adea/commit/f32537618eb909805c576ceddb9e749662df0139))


### Tests

* **desktop:** close Core hosts inside the tests that open them ([a7ae72e](https://gitlab.com/adea-ai/ade/adea/commit/a7ae72ebef8659915a8d2564f05d65edfd0fe24f))
* **desktop:** update two packaged proofs to the current app ([b50362d](https://gitlab.com/adea-ai/ade/adea/commit/b50362d76b515a8b68ae52409748f16e767ab0a3))
* **desktop:** wait for events instead of fixed times ([839afba](https://gitlab.com/adea-ai/ade/adea/commit/839afbaa1b27817291f40654349d7c35eba3c139))
* **dev-view:** run Dev View waits on a fake clock ([28a3393](https://gitlab.com/adea-ai/ade/adea/commit/28a33939810b529874974e58317aebd49c37cf62))
* **evidence:** rebuild the M18 evidence at main e446ffff ([acef5e4](https://gitlab.com/adea-ai/ade/adea/commit/acef5e4dd3751406ce003ed8886da8132f9be28b))
* **octy:** answer the batched machines read in the phone page tests ([2e87fb8](https://gitlab.com/adea-ai/ade/adea/commit/2e87fb80fd53cd31e93602d01041951a661caa97))
* run web, workspace-ui, api-client and data waits on a fake clock ([a9ed477](https://gitlab.com/adea-ai/ade/adea/commit/a9ed477aa79b19b6bb49506d1ab59bcad704ea0e))
* **scripts:** remove fixed waits and slow child starts from script tests ([a453cda](https://gitlab.com/adea-ai/ade/adea/commit/a453cda8ae35d482533102f680d8096e56a045f8))
* **web:** start the desktop signed in and follow it to the signed-in workspace ([4ebb14a](https://gitlab.com/adea-ai/ade/adea/commit/4ebb14af40c4c06fa390a9beba1c14676a625b12))


### CI

* **release:** promote hosted Dailies to Stable and publish the channels ([2abdd7f](https://gitlab.com/adea-ai/ade/adea/commit/2abdd7fd03f0fa85538b99b16cbde0174a00278b))
* skip suites test-suite already ran in a fleet qualification run ([87c34c6](https://gitlab.com/adea-ai/ade/adea/commit/87c34c67dd51780e75c12c2a873acc58cf8b6377))


### Maintenance

* **build:** make room for the locked review in the desktop client ([c76da1f](https://gitlab.com/adea-ai/ade/adea/commit/c76da1f80e5878a5d5eb9f0447cc6a4d58cf0841))
* **db:** share repeated membership, claim, unread and snapshot code ([26424de](https://gitlab.com/adea-ai/ade/adea/commit/26424de79a1ff094f4bd3743547dcdd21051d7c3))
* **desktop:** share the small helpers copied between modules ([0d40e23](https://gitlab.com/adea-ai/ade/adea/commit/0d40e23a529603a63cbff70a67f34ed8eb3943cb))
* **dev-view:** remove code no view uses ([a626dfb](https://gitlab.com/adea-ai/ade/adea/commit/a626dfbe1305ec6bbddb2f9b7ed856b0c8d890de))
* **release:** put the unreleased version back to 0.170.0 ([abd084f](https://gitlab.com/adea-ai/ade/adea/commit/abd084fa5681b07209e384e91cf61645f6bc2d37))
* remove copied scope checks, client code and unused styles ([8732d84](https://gitlab.com/adea-ai/ade/adea/commit/8732d84745727b81d5bfb8508fa54ada4198f074))
* remove functions, types and constants nothing uses ([8dbbe00](https://gitlab.com/adea-ai/ade/adea/commit/8dbbe003f84c962b624507e3d78272661533722f))
* share the last duplicated helpers and repair a stale check ([6d7b92a](https://gitlab.com/adea-ai/ade/adea/commit/6d7b92a029ba36028769556f10f78fd7d68d1725))
* **state:** share the saved-setting and async-read helpers ([3c3e44e](https://gitlab.com/adea-ai/ade/adea/commit/3c3e44ee4e28409e29b27bc29f04137d09761641))
* **workspace-ui:** remove helpers no view uses ([df1e459](https://gitlab.com/adea-ai/ade/adea/commit/df1e4597e099dd5a5c4bd68a81538b05e7795721))

## [0.170.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.169.0...v0.170.0) (2026-12-24)


### Features

* **agent:** expose local-only historical archive reads ([9439778](https://gitlab.com/adea-ai/ade/adea/commit/9439778fa9da58a98c8d0b503534aa6d050eec0b))
* **agent:** reserve explicit read-only legacy archive route ([d7852ee](https://gitlab.com/adea-ai/ade/adea/commit/d7852ee2bc69ae751f61260ed6964117f3b8efc9))
* **ci:** stage and publish Scoop and WinGet from desktop-stable ([10dc04e](https://gitlab.com/adea-ai/ade/adea/commit/10dc04e174e014ff698c68e76b771fb839b5d814))
* **desktop:** compose isolated Roam shell lifecycle ([097fd9f](https://gitlab.com/adea-ai/ade/adea/commit/097fd9f79abbf2d04a9de8c78f00f5cadd2b9a40))
* **desktop:** compose verified Roam host with the active desktop identity ([82820f5](https://gitlab.com/adea-ai/ade/adea/commit/82820f577f9d59226225a5c42e2a3a10b8c39299))
* **release:** put the Scoop and WinGet channels live ([b2e346f](https://gitlab.com/adea-ai/ade/adea/commit/b2e346f419a528549771e7c8454c6c2b6cc1c77d))
* **release:** qualify unsigned Windows Scoop and WinGet installs on the hosted runner ([5b75a5c](https://gitlab.com/adea-ai/ade/adea/commit/5b75a5ceac8e51f0333825bbfa83a3089e8adc5d))
* **release:** verify publication and private readiness ([fa0ff11](https://gitlab.com/adea-ai/ade/adea/commit/fa0ff11775b31dd33bd9525b702f67ff65f51064))
* **roam:** add backend native identity binding seam ([4ebd315](https://gitlab.com/adea-ai/ade/adea/commit/4ebd315c74cc1d4246120682fa674c1f319afcd7)), refs [#491](https://gitlab.com/adea-ai/ade/adea/issues/491)
* **roam:** add opt-in local Agent View read pilot ([3f77d88](https://gitlab.com/adea-ai/ade/adea/commit/3f77d885c61ed9352e63690d3593ce6b9e06b1fa))
* **roam:** authenticate packaged vendor and companion receipts ([b039aa8](https://gitlab.com/adea-ai/ade/adea/commit/b039aa8bfc1259cb2b4408a036f4254854355755))
* **roam:** bind verified native read companion to bundled Node ([267e718](https://gitlab.com/adea-ai/ade/adea/commit/267e718a38420f9f65557c2c6c900f8593fde212))
* **roam:** compose an opt-in local read pilot ([888845d](https://gitlab.com/adea-ai/ade/adea/commit/888845dcfa8d0dc665a5ad90d01b9ced14aa5b48))
* **roam:** compose exclusive packaged desktop owner ([0f38391](https://gitlab.com/adea-ai/ade/adea/commit/0f38391bf8d1d9784d624a0c9dea5c58f07c52a2)), refs [#492](https://gitlab.com/adea-ai/ade/adea/issues/492)
* **roam:** compose isolated platform credential storage ([8995d68](https://gitlab.com/adea-ai/ade/adea/commit/8995d68b7258c579e21007fe1d3c2de0fea9ed96))
* **roam:** compose selected host and read-only desktop pilot ([0fdcd3a](https://gitlab.com/adea-ai/ade/adea/commit/0fdcd3a9b6a7e37261d5ac0b7822a3297449a3bc))
* **roam:** compose selected host and read-only workspace pilot ([3291c3b](https://gitlab.com/adea-ai/ade/adea/commit/3291c3badf7a3a5d3717957771ba75479b29ef7c))
* **roam:** compose selected host with desktop scope authority ([b8f3dc6](https://gitlab.com/adea-ai/ade/adea/commit/b8f3dc62b50de543c660a9468233de0cce594c60))
* **roam:** explicitly select independent named instances read-only ([93f9a15](https://gitlab.com/adea-ai/ade/adea/commit/93f9a154c90bc7fcff732a4ee377b7dd88115524))
* **roam:** expose scoped local pilot session discovery ([eb3b04e](https://gitlab.com/adea-ai/ade/adea/commit/eb3b04e64e1699bc96e36898e60f7467893cb3bd))
* **roam:** fence identity handoff against refreshed host ownership ([c1b3d06](https://gitlab.com/adea-ai/ade/adea/commit/c1b3d065cf3a20e9acf48e6a73531be5aa4f2ec8))
* **roam:** fence registered local pilot reads ([55d6c48](https://gitlab.com/adea-ai/ade/adea/commit/55d6c484f3367560d2fe5135a70cffc7fb6fa6f2))
* **roam:** isolate legacy archive read projection ([3a3ab00](https://gitlab.com/adea-ai/ade/adea/commit/3a3ab0005dce69b5d23d9d0c51431ea0ae3b5b71))
* **roam:** probe upstream release through desktop Node boundary ([005abb4](https://gitlab.com/adea-ai/ade/adea/commit/005abb4e42dbbef2b6fba2472fea21aaf634db2b))
* **roam:** qualify protected product staging handoff ([e66eefc](https://gitlab.com/adea-ai/ade/adea/commit/e66eefccfec3edab93161bf6bc52ba910ca188c3))
* **roam:** qualify the supervised desktop release lifecycle ([5de4dfd](https://gitlab.com/adea-ai/ade/adea/commit/5de4dfd108f4d7b039ba55a17c7a67bb664753df))
* **roam:** select and supervise profile-owned native hosts ([ece6af2](https://gitlab.com/adea-ai/ade/adea/commit/ece6af2926e97a95fb5f5bed15f379188aa0e7e7))
* **roam:** select exclusive native desktop agent owner ([92589f0](https://gitlab.com/adea-ai/ade/adea/commit/92589f05416145e7f2961d7e3f567afa7d4f34e9))
* **roam:** select native sessions through the local pilot ([354cc00](https://gitlab.com/adea-ai/ade/adea/commit/354cc00bd2d2529e98eb36e94342bd3a28ceba81))
* **roam:** support verified staged mac payload lifecycle ([6ba0e4a](https://gitlab.com/adea-ai/ade/adea/commit/6ba0e4a9b092cbd6454b3d4a6dabc1a4afc14693))


### Bug Fixes

* **chat:** reuse lead-turn controller transitions ([d061aaa](https://gitlab.com/adea-ai/ade/adea/commit/d061aaad39f2b7e3aba3fddbee3bf865d382da59))
* **deps:** align UI and Lucide versions ([9574723](https://gitlab.com/adea-ai/ade/adea/commit/95747233698689f0dbc9d96e45e00be182b991b7))
* **deps:** update adea-ai design system ([e361bb1](https://gitlab.com/adea-ai/ade/adea/commit/e361bb1182be6fd0c3b223db1a264b15b2e16235))
* **deps:** update build tooling, Playwright image pin, and root overrides ([0281eb2](https://gitlab.com/adea-ai/ade/adea/commit/0281eb20fa37133427377bb91dc1a546f14aa83a))
* **deps:** update dependency ccusage to v20.1.3 ([3491bb1](https://gitlab.com/adea-ai/ade/adea/commit/3491bb124d05135e9882c865042b3027f60a8a0f))
* **deps:** update Knip dev tooling ([5b78358](https://gitlab.com/adea-ai/ade/adea/commit/5b7835834f568f843685376936f41b41db241f66))
* **deps:** update mobile Capacitor and Android Gradle dependencies ([1212374](https://gitlab.com/adea-ai/ade/adea/commit/1212374d19adf7ddde1181730615511038be6556))
* **deps:** update mobile plist dependency ([a982b38](https://gitlab.com/adea-ai/ade/adea/commit/a982b38ea61d3c9c25699a4b5348a2afe7a7d543))
* **deps:** update web Cloudflare tooling and ws override ([de239db](https://gitlab.com/adea-ai/ade/adea/commit/de239dbf79dc8254a71dbd793b6a7ee74bbb456b))
* **desktop:** fence Roam identity handoff across reopen ([d91a323](https://gitlab.com/adea-ai/ade/adea/commit/d91a3239c592b1f12cbf3125e4b4de1eca889bbf))
* **dev:** list stopped sessions in All sessions and stop resumed agents ([c7ddca4](https://gitlab.com/adea-ai/ade/adea/commit/c7ddca4641db62a69a07034157c51d3b492dbacd)), refs [#488](https://gitlab.com/adea-ai/ade/adea/issues/488)
* **metrics:** reject incomplete first-reply receipts ([0190bec](https://gitlab.com/adea-ai/ade/adea/commit/0190becd4471bd6d803a51cc7532aad3bde1355c))
* **preflight:** adopt the scoped consumer repair ([652dfa1](https://gitlab.com/adea-ai/ade/adea/commit/652dfa1c9f5843bb9c761f6932df64ca184c6bca))
* **release:** qualify Fedora 44 RPM metadata signatures ([e6b8149](https://gitlab.com/adea-ai/ade/adea/commit/e6b814962a88c6b74300b0c72e2f43941b0e8a49))
* **roam:** recognize qualification CLI through checkout aliases ([7eb3fa3](https://gitlab.com/adea-ai/ade/adea/commit/7eb3fa3fbf31f0ad6aa7773d3888ec8ce72560e2))
* **roam:** separate probe home from disposable Pi ([6e77fca](https://gitlab.com/adea-ai/ade/adea/commit/6e77fca665cfef96dd90b843622ea9c3fd9a7903))
* **tasks:** finish a follow-up its machine left, and hold the agent's while paused ([9aab27e](https://gitlab.com/adea-ai/ade/adea/commit/9aab27e94ea12d4a6ab6b09afe890dd36a375a26))
* **tasks:** wait longer between failed starts, back off in an outage and log its cause ([f0a6fdb](https://gitlab.com/adea-ai/ade/adea/commit/f0a6fdb6474a447ae76be302f44ad21e113ae11e))


### Performance

* **test:** use --isolate=modules for web and Dev View suites ([1287cde](https://gitlab.com/adea-ai/ade/adea/commit/1287cdee5acecc5ec21f0392fbfc4bcc26239dcb))
* **web:** share the Lucide icon wrapper ([a1b4429](https://gitlab.com/adea-ai/ade/adea/commit/a1b44292e2bc9be354c896bb4cc1ee3853b55b80))
* **web:** trim startup bundle and update seroval 1.9.4 / seroval-plugins 1.9.1 ([5a8b04f](https://gitlab.com/adea-ai/ade/adea/commit/5a8b04fa368aabef2968759c27468ddaba51ec70))


### Documentation

* route the legacy archive spec ([eb98d06](https://gitlab.com/adea-ai/ade/adea/commit/eb98d0654dd4beddc55c494f8c75915a56e6817f))


### Tests

* align WinGet catalog fixture with reviewed EXE contract ([93db738](https://gitlab.com/adea-ai/ade/adea/commit/93db738fe7c7da1c46ccec57cac19ce402be281f))
* **desktop:** qualify official Roam macOS payload layout ([70ef267](https://gitlab.com/adea-ai/ade/adea/commit/70ef2672987573cd08101e0a989c0531dc57d1e2))
* **roam:** qualify staged desktop package resource layout ([ab7b5e5](https://gitlab.com/adea-ai/ade/adea/commit/ab7b5e5c9d15f3202211b21d4dea545b1ee70899))
* **roam:** qualify verified payload through isolated Electrobun build ([0079eb9](https://gitlab.com/adea-ai/ade/adea/commit/0079eb95e365710b4293c76eff5531c4080de004))


### CI

* pin security.yml to the bun audit gate ([c937515](https://gitlab.com/adea-ai/ade/adea/commit/c93751577d7fa699b481ae432b03a824dadd7ae7))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.21.0 ([584822e](https://gitlab.com/adea-ai/ade/adea/commit/584822e74c1b6cdc4232ca680cb1317b57790d9a))
* **deps:** update dependency adea-ai/ade/control-plane to v10.21.5 ([59cb0b2](https://gitlab.com/adea-ai/ade/adea/commit/59cb0b2655211853da9e216857373bc6b62cfaef))
* **deps:** update dependency adea-ai/ade/control-plane to v10.22.0 ([4f2bd2a](https://gitlab.com/adea-ai/ade/adea/commit/4f2bd2a8e1b2307353180f7b0e434206c18344f4))
* **deps:** update dependency adea-ai/ade/control-plane to v10.22.1 ([1d33e48](https://gitlab.com/adea-ai/ade/adea/commit/1d33e4898f121ce372ebab2b602ce458113e5fda))
* **deps:** update root Oxfmt to 0.83.0 ([f540094](https://gitlab.com/adea-ai/ade/adea/commit/f5400949173eff084c572006209168b65fce0a10))
* regenerate spatial entry-point metadata ([cc7f80d](https://gitlab.com/adea-ai/ade/adea/commit/cc7f80da132c61383f95f3a8dcf3c96f1d8f1af0))
* standardize on bun lint, bun fmt, and bun check ([56548ea](https://gitlab.com/adea-ai/ade/adea/commit/56548ead427554a4c25e041b91ddb36819ac6786))

## [0.169.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.168.4...v0.169.0) (2026-12-22)


### Features

* **account:** sync the profile photo and name to the signed-in account ([03994b5](https://gitlab.com/adea-ai/ade/adea/commit/03994b52ac2907557ee424da680bcb6b935f1032))
* **agents:** keep imported setups as drafts on Adea ([cbd17ac](https://gitlab.com/adea-ai/ade/adea/commit/cbd17ac925bc660327960988b756c9a7bd6fe614))
* **agents:** review Octy memory and pick model profiles when signed in ([e10a184](https://gitlab.com/adea-ai/ade/adea/commit/e10a184eaa346ff97f3f409a5776c9b5b3a85bd7))
* **desktop:** run Adea (Dev) from a base clone, not a worktree ([e8f0073](https://gitlab.com/adea-ai/ade/adea/commit/e8f00732e20b016d2067e60f3fe6a5c977489738))
* **dev-view:** resume Antigravity conversations ([067bd67](https://gitlab.com/adea-ai/ade/adea/commit/067bd6734605a8c1115b1eb636c9e0d00c22ea75))
* **machines:** list one row per machine with its connection paths ([6a1a542](https://gitlab.com/adea-ai/ade/adea/commit/6a1a542616c7414a9500841d7b500c30dc6020c1))
* **octy:** set the workspace spend cap in Settings › Octy, $50 by default ([920d661](https://gitlab.com/adea-ai/ade/adea/commit/920d6612346c5d8c6d23289e8e91d068713d7cac))


### Bug Fixes

* **account:** scope local app state to the signed-in account ([b01c557](https://gitlab.com/adea-ai/ade/adea/commit/b01c557721227c465d094188265f87a8ef6904ca))
* **agents:** restore the Octy runtime pin from Customize ([80262c8](https://gitlab.com/adea-ai/ade/adea/commit/80262c81c6c24f602a940b8c0e0517376cb42643))
* **agents:** show delegated tasks in the owned local workspace ([0aaaace](https://gitlab.com/adea-ai/ade/adea/commit/0aaaacedf7778e82f3fb0d6a2cc69d5573df1084))
* **auth:** keep rotated desktop credentials retired ([7f95f14](https://gitlab.com/adea-ai/ade/adea/commit/7f95f148ca36ee34248706a6ab8d08a8ba242d3d))
* bring back an approval whose answer failed and explain a missing Resume ([2199321](https://gitlab.com/adea-ai/ade/adea/commit/2199321c4c11d81fe393083d075e7e21330d8c2f))
* **build:** fit the desktop bundle cap to the phone toast position ([5fcfd9d](https://gitlab.com/adea-ai/ade/adea/commit/5fcfd9db4325132a1c4dcdb483697cdbc4c0c391))
* **build:** share the lazy appearance rows import ([f370f8d](https://gitlab.com/adea-ai/ade/adea/commit/f370f8d87778b3c68d01e6969865ab4963585014))
* **ci:** cover the route-contract pilot runner ([caca477](https://gitlab.com/adea-ai/ade/adea/commit/caca4777b4f4cdeb7f33a4ad46ae033c603ce418))
* **desktop:** fetch the pinned Octy host when Adea (Dev) pulls ([201f95f](https://gitlab.com/adea-ai/ade/adea/commit/201f95f810e8d7261e30cb0018ee6b20190c3588))
* **desktop:** keep the sign-in through transient refresh failures ([1368684](https://gitlab.com/adea-ai/ade/adea/commit/1368684fe5f73fb1276f0f39188ebb2d64ba174f))
* **desktop:** recover edits in the isolated Dev clone ([2d1b96e](https://gitlab.com/adea-ai/ade/adea/commit/2d1b96ea3d2dab772177637304a904ea24a9bc8d))
* **desktop:** trust the Dev base clone's mise config before installing ([b04e114](https://gitlab.com/adea-ai/ade/adea/commit/b04e11452a259c2296deac0d1e1fe7d647f3b156))
* **dev-view:** reopen ended runs, count profile users and settle sign-in reads ([e045ecc](https://gitlab.com/adea-ai/ade/adea/commit/e045eccaa14880b728e65f857e0723da3ae585c7))
* **machines:** keep forgotten audit timestamps off the list wire ([4ca8161](https://gitlab.com/adea-ai/ade/adea/commit/4ca8161be64a59be204cb6378e9a76eb67f46a20))
* **messaging:** say chat apps are not in signed-in workspaces yet ([82ee727](https://gitlab.com/adea-ai/ade/adea/commit/82ee727432efa8b83d92d61da58bd1702175973d))
* nightly repair of e2e 1/4 ([fae28d1](https://gitlab.com/adea-ai/ade/adea/commit/fae28d1c0da76f5d465f67cf708474e194a82b63))
* **octy:** accept conversationRef in lead preparation answers ([ab9bfd2](https://gitlab.com/adea-ai/ade/adea/commit/ab9bfd270f96d8688c4eabd0e343d21778552471))
* **octy:** ask before machine changes, clear refusals, and Results from Octy ([566f9e8](https://gitlab.com/adea-ai/ade/adea/commit/566f9e8b43d4eaf74270e94e74d4356d92adbe1f))
* **octy:** name the machine in approvals and correct the profile delete text ([8798abe](https://gitlab.com/adea-ai/ade/adea/commit/8798abe0373c4f1c5c3b8d441a71e1d59df0387c))
* **octy:** name the machine's refusal, and say a spend cap in a toast ([24b97a4](https://gitlab.com/adea-ai/ade/adea/commit/24b97a41ec1ddcf163367d4f143dec57d87ba540))
* **octy:** quiet finished-turn child jobs and unchecked reply stats ([b0427b2](https://gitlab.com/adea-ai/ade/adea/commit/b0427b21c28150007c43f0fc141067c903f25817))
* **octy:** refuse machine changes from a host that cannot ask ([a6fa85d](https://gitlab.com/adea-ai/ade/adea/commit/a6fa85da09af1c4a6a81dff9c719437404f584b5))
* **octy:** show Octy's access request and pick the only machine that can run it ([f026579](https://gitlab.com/adea-ai/ade/adea/commit/f026579e2212c24e147a044eafcab84468e9dac1))
* **octy:** start turns on the lead model with a payer, gate Run now, steady status ([6064a80](https://gitlab.com/adea-ai/ade/adea/commit/6064a80a18f1f35a91c2888a2cc668fbc160c7fa))
* **perf:** account for measured desktop bundle bytes ([2ef95ce](https://gitlab.com/adea-ai/ade/adea/commit/2ef95ce871ab615349af875dfa7c10efbf39ce22))
* **pi-device:** pin Pi host workspace-v10.18.4 (failed prepares release their spend hold) ([8ff7d1d](https://gitlab.com/adea-ai/ade/adea/commit/8ff7d1d0371e674bb09872e0cebe746dc101a366))
* **release:** qualify protected browser and desktop client ([a7980a4](https://gitlab.com/adea-ai/ade/adea/commit/a7980a4b6153c76991794ac2cbe471c23a2eb319))
* **release:** reject a mismatched explicit installer version ([3344158](https://gitlab.com/adea-ai/ade/adea/commit/33441580a3d96ac71cf78e2b9ddbbe14b85126f9))
* **release:** validate Windows CLI R7 manifest identity ([29fc46c](https://gitlab.com/adea-ai/ade/adea/commit/29fc46c8fcd77df44cd8c45d603df5f79c41e4af))
* show Octy's approval cards, stop cancelled agents and repair the release tests ([1a06157](https://gitlab.com/adea-ai/ade/adea/commit/1a061570dbc3b2e2a9921af353f2433d67c08aa0))
* **tasks:** gate task runs on payer, settle run state, add Reopen ([356793d](https://gitlab.com/adea-ai/ade/adea/commit/356793dd647222e94f0f6c7554d0c61abc2eb1b4))
* **tasks:** read tasks again when the workspace route changes ([7f1288a](https://gitlab.com/adea-ai/ade/adea/commit/7f1288a8e73fb58ef8266e654fbd66773d169fb8))
* **test:** assert reduced desktop session inspection projection ([461f33b](https://gitlab.com/adea-ai/ade/adea/commit/461f33bd06c290d9e68b7476c70fe924652c0124))
* **test:** cover Agent schema, spend-cap guard and machine grouping ([7fb2ccf](https://gitlab.com/adea-ai/ade/adea/commit/7fb2ccfe5a4fc0896f972bd49b0edc945f7a4b1d))
* **test:** declare account storage inventory cache inputs ([12f3006](https://gitlab.com/adea-ai/ade/adea/commit/12f3006fd96ba7c78cde093ce11160775cf64200))
* **test:** isolate real mise from runner autotrust settings ([ab4a3ca](https://gitlab.com/adea-ai/ade/adea/commit/ab4a3caff7ce63286f87d63a26b8bd6280a07316))
* **test:** load only the model profile read in its unit test ([05be7bc](https://gitlab.com/adea-ai/ade/adea/commit/05be7bcfdf923d020971ebdfae45c3f9411a61d9))
* **test:** preserve toast delivery across Workspace UI specs ([78e63e9](https://gitlab.com/adea-ai/ade/adea/commit/78e63e9fc0dfa25cb7ede22bf4f1a86475591cff))
* **test:** run the Chat Canvas fixture on its dev server ([d7423b7](https://gitlab.com/adea-ai/ade/adea/commit/d7423b7f899be200f2b5cc77fea0d262e93052e1))
* **test:** seed Agents with their historical migration schema ([4b3ec27](https://gitlab.com/adea-ai/ade/adea/commit/4b3ec270cb07542b6caad8fdcaa358ce8ece934c))
* **test:** validate Agent detail memory and model profile ([85b694a](https://gitlab.com/adea-ai/ade/adea/commit/85b694a16b4eb2eabc9258fa03ca57990e25a903))
* **test:** verify legacy desktop session refusal after store inspection ([aef054f](https://gitlab.com/adea-ai/ade/adea/commit/aef054fbc45f7b5d1c332d9a67254c082cbe3779))
* **tooling:** regenerate the workspace entry-point map ([eb9953e](https://gitlab.com/adea-ai/ade/adea/commit/eb9953e6d31b51831d5c60d1bea2451942b14828))
* **workspace:** answer local agent questions in the conversation ([8b88080](https://gitlab.com/adea-ai/ade/adea/commit/8b88080694850cbebacb8e21c2ab62cdb4ed3e99))


### Performance

* **client:** send fewer requests while a turn runs, and back off when Adea is overloaded ([ecb47da](https://gitlab.com/adea-ai/ade/adea/commit/ecb47da3841949accf1acded2cc8f7d431a25c79))
* **desktop:** share one keyring read between the shell's two minute loops ([fb1316b](https://gitlab.com/adea-ai/ade/adea/commit/fb1316bbaa96cf7ebefba86760eceb15a15b2343))
* **web:** keep a desktop session's relay read access in the isolate for 30 seconds ([86c8a99](https://gitlab.com/adea-ai/ade/adea/commit/86c8a9935fbde2e4a857b9cdfc075beac3a81afc))
* **web:** read the machine picker's keyring, machines, presence and Octy host in one request ([5ac008e](https://gitlab.com/adea-ai/ade/adea/commit/5ac008eab042d28c8480d737173ef827943b7b25))
* **web:** serve requests from a Durable Object, off the Worker's 10 ms CPU limit ([3de2613](https://gitlab.com/adea-ai/ade/adea/commit/3de2613725a502b1e153117f1b41b99c4768d989))
* **workspace-ui:** read machine presence every 5 minutes in unattended windows ([79164ac](https://gitlab.com/adea-ai/ade/adea/commit/79164ac0223bb2cfd23935d168a2974b5775947b))


### Documentation

* **web:** drop the removed public Control Plane address ([bf0216b](https://gitlab.com/adea-ai/ade/adea/commit/bf0216b96fc2771b720e25ac12538c78f03cdbb4))


### Tests

* **agents:** model absent local capability in the Dev fixture ([ee5b353](https://gitlab.com/adea-ai/ade/adea/commit/ee5b353894b4844cada6b95891a5699a8776d8ae))
* **auth:** assert typed desktop session refusals ([dcfc7d4](https://gitlab.com/adea-ai/ade/adea/commit/dcfc7d42c7d85b607e487ce277e5b9f748d390f1))
* **auth:** expect a revoked session to fence the live lead-turn read ([1af5071](https://gitlab.com/adea-ai/ade/adea/commit/1af507191c9656a8ea5a01098adc79664eb455fc))
* **auth:** expect the desktop session error on a refused logout ([8e2f2f8](https://gitlab.com/adea-ai/ade/adea/commit/8e2f2f8ca8351d42fccc9ef5096ca2f899a7058a))
* **auth:** verify revoked sessions fence Agent Memory ([262dd63](https://gitlab.com/adea-ai/ade/adea/commit/262dd63c675c4b29ae8b1f5c61d3ac5532ead201))
* **browser:** align Home and guest harness with current reads ([e220607](https://gitlab.com/adea-ai/ade/adea/commit/e220607744e01da74c9af836cdd09c3162be7bbe))
* **desktop:** align the isolated mise trust probe ([0b566c2](https://gitlab.com/adea-ai/ade/adea/commit/0b566c2fa05f78b6a49ccf6c40c585981104ec4c))
* **desktop:** isolate the real mise trust fixture ([97882e9](https://gitlab.com/adea-ai/ade/adea/commit/97882e982ce110adfe0c0fa4c72a343b4d8e5581))
* **desktop:** stop the mise trust probe at its scratch folder ([0f0d954](https://gitlab.com/adea-ai/ade/adea/commit/0f0d95401ae3ee822be0559902e6b4544a38d304))
* **desktop:** wait for paired terminal removal ([38771fe](https://gitlab.com/adea-ai/ade/adea/commit/38771fe2f0322f28c681df69988b1ddfa70bda36))
* **dev-runtime:** retain CPU baseline on replacement coverage ([2b9cfd5](https://gitlab.com/adea-ai/ade/adea/commit/2b9cfd5903a890bf5d4353bc378a0ce3275ffb90))
* **dev:** distinguish steer reads from session mutations ([02c3b40](https://gitlab.com/adea-ai/ade/adea/commit/02c3b400535cb95ee50ee2824dce2c0e63b46bb2))
* **messaging:** scope the Telegram setup flow to its provider row ([926a335](https://gitlab.com/adea-ai/ade/adea/commit/926a335c19b2f9e611fba50f7c9cfb65964bb2bd))
* **providers:** use the selected provider in recovery checks ([dba79c0](https://gitlab.com/adea-ai/ade/adea/commit/dba79c01808b748f7512499edb36a1601212fd46))
* **sidebar:** align browser checks with the Tasks toolbar ([bb46465](https://gitlab.com/adea-ai/ade/adea/commit/bb464650ef36735a5b3ec495fad43a12971b3b63))
* **workspace-ui:** isolate finished child job fixtures ([ef37bde](https://gitlab.com/adea-ai/ade/adea/commit/ef37bded8c3e2451f70c745cb3b816c9c26c9f61))
* **workspace:** isolate Pi host start notifications ([f477f09](https://gitlab.com/adea-ai/ade/adea/commit/f477f09949a7b0169e9258402e78d13c75806540))
* **workspace:** refresh conventional Linux visual baselines ([de346b2](https://gitlab.com/adea-ai/ade/adea/commit/de346b2f7654529e4c889ac8513decc3a7ae8754))


### CI

* **contracts:** pilot live Agent and Machines checks ([e785afc](https://gitlab.com/adea-ai/ade/adea/commit/e785afcbe9b55978e650e4a1644237250eec710b))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.18.2 ([ac08065](https://gitlab.com/adea-ai/ade/adea/commit/ac080650c9675d70c5f060f0d0175cc682be26c6))

## [0.168.4](https://gitlab.com/adea-ai/ade/adea/compare/v0.168.3...v0.168.4) (2026-12-20)


### Bug Fixes

* **release:** qualify Agent browser and candidate evidence ([9b76178](https://gitlab.com/adea-ai/ade/adea/commit/9b761786151c7b4ce66184a5bada418094b1d07c))

## [0.168.3](https://gitlab.com/adea-ai/ade/adea/compare/v0.168.2...v0.168.3) (2026-12-20)


### Bug Fixes

* **test:** cover release-gated type and JUnit contracts ([0778ac3](https://gitlab.com/adea-ai/ade/adea/commit/0778ac3979b88e8587d7ab316cb8b8c3a291f808))

## [0.168.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.168.1...v0.168.2) (2026-12-20)


### Bug Fixes

* **test:** prohibit production guest origin in test guard ([1116d3a](https://gitlab.com/adea-ai/ade/adea/commit/1116d3adbe03bc1704b86954f66a29a91ada9c23))


### Performance

* **chat:** trace newly launched first replies ([870bd9e](https://gitlab.com/adea-ai/ade/adea/commit/870bd9ea7f848a5ed46fd64b0b85269709ec11b5))

## [0.168.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.168.0...v0.168.1) (2026-12-20)


### Bug Fixes

* **appearance:** keep System as the theme mode while following the desktop ([7499d51](https://gitlab.com/adea-ai/ade/adea/commit/7499d51e3ff9d49accc52f5367a39fd2572674ce))
* **release:** stabilize desktop memory qualification ([66e1c61](https://gitlab.com/adea-ai/ade/adea/commit/66e1c6195568f93050fcd2d40f8b1edf1f1c971d))

## [0.168.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.167.1...v0.168.0) (2026-12-20)


### Features

* **settings:** search the Add provider dialog's provider list ([15183e5](https://gitlab.com/adea-ai/ade/adea/commit/15183e5c9023c548f4be9d88e75c3492368fecb3))


### Bug Fixes

* **backend:** correct reply timing reports and isolate guest links ([dd91dd0](https://gitlab.com/adea-ai/ade/adea/commit/dd91dd03d5033f7a8ea827f7e3a634e553a94fbd))
* **desktop:** pair the Pi host with a hosted workspace on Linux ([738054a](https://gitlab.com/adea-ai/ade/adea/commit/738054a7b2217404563b36ae96874996146e3f5e))
* **release:** restore qualification gates and Windows relaunch recovery ([cf50b1b](https://gitlab.com/adea-ai/ade/adea/commit/cf50b1b758e5fc7d49395956a92d44d437844c4c))
* **settings:** fit the Add provider dialog and explain model setup failures ([5e38c86](https://gitlab.com/adea-ai/ade/adea/commit/5e38c86a5b539f743ed2fde4a20cd28a6e14e12e))


### Performance

* **dev-view:** measure and accelerate the first painted reply ([b929d47](https://gitlab.com/adea-ai/ade/adea/commit/b929d47439977bb726846c435d1a1440f46ea5c3))

## [0.167.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.167.0...v0.167.1) (2026-12-20)


### Bug Fixes

* **desktop:** say why a sign-in failed and when a link was already used ([62fca19](https://gitlab.com/adea-ai/ade/adea/commit/62fca19bd88142e1020ff4df54c005a2de38f16a))


### Tests

* **release:** isolate UI fixtures and await tab selection ([92942c1](https://gitlab.com/adea-ai/ade/adea/commit/92942c17f42a2141639263868c3c4074d9d45db8))

## [0.167.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.166.0...v0.167.0) (2026-12-19)


### Features

* **agent-view:** close milestone 6 design gaps in Automations ([9efb17f](https://gitlab.com/adea-ai/ade/adea/commit/9efb17feb5ef48be8ca3ecdf47af6fc3ce7c22ed))
* **automations:** rename user Workflows to Automations ([ed2905d](https://gitlab.com/adea-ai/ade/adea/commit/ed2905d7d288e7941d1389ad7cae8dbf02ba8124))
* **dev-runtime:** qualify Gemini CLI sessions in the Dev View ([#450](https://gitlab.com/adea-ai/ade/adea/issues/450)) ([1f62d97](https://gitlab.com/adea-ai/ade/adea/commit/1f62d97d6bf96f8a2c567c1839ebc2dfd81e29f4))
* **dev-runtime:** steer a running coding agent without restarting its task ([06b02c7](https://gitlab.com/adea-ai/ade/adea/commit/06b02c7c10d35fdc8fb35c3b1d057b66895dd2bf)), refs [#451](https://gitlab.com/adea-ai/ade/adea/issues/451)
* **messaging:** one shared gateway for Telegram, Slack and Discord ([d7f837e](https://gitlab.com/adea-ai/ade/adea/commit/d7f837e9e9983ce509fa75a1044721082b7b7529))
* **release:** adopt Scoop/WinGet fork channels and gated Windows signing ([97aab62](https://gitlab.com/adea-ai/ade/adea/commit/97aab62cf275150d89b9b47acc5ea90780e8fcbf))
* **tasks:** Threads → Tasks, Duet-style Tasks sidebar, every lead job a Task, task follow-ups ([9471736](https://gitlab.com/adea-ai/ade/adea/commit/94717363225e341813af422313f334e7698c4fc7))


### Bug Fixes

* **agent-view:** Pi host without lsof, start failure toast and milestone 6 polish ([a33ae6b](https://gitlab.com/adea-ai/ade/adea/commit/a33ae6be7e47c6dfd23d8e0dc83fc93c08c63ee7))
* **agents:** fence external claims against revocation ([1474e5f](https://gitlab.com/adea-ai/ade/adea/commit/1474e5fac1b95688818f2e22dcb13e6eab2f8aa3))
* **agents:** preserve external reply custody after acknowledgement ([34a29b3](https://gitlab.com/adea-ai/ade/adea/commit/34a29b35732d35dc12a2f79a7d50a79e3171436e))
* **agents:** recover external reply acknowledgements ([95c3880](https://gitlab.com/adea-ai/ade/adea/commit/95c3880cbbae20fd2ef21c9eccb1157379e3e36f))
* **automations:** start agent steps on a machine with no launch default ([e1aafba](https://gitlab.com/adea-ai/ade/adea/commit/e1aafbaa39e95a3c3bb75f5603be856ce96827ac))
* **build:** reduce desktop Dev View gzip size ([b3bbc18](https://gitlab.com/adea-ai/ade/adea/commit/b3bbc188e5f868d81eb30884f6668a04e1a5d814))
* **deps:** update adea-ai design system ([dc457f5](https://gitlab.com/adea-ai/ade/adea/commit/dc457f5d8ad6993abcd6841f0473eba0e35fb399))
* **deps:** update adea-ai design system ([304bf8f](https://gitlab.com/adea-ai/ade/adea/commit/304bf8fd035d193a164b5ec97ca8e2cdf47d4359))
* **desktop:** keep the machine's relay on the current sign-in so Octy lists this Mac ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409)) ([720d2a9](https://gitlab.com/adea-ai/ade/adea/commit/720d2a9fc8b55b870c7f43912a98e710a10251dc))
* **desktop:** keep the sign-in across relaunch and give signed-in Home this machine ([e90a221](https://gitlab.com/adea-ai/ade/adea/commit/e90a2217f3f5132d989d4c88d3adc2dc049a67af))
* **dev-runtime:** prevent GitLab burst rate limits in Dev View source control ([d4aa883](https://gitlab.com/adea-ai/ade/adea/commit/d4aa883e311ed798b9841fc3038c78699222868d))
* **release:** keep hosted desktop artifact handoff exact ([cdc58cf](https://gitlab.com/adea-ai/ade/adea/commit/cdc58cf471b25517e0bb0730c080e92333048b09))
* **release:** make unsigned Windows the supported state for Scoop and WinGet ([51094c8](https://gitlab.com/adea-ai/ade/adea/commit/51094c8fc663125c4afbb2f0142b76c87900aeb7))
* **release:** use GitHub publication time for Adea Daily ([7e24acb](https://gitlab.com/adea-ai/ade/adea/commit/7e24acbed235768ed03d111421725e6085217843))
* **release:** use version-only Adea titles ([aa7407c](https://gitlab.com/adea-ai/ade/adea/commit/aa7407ca8501faf7ef1fb488b8d58cdb5c756501))
* **workspace-ui:** give every Octy prepare step a deadline and a named failure ([7432ba9](https://gitlab.com/adea-ai/ade/adea/commit/7432ba9b4632ad959be783d5be122bf86641ba97))
* **workspace-ui:** name why a relayed Octy prepare was invalid or failed ([#454](https://gitlab.com/adea-ai/ade/adea/issues/454)) ([576cf34](https://gitlab.com/adea-ai/ade/adea/commit/576cf345d77fd6e244bb739f2db13b941b654879))
* **workspace-ui:** name why an Octy prepare did not run ([#454](https://gitlab.com/adea-ai/ade/adea/issues/454)) ([1affa0c](https://gitlab.com/adea-ai/ade/adea/commit/1affa0c3beb4b27c74ec888055f290c60ae9b61f))
* **workspace-ui:** prepare a sent Octy turn on the next read when the first read failed ([4c2af61](https://gitlab.com/adea-ai/ade/adea/commit/4c2af61c1d86dd41ae19133e9c1e438ab3f8d78e))
* **workspace:** refresh guest link opens and name why an Octy turn is setup blocked ([#454](https://gitlab.com/adea-ai/ade/adea/issues/454)) ([d8b8e0a](https://gitlab.com/adea-ai/ade/adea/commit/d8b8e0a88f24ed0e39cfeda9ff07daba48045bf1))


### Performance

* **dev-runtime:** show the first reply text at once and time each turn's phases ([986e3d2](https://gitlab.com/adea-ai/ade/adea/commit/986e3d23b67c8854826e4bc6354ef79d75a65ee4))
* **web:** verify a stored relay keyring once per revision per isolate ([8dabbbc](https://gitlab.com/adea-ai/ade/adea/commit/8dabbbcdda88fd40d6ce6700ee7f11c81b184ceb))


### Tests

* **desktop:** make scope retry checks deterministic ([32ace09](https://gitlab.com/adea-ai/ade/adea/commit/32ace09b541d1513eb0777beea05166909c9283b))


### Maintenance

* **deps:** update @adea-ai/sdk to 4.10.0 for lead child titles ([7f7f02d](https://gitlab.com/adea-ai/ade/adea/commit/7f7f02d55c53a162363a48a2c151b37e175e67a8))
* **deps:** update app-framework-release-tools to 0.17.15 ([62863c2](https://gitlab.com/adea-ai/ade/adea/commit/62863c2454b1012a8468b8d1f6528b39adc5910a))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.17.16 ([8fd0149](https://gitlab.com/adea-ai/ade/adea/commit/8fd0149e6e9f7c539118b2c2390e6cc0e2e8080a))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.18.0 ([f8553ad](https://gitlab.com/adea-ai/ade/adea/commit/f8553ad03bf3e2983f5f0b9ab46bf405b5bb001a))
* **scripts:** complete Effect migration for remaining Adea host and desktop scripts ([faabbd3](https://gitlab.com/adea-ai/ade/adea/commit/faabbd38fdda120180a71ad9c2f9a26593418e1e))

## [0.166.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.165.0...v0.166.0) (2026-12-19)


### Features

* **app-sdk,desktop,workspace-ui:** support optional monochrome railIcon in app manifests ([12762db](https://gitlab.com/adea-ai/ade/adea/commit/12762dbd24b24eb04ef6deae4e2bcfe5834e6b73))
* **db:** run production migrations through the Cloudflare Access tunnel ([2165809](https://gitlab.com/adea-ai/ade/adea/commit/21658093f72a6ca7051f94d906406511d8d88f86))
* **desktop:** show usage limits from the person's other machines ([#403](https://gitlab.com/adea-ai/ade/adea/issues/403)) ([6297391](https://gitlab.com/adea-ai/ade/adea/commit/6297391f231008f16faac00d0791267ef0afd9aa))
* **dev-runtime:** classify provider failures and guard resume after a reset ([#420](https://gitlab.com/adea-ai/ade/adea/issues/420)) ([073d619](https://gitlab.com/adea-ai/ade/adea/commit/073d6198ff93c1433f5a98c63b312d2930c72f5c))
* **dev-runtime:** continue a run once after its usage limit resets ([#403](https://gitlab.com/adea-ai/ade/adea/issues/403)) ([8822dca](https://gitlab.com/adea-ai/ade/adea/commit/8822dcaeaf77c38ce72ca7aec99373775eeb44c0))
* **user-workflows:** typed step outputs, approval deadlines and reject reasons in Adea (control-plane[#216](https://gitlab.com/adea-ai/ade/adea/issues/216)) ([faba149](https://gitlab.com/adea-ai/ade/adea/commit/faba1493a06ba5aa4d9372435210aaa89b1f2b6b))
* **web:** guest links workspace switch, audit trail and guest origin ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409)) ([9d40dc4](https://gitlab.com/adea-ai/ade/adea/commit/9d40dc437befcb84ffb94f99167ff34c1d5d8464))
* **web:** reach the Control Plane over an optional private VPC binding ([81dceb3](https://gitlab.com/adea-ai/ade/adea/commit/81dceb3978da5a20b1978c1dd58ad07c0d8715fb))
* **workspace-ui:** add Update all button and dedicated tile action row in App Library ([aa5a186](https://gitlab.com/adea-ai/ade/adea/commit/aa5a186ab80a2679867805f5943fe23bd27b0615))
* **workspace-ui:** show workflow budget pauses and refusals, with secrets canaries ([#400](https://gitlab.com/adea-ai/ade/adea/issues/400)) ([7dd17d2](https://gitlab.com/adea-ai/ade/adea/commit/7dd17d2e1f1a0814e1edf43314d004a351f2d1a9))
* **workspace-ui:** workflow skipped runs, prechecks, late-run limit and restarted steps ([77dcab5](https://gitlab.com/adea-ai/ade/adea/commit/77dcab555c7e23a23ed6300a56a2faf5f8b395d7))


### Bug Fixes

* **build:** raise desktop bundle and App Library raw caps to measured size ([3f7212d](https://gitlab.com/adea-ai/ade/adea/commit/3f7212dd6e9cb071062940bd91e8e7fe2b5c613d))
* **deps:** update adea-ai app-framework release tools to 0.17.14 ([4ef7222](https://gitlab.com/adea-ai/ade/adea/commit/4ef7222ce7d415bfc86a5177658481214bc05c70))
* **deps:** update adea-ai design system ([03f1a9d](https://gitlab.com/adea-ai/ade/adea/commit/03f1a9d89047114794429895d0783cd7190a0f15))
* **desktop:** sign the developer app with a stable local identity and relaunch it through its runner ([9847f02](https://gitlab.com/adea-ai/ade/adea/commit/9847f025b898d2071ba6645ea15f9712e6acab51))
* **desktop:** treat Escape in the macOS window picker as a cancel ([4c06828](https://gitlab.com/adea-ai/ade/adea/commit/4c06828a0b87bd999c9f8d675cc2311fb42105bd))
* **dev-view:** budget portable handoffs in bytes and stop nesting chained handoffs ([b3ddd63](https://gitlab.com/adea-ai/ade/adea/commit/b3ddd6320258f2fb3083871a93abdf87be553538))
* **release:** pin the repaired desktop publisher template ([1e30de4](https://gitlab.com/adea-ai/ade/adea/commit/1e30de4a6ae9b9ba5db97e14bf43ff3116f4380e))
* repair Adea qualification unit regressions ([b2addec](https://gitlab.com/adea-ai/ade/adea/commit/b2addecf4d4bebddb1991fefa4d6fab0c273bb62))
* **settings:** titles outrank their row app-wide ([1856c66](https://gitlab.com/adea-ai/ade/adea/commit/1856c665bf7c3afba1455dc326efb39ea8e76ecc))
* **test:** align Adea qualification with current workspace and server owners ([9194261](https://gitlab.com/adea-ai/ade/adea/commit/91942618bb5dd69253ce72bfd591ca429d66da1c))
* **ui:** keep full brand colors on non-sidebar App Library tiles ([7f22671](https://gitlab.com/adea-ai/ade/adea/commit/7f22671402c826c9013c1cf13b9d64ec7c033075))
* **workspace-ui:** make siderail icons reactive on update and dock tile actions on icon bottom edge ([63389c1](https://gitlab.com/adea-ai/ade/adea/commit/63389c1854e716db261a658a97e4c58cf8969892))
* **workspace-ui:** remove redundant In sidebar caption from App Library tiles ([b5a7fe4](https://gitlab.com/adea-ai/ade/adea/commit/b5a7fe49c60eb411cb4e97583387b0b3095bade5))
* **workspace-ui:** show the capture-a-window notice under its label ([afb3ed5](https://gitlab.com/adea-ai/ade/adea/commit/afb3ed5657a6a5efa828cf9a720b2466debf26c1))


### Tests

* **ci:** cover the Postgres service helper ([12996b2](https://gitlab.com/adea-ai/ade/adea/commit/12996b264206467e360e0df9fa46630fcccc9df0))
* cover the files measured by Adea qualification ([d31c4ac](https://gitlab.com/adea-ai/ade/adea/commit/d31c4ac97574fc88bdba8d4e2cc77f18f362b0f2))
* **web:** turn guest links on in the local Worker harness ([7c5111c](https://gitlab.com/adea-ai/ade/adea/commit/7c5111cd971572822697f0efea8a9f28008fe7ef))


### Maintenance

* **build:** raise desktop bundle cap for guest link settings ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409)) ([a4320cd](https://gitlab.com/adea-ai/ade/adea/commit/a4320cd927bb346ebbe08bf396aae395c814050c))
* **ci:** run the integration runner helpers on Effect ([5fab9e8](https://gitlab.com/adea-ai/ade/adea/commit/5fab9e8082ded5f260ab155ffe181bf8e3b01c8a))
* **ci:** run the Postgres service, JUnit and fresh-account gates on Effect ([64c1f0d](https://gitlab.com/adea-ai/ade/adea/commit/64c1f0d70d0a9e04cf7acb60bcba09ef2f9e8452))
* **database:** run the database and performance scripts on Effect ([c1fbf82](https://gitlab.com/adea-ai/ade/adea/commit/c1fbf829dbad5cfcd2c4c5e7b9c615f3c13e05e1))
* **deps:** bump @adea-ai/ui to 0.181.14 ([762bc5d](https://gitlab.com/adea-ai/ade/adea/commit/762bc5dd019f5dfb5458319767bbbca1cb868814))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.17.13 ([169126d](https://gitlab.com/adea-ai/ade/adea/commit/169126d804966d63bb80d7fd19a2c4eb5a3779d4))
* **deps:** update dependency adea-ai/ade/control-plane to v10.14.2 ([37aa56f](https://gitlab.com/adea-ai/ade/adea/commit/37aa56f5e0958df23194c0587f642165bf766300))
* **desktop:** move the live developer-app scripts into Effect host modules ([4f150c2](https://gitlab.com/adea-ai/ade/adea/commit/4f150c2f7b785c146c30d5ece1b2c7897654eadd))
* **dev-runtime:** run the Dev Runtime lanes and tooling on Effect ([043f648](https://gitlab.com/adea-ai/ade/adea/commit/043f648cec19155b3bb1b0d225fb297b79563818))
* **e2e:** run the e2e and smoke host scripts on Effect ([865b93f](https://gitlab.com/adea-ai/ade/adea/commit/865b93f94fd784ee20a544889c20ff95313c0e11))
* **evidence:** run the certification gates and readiness evidence on Effect ([b05bbca](https://gitlab.com/adea-ai/ade/adea/commit/b05bbca015a390b3be33caafa3e39e27ce5ed7fe))
* **installed-app:** run the installed-app acceptance lane on Effect ([ff2bad5](https://gitlab.com/adea-ai/ade/adea/commit/ff2bad57f519f3fce796e65212be70a9f3c863b2))
* **orchestration:** run orchestration host scripts on Effect ([c56a446](https://gitlab.com/adea-ai/ade/adea/commit/c56a446fd99b2f30e472053897de0fc6bad8ffa5))
* **release:** run publish, channel and version-prep scripts on Effect ([4a13840](https://gitlab.com/adea-ai/ade/adea/commit/4a13840c62701c28071cde28586c693161937c51))
* **scripts:** convert leftover JavaScript to TypeScript ([e46865d](https://gitlab.com/adea-ai/ade/adea/commit/e46865d44e9b788282b5f66cf8c2297491bf055e))
* **scripts:** run the build cache replay and desktop release checks on Effect ([20a5a62](https://gitlab.com/adea-ai/ade/adea/commit/20a5a628557ccdceb7c61ee9a59a69313c7d8586))
* **scripts:** run the checks and app catalog scripts on Effect ([f21f24a](https://gitlab.com/adea-ai/ade/adea/commit/f21f24aed8aa7bbf159305cff3ea5e1db6c657e3))
* **scripts:** run the TypeScript-only check and relay latency probe on Effect ([8f741ba](https://gitlab.com/adea-ai/ade/adea/commit/8f741ba4eb5173580550bd8b236d34dd8d7d3e2b))
* **tooling:** run the host tooling scripts on Effect ([603622d](https://gitlab.com/adea-ai/ade/adea/commit/603622d09e56fbac7c80c045456d75942031c8ce))
* **web:** point production at the private Control Plane origin ([aae7103](https://gitlab.com/adea-ai/ade/adea/commit/aae710372b51523426ad970aa353f9cf030e506c))

## [0.165.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.164.1...v0.165.0) (2026-12-18)


### Features

* **agents:** link Grok Bot and OpenAI dot in signed-in workspaces ([33c8efc](https://gitlab.com/adea-ai/ade/adea/commit/33c8efc58b5b81decab9b4cb9a52b6186472609b))
* **app-library:** kanban.card slot drawn from an app's component tree ([c1f80aa](https://gitlab.com/adea-ai/ade/adea/commit/c1f80aabf02a2b0374c8b82573d1df42fc7f2125))
* **app-library:** personal apps with live reload, agent guide and safe mode ([980e40d](https://gitlab.com/adea-ai/ade/adea/commit/980e40dca34d56137b6646bdc6dcf87dc817f3da))
* **app-library:** publisher trust, Full access switch and app policy ([2e2b96e](https://gitlab.com/adea-ai/ade/adea/commit/2e2b96eddf07f0ed21b61f7ce960e756b24c2794))
* **app-library:** sandbox downloaded apps' helpers on Windows ([cecaf40](https://gitlab.com/adea-ai/ade/adea/commit/cecaf40d1fc27e5785bc3592b1656f9da2225cae))
* **app-library:** share an app as a package or by its link ([8a32e8d](https://gitlab.com/adea-ai/ade/adea/commit/8a32e8dfefed5a0eb872ff10077786f4af322de7))
* **app-library:** Shift-at-start safe mode, top bar and file icon slots, no cloud metadata for network:* ([f425e55](https://gitlab.com/adea-ai/ade/adea/commit/f425e5506330cbe8a2a4cbc3ef820dcdded5b285))
* **app-sdk:** enable left sidebar region for installed apps ([b4a01fc](https://gitlab.com/adea-ai/ade/adea/commit/b4a01fcc5991c776bceb6951b0eb76fb59b085cb))
* **web:** sweep ended guest links on an hourly Worker cron ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409) F1) ([c7f7161](https://gitlab.com/adea-ai/ade/adea/commit/c7f7161f1783a7f5b9d89f67cd9627a78e5326d1))
* **workspace-ui:** label a used guest suggestion as guest-originated ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409) F3) ([56a17a7](https://gitlab.com/adea-ai/ade/adea/commit/56a17a77aba64143c925be599171505734707878))


### Bug Fixes

* **app-library:** keep catalog tiles reactive on install and theme installed SVG icons ([4e93a8b](https://gitlab.com/adea-ai/ade/adea/commit/4e93a8b6a6e2d8a5f2d6883b4956467a7d7ea733))
* **build:** make room in the desktop client cap for the Windows sandbox button ([d1f318b](https://gitlab.com/adea-ai/ade/adea/commit/d1f318bbf1c54402cf59977d647a5ba2e97b5fc9))
* **build:** re-measure the desktop client total cap on main ([746fcaf](https://gitlab.com/adea-ai/ade/adea/commit/746fcaf6fd22200541ffe7acbef2648e4bf9af4d))
* **deps:** update adea-ai design system ([3e892cc](https://gitlab.com/adea-ai/ade/adea/commit/3e892cc0918da5cd1a00a8daac1edcb30b977d56))
* **deps:** update dependency @adea-ai/contracts to v5.4.2 ([a6ae422](https://gitlab.com/adea-ai/ade/adea/commit/a6ae422e1870208238e5176121eefea8faf1ccba))
* **desktop:** Adea won't open (onCleanup inside onSettled at start) ([665e549](https://gitlab.com/adea-ai/ade/adea/commit/665e549ee0c1392441c95b6073cb36c5169d0c8b))
* **desktop:** cancel window capture picker and toast on pop-out window limit ([2950438](https://gitlab.com/adea-ai/ade/adea/commit/295043804dd2a01da4d9c800318f34d0dd56dd8f))
* **desktop:** preserve platform path boundaries in the sidecar relay ([a7e4333](https://gitlab.com/adea-ai/ade/adea/commit/a7e433385a68dfb83360530e7bbd174129b8814a))
* **desktop:** task folder base and leftovers, prompt link draft, Linux editors and terminals ([0a1238e](https://gitlab.com/adea-ai/ade/adea/commit/0a1238e8be160770a6f36d62409d925b46c11906))
* **dev-view:** compare, switch and fork follow-ups from the omarchy re-run ([dd71651](https://gitlab.com/adea-ai/ade/adea/commit/dd71651c998cc9acf476954958997fa170154225))
* **dev-view:** device-check fixes for groups, pop-out drafts, sleep and providers ([1491d44](https://gitlab.com/adea-ai/ade/adea/commit/1491d443f00e46355e4920adb7667f30e7149649))
* **dev-view:** drop the duplicate machine marks on Dev sidebar rows ([c13c34f](https://gitlab.com/adea-ai/ade/adea/commit/c13c34ff542f03a2ef1a03f39285a3c1a9328b6d))
* **dev-view:** guard terminal attach files button against double-insert ([b713ba6](https://gitlab.com/adea-ai/ade/adea/commit/b713ba66ff3629283a87ddc356bd08e32b3a78db))
* **dev-view:** pop a session out from its tab; unchecked harnesses never read Unhealthy ([12bfead](https://gitlab.com/adea-ai/ade/adea/commit/12bfeadb4313950efd564cc264420a0147562ca9))
* **dev-view:** switch, fork and compare handoffs reach terminal agents, open the new session, and surface approvals ([725ee89](https://gitlab.com/adea-ai/ade/adea/commit/725ee892c6c304bee4bb7bda0c8c091d6d6efa23))
* **dev:** compare starts the picked model, the typing pane owns input, sessions named by harness ([1202bb2](https://gitlab.com/adea-ai/ade/adea/commit/1202bb28cfa04a3b480fb0371dd59c85c7987595))
* **dev:** MCP config via session file, agent-only session commits, note typing ([6036f14](https://gitlab.com/adea-ai/ade/adea/commit/6036f14aeea83b5607f8e708b2b839e2d5b8f213))
* **dev:** pop-out leaves the main window typable, harness names on Arch, Sleep after the first prompt, live Compare ([7757fe9](https://gitlab.com/adea-ai/ade/adea/commit/7757fe9c5bf92a078433786b8418d7e5ac029f5d))
* **dev:** Sleep in session menus, woken chats keep history, closed pop-out leaves terminal typable, Send review always answers ([5ca73a1](https://gitlab.com/adea-ai/ade/adea/commit/5ca73a10f2c2d80ddf379a9eeec9c698e9a86e49))
* **dev:** woken chats follow their generation, idle sleep for the whole workspace, typed review notes, session toasts leave with their chat ([6ccdca0](https://gitlab.com/adea-ai/ade/adea/commit/6ccdca01ab92e3056ae983ebce43b981f8d838b3))
* **release:** fetch pinned Zig from community mirrors on hosted Windows builds ([202d6fb](https://gitlab.com/adea-ai/ade/adea/commit/202d6fb4681cb651b45d9763122903cf21fe3c2b))
* **ui:** align siderail scrollbar flush to rail edge without shifting icons ([1f0c840](https://gitlab.com/adea-ai/ade/adea/commit/1f0c840d619e89df8fd79df0a66f1207535bbdad))
* **web:** export ShieldOff from the lucide dev shim ([991c94e](https://gitlab.com/adea-ai/ade/adea/commit/991c94eb67d7202ab21ab300bfa11f7710037e51))
* **workspace-ui:** keep App Library in main rail below scrolling app list ([00c0c0d](https://gitlab.com/adea-ai/ade/adea/commit/00c0c0dccdb265da0bd2d8d8e14d7ec9a3490ef1))
* **workspace-ui:** place installed app uninstall button below sidebar toggle ([ccb3614](https://gitlab.com/adea-ai/ade/adea/commit/ccb36145f9417303a875862b201875b4748057fb))
* **workspace-ui:** scope siderail scroll to app list and pin App Library above Plugins ([991ec4f](https://gitlab.com/adea-ai/ade/adea/commit/991ec4f97df44a03c73739c7a995d9d75513725a))
* **workspace-ui:** send a conversation delete outside the toast's cleanup ([7a0be49](https://gitlab.com/adea-ai/ade/adea/commit/7a0be49e7cf0d34c7151e5b570ce8920dfc068c5))


### Documentation

* **security:** guest access threat model ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409)) ([07c81b7](https://gitlab.com/adea-ai/ade/adea/commit/07c81b70c485a14395c324892e091647c0dbc92a))


### Tests

* **checks:** mirror the grown Dev View gzip budget in its test ([75e795c](https://gitlab.com/adea-ai/ade/adea/commit/75e795c538b0512d625437edb9f59a423b1852a2))
* **desktop:** align Git default and compressed bundle qualification contracts ([6975967](https://gitlab.com/adea-ai/ade/adea/commit/6975967e3f6d65e2176b53bb42ebaeba650b27d7))
* **e2e:** a reloaded tab lists no conflict it did not write ([4e57c5f](https://gitlab.com/adea-ai/ade/adea/commit/4e57c5f43b209a1796a4f735ba0dc054691367e2))
* **e2e:** find App Library below the rail's view group in the Rail page object ([e634033](https://gitlab.com/adea-ai/ade/adea/commit/e634033b2cb4e987183d181e26757a7e5982163c))
* **e2e:** find the selected App Library outside the workspace views group ([18ccec0](https://gitlab.com/adea-ai/ade/adea/commit/18ccec07579a45b481bd58c58ba43d82c2f3d292))
* **e2e:** give the navigation harness client canLinkExternalAgents ([f7efac4](https://gitlab.com/adea-ai/ade/adea/commit/f7efac421556cc20c8ec018580a93d401ea78a24))


### Maintenance

* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.17.10 ([293c18b](https://gitlab.com/adea-ai/ade/adea/commit/293c18bada707ee17afa48ad3cd6e2a244077869))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.17.12 ([923c6b6](https://gitlab.com/adea-ai/ade/adea/commit/923c6b6f4ad01ffc8a5ac1fb6ec28c4230017953))
* **tooling:** map the dev-view file-icons entry point ([8de58bb](https://gitlab.com/adea-ai/ade/adea/commit/8de58bb0ed76b34b7096c1477f31dd07b6df0cfe))

## [0.164.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.164.0...v0.164.1) (2026-12-17)


### Bug Fixes

* **desktop:** use Windows system tar for Herdr Core ZIPs ([15cd323](https://gitlab.com/adea-ai/ade/adea/commit/15cd323de2664b39e4884a8715d42be8b3778fbe))

## [0.164.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.163.0...v0.164.0) (2026-12-17)


### Features

* **app-library:** hide From Adea section and allow sidecar loopback frames ([e07a500](https://gitlab.com/adea-ai/ade/adea/commit/e07a5007aa44f227950ec9d2921964cfba4f0b6c))
* **dev-view:** add terminal password input and Hyprland pane shortcuts ([d1a1b9e](https://gitlab.com/adea-ai/ade/adea/commit/d1a1b9e53c52bb9bf9316ec1c49258f73be17d7f))
* **dev-view:** back to the last pane or tab (Hyprland focuscurrentorlast) ([d56306f](https://gitlab.com/adea-ai/ade/adea/commit/d56306f66dca581dc47b2a90981a1e1292c03760))
* **dev:** launch defaults for every harness (skip permissions, full screen, extra flags) ([9efa2ac](https://gitlab.com/adea-ai/ade/adea/commit/9efa2ac223924769abba808932f6a972cb1c2226))
* **plugins:** draw plugin logos from the harness icon pack ([acae719](https://gitlab.com/adea-ai/ade/adea/commit/acae71980b79c2be8556fe0c7d2459dd15349b5f))


### Bug Fixes

* **agents:** restore provider card contrast and refresh screenshots ([28e9ed3](https://gitlab.com/adea-ai/ade/adea/commit/28e9ed3d81526c8a3cef9316ba171bed08b8667e))
* **app-library:** one-line uninstall dialog, app summary in dialogs, uninstall beside the sidebar toggle ([f4cb068](https://gitlab.com/adea-ai/ade/adea/commit/f4cb0681fe7d9cd680e04e0588761a5efd5e8856))
* **chat:** remove Continue in chat, which ended the agent's terminal ([378a4c6](https://gitlab.com/adea-ai/ade/adea/commit/378a4c668478625a378cce683f39fa909f1c38cf))
* **chat:** show the transcript gap as a toast again ([41d01e0](https://gitlab.com/adea-ai/ade/adea/commit/41d01e0794015a8db7e2a548ef8abc262943c84f))
* **ci:** resolve source exports in Cloudflare preview tests ([ae9c44e](https://gitlab.com/adea-ai/ade/adea/commit/ae9c44e289b623f700650756346f14cc1c3c8d9c))
* **cli:** manage Windows Firewall TCP 3290 rule for Direct service install ([c06df18](https://gitlab.com/adea-ai/ade/adea/commit/c06df185fcd4ecfb190529ece35216b6f6a298f0))
* **deps:** qualify UI 0.181.9 within desktop budgets ([bac325f](https://gitlab.com/adea-ai/ade/adea/commit/bac325f940f4699aa09e142451a344fe025f4d77))
* **deps:** take @adea-ai/ui 0.181.7 for 50% wider toasts ([034860f](https://gitlab.com/adea-ai/ade/adea/commit/034860fe3aace6ce6f82b91d31d6fce8ad0dd0da))
* **dev-view:** avoid sandbox split-pane prompt hang and stale chat surface ([215d715](https://gitlab.com/adea-ai/ade/adea/commit/215d715d7dc8916adfc8ccb5d6586dfb210bfd0c))
* **dev-view:** confirm only massive pastes and prevent double paste ([6e25611](https://gitlab.com/adea-ai/ade/adea/commit/6e25611dfa67b63ea07257a501414fc8b6087dc3))
* **e2e:** align Adea qualification with current notices ([de5529b](https://gitlab.com/adea-ai/ade/adea/commit/de5529bcc0c350a5e891506f16eee0ad14fb2005))
* **e2e:** verify GitLab source-control notifications ([ca6f432](https://gitlab.com/adea-ai/ade/adea/commit/ca6f432067f811c5c6a3e779d7e25a4beba3a6de))
* **machines:** reconnect and re-read the workspace when the desktop signs in after a device-local start ([3ffb6f6](https://gitlab.com/adea-ai/ade/adea/commit/3ffb6f657c94ecda1ca16f304bf49848cf35a4c6))
* **plugins:** serve mirrored plugin logos from main/catalog-assets ([9034d74](https://gitlab.com/adea-ai/ade/adea/commit/9034d74efdc87cbdeed58edd8745f2fd1928d842))
* register plugin mark in the generated entry-point map ([d3caf9e](https://gitlab.com/adea-ai/ade/adea/commit/d3caf9ec63d07b16d1f92684f2d7e864dce39cf1))
* **ui:** keep persistent status regions mounted ([cdb27cd](https://gitlab.com/adea-ai/ade/adea/commit/cdb27cdbe9b515127c1094691d2e72c7a98115f0))
* **ui:** one loading rule app-wide, Dev opens behind the loading bar ([88bac60](https://gitlab.com/adea-ai/ade/adea/commit/88bac60517ec730a72696b8ae115c273d848dd47))
* **ui:** toast appear-and-clear status notices; tighten no-inline-alerts ([f668241](https://gitlab.com/adea-ai/ade/adea/commit/f66824158ba65cda99f9353e2345840748805789))
* **workspace:** Grok Bot and OpenAI dot cards stay in signed-in workspaces ([a84862a](https://gitlab.com/adea-ai/ade/adea/commit/a84862a0dc0c7ca05e56aca8aa36fec7df1af4ee))
* **workspace:** Home drag keeps its source, provider cards stay until connected, row menus under their button ([d186a03](https://gitlab.com/adea-ai/ade/adea/commit/d186a03e13e05098f89ac346655ac359c7cbc57e))
* **workspace:** Home drop place, responsive columns, Agents sidebar, Threads and Connect feedback ([21ddef7](https://gitlab.com/adea-ai/ade/adea/commit/21ddef79df149703a4fb281ea36efddc11c74ba0))
* **workspace:** ship provider marks as static SVG assets ([77749d7](https://gitlab.com/adea-ai/ade/adea/commit/77749d71442d387c94a00004563d5f2c6436f451))


### Tests

* align Linux browser snapshots with verified fleet baselines ([a8b9fec](https://gitlab.com/adea-ai/ade/adea/commit/a8b9fec404e9a2c956cf16516495aaa50cf63a00))
* **shortcuts:** move app.search to a free chord in the rebinding tests ([3ea2d01](https://gitlab.com/adea-ai/ade/adea/commit/3ea2d019dbb22051614a23605672a46291f25c01))
* **web:** align browser fixtures with visible notices and layout ([b8d8db8](https://gitlab.com/adea-ai/ade/adea/commit/b8d8db8c53daf288811d3d40b08644681583c43a))
* **web:** scope chat history failure to the toast stack ([adf79b4](https://gitlab.com/adea-ai/ade/adea/commit/adf79b45aa84596d85251bcd9feeafab7562253e))
* **web:** verify update status through the toast ([2086d6c](https://gitlab.com/adea-ai/ade/adea/commit/2086d6c73fc086c2627d22adc9b525774a15e3fd))
* **workspaces:** verify archive toasts after the UI update ([d33a9d9](https://gitlab.com/adea-ai/ade/adea/commit/d33a9d98354598f4d16b805c1192591d64471454))

## [0.163.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.162.0...v0.163.0) (2026-12-17)


### Features

* **agent-view:** one New conversation entry with a default Agent and a pick of the others ([8646cfe](https://gitlab.com/adea-ai/ade/adea/commit/8646cfe55ab2a8d7b47d17745c733b7ef07fa8c7))
* **agents:** status and Lead in card corners, bigger logos, no project/profile lines ([0d291e4](https://gitlab.com/adea-ai/ade/adea/commit/0d291e43e6bc65422d45cade0948dda3e9e82661))
* **desktop:** add a client-only Direct Dev launch ([7de82cd](https://gitlab.com/adea-ai/ade/adea/commit/7de82cd4aa4807dcdb3f5e7e3006c496aaa1b124))
* **desktop:** expose client-only mode in machine settings ([8ec1ed9](https://gitlab.com/adea-ai/ade/adea/commit/8ec1ed9980a1c390393126b9563c5be33b3ae3c3))
* **desktop:** prompt links, guest links and remote Dev control, provider accounts and user workflows ([d854fc7](https://gitlab.com/adea-ai/ade/adea/commit/d854fc7cc3608c7c0f30c98ab7c77203bba9a6ac))
* **dev-runtime:** attribute host ports to verified session terminals ([79cce0f](https://gitlab.com/adea-ai/ade/adea/commit/79cce0f9f4464d59546a553c87184d9c990c8c5f))
* **dev-runtime:** carry authenticated preview streams over Direct Dev ([6ac61c4](https://gitlab.com/adea-ai/ade/adea/commit/6ac61c4dedf27ee0e5f4eacd162cbf9d6a4153d9))
* **dev-runtime:** confirm and revalidate Direct placement starts ([ca51201](https://gitlab.com/adea-ai/ade/adea/commit/ca5120184a3fa32df63e02c8c5fe9b188b646cfa))
* **dev-runtime:** observe eligible Direct placement checkouts ([6b123aa](https://gitlab.com/adea-ai/ade/adea/commit/6b123aab484bc0a7a7fe61ad38c21465481f8df9))
* **dev-runtime:** open paired session previews in the desktop browser ([55c4383](https://gitlab.com/adea-ai/ade/adea/commit/55c43832632e46f0b5954ca1609e8899a5cf679d))
* **dev-runtime:** preview Docker Sandbox loopback services ([57ebd2c](https://gitlab.com/adea-ai/ade/adea/commit/57ebd2c3ff7f7c852027be860b3f8de5099eb064))
* **dev-runtime:** rank Direct session placement with Control Plane ([76152ea](https://gitlab.com/adea-ai/ade/adea/commit/76152ea6df094a07dcf34591bf0e77474f375973))
* **dev-view:** compare and choose a Direct session host ([f73b957](https://gitlab.com/adea-ai/ade/adea/commit/f73b9576dc69312a9f8abcb303520bfcb2f9d8ab))
* **dev-view:** session sleep and groups, review notes and attribution, project actions and task folders ([dfc7850](https://gitlab.com/adea-ai/ade/adea/commit/dfc78501c15a39a355cdc5ccd14759edc20329ec))
* **home:** color ground by default, three widget columns, floating-card drag and drop ([ad622c4](https://gitlab.com/adea-ai/ade/adea/commit/ad622c403c8e73afc61f8ab5818cee71ab7c1d37))
* **machines:** set up Adea Server over Windows OpenSSH ([3fa5d90](https://gitlab.com/adea-ai/ade/adea/commit/3fa5d907f0589509a8c7c72a001c4b15b494c0ae))
* **workflows:** run agent steps on this computer, with step evidence, pause, approvals and webhooks ([253c803](https://gitlab.com/adea-ai/ade/adea/commit/253c80318c64180b5a0f4f94963ace7413e7f284))
* **workspace:** move Telegram setup to Settings › Connections and tidy the Agents header ([1c808d1](https://gitlab.com/adea-ai/ade/adea/commit/1c808d1328cb98f94f530b4b68955de994445d18))


### Bug Fixes

* **agent-view:** New conversation chevron name + e2e baselines for !1674/!1677 ([9249620](https://gitlab.com/adea-ai/ade/adea/commit/9249620425f82f65af46b6d90bd45a509ca2f1e2))
* **chat:** dispose history without publishing during unmount ([da7949e](https://gitlab.com/adea-ai/ade/adea/commit/da7949efe9ecf9645890def308f509325b8bf566))
* **chat:** keep reconnect notices clear of controls ([bfef996](https://gitlab.com/adea-ai/ade/adea/commit/bfef99629fc884c314526802b480e5e6fab64e90))
* **chat:** preserve the restored transcript position ([d134d4c](https://gitlab.com/adea-ai/ade/adea/commit/d134d4c6311c2bdb150ba1dc2756c1f25dbc61fc))
* **cli:** assign new Windows Pi stores to the host account ([17b914e](https://gitlab.com/adea-ai/ade/adea/commit/17b914eff6a8a4c5f61208dfc1ef44b25636d341))
* **cli:** bound headless Herdr socket paths ([d2f8fe4](https://gitlab.com/adea-ai/ade/adea/commit/d2f8fe424bddb064fd15f0f10f6d79b169cfc806))
* **cli:** detect missing lsof before Linux service install ([1a039ad](https://gitlab.com/adea-ai/ade/adea/commit/1a039adc3a5d7a1aca5f8582b09184662603d6c7))
* **cli:** register Windows services for the current token user ([25b0506](https://gitlab.com/adea-ai/ade/adea/commit/25b050625d00b1ea89c7f864c403d5c1647e4774))
* **cli:** resolve the Windows launcher through PATH ([f5bd25c](https://gitlab.com/adea-ai/ade/adea/commit/f5bd25ce9c9dda6ea2ef154001865ee9f3828020))
* **cli:** stop Windows serve cleanly before service restart ([9672878](https://gitlab.com/adea-ai/ade/adea/commit/9672878b8949a4e6751b7c97f7dd87d2a0803417))
* **deps:** adopt UI 0.181.3 within desktop bundle budgets ([589bc08](https://gitlab.com/adea-ai/ade/adea/commit/589bc081df2570ebc090dab569646a6ef6409931))
* **deps:** update adea-ai design system ([7776348](https://gitlab.com/adea-ai/ade/adea/commit/777634838fb444330f2db9045ffc929629527392))
* **desktop:** construct paired preview from its loopback listener ([13f203a](https://gitlab.com/adea-ai/ade/adea/commit/13f203ac9583760a316dfa57f8efe929c894526a))
* **desktop:** fade new pop-out windows and share unsent drafts across windows ([bb61532](https://gitlab.com/adea-ai/ade/adea/commit/bb61532b8ff2a23b6842588e68d4e660af4b6f89))
* **desktop:** keep HTTP connections available for pop-out windows ([a0a0bef](https://gitlab.com/adea-ai/ade/adea/commit/a0a0bef462fd994217401d54a1a61751af7fedfb))
* **desktop:** keep window capture cleanup in the component scope ([748f5a1](https://gitlab.com/adea-ai/ade/adea/commit/748f5a1fc19df72cfb5267a5ed128ac6bf92a29a))
* **desktop:** repair database proof and chat bundle qualification ([ad8b045](https://gitlab.com/adea-ai/ade/adea/commit/ad8b045c8480a7d6c29e745e7c03d16d0b5292c7))
* **desktop:** stabilize route failover and managed search checks ([75e629c](https://gitlab.com/adea-ai/ade/adea/commit/75e629ccb072d094d568ad570f4a9e8d1df90604))
* **dev-runtime:** align machine onboarding with client-only mode ([635b260](https://gitlab.com/adea-ai/ade/adea/commit/635b26067a11cf97de3ace8d99a3f685547851c7))
* **dev-runtime:** back off timed-out device seed access ([bd703d7](https://gitlab.com/adea-ai/ade/adea/commit/bd703d7c65905ca1c7ad2d5a26284cf11b2675cf))
* **dev-runtime:** close retired preview exchanges ([539de94](https://gitlab.com/adea-ai/ade/adea/commit/539de9493c4c70f029c98e9a7b8328b1a43c8f20))
* **dev-runtime:** fall back to Linux /proc for port discovery when lsof is absent ([61f748c](https://gitlab.com/adea-ai/ade/adea/commit/61f748c163bcaf9f06f2dea7ef7e6731d134048a))
* **dev-runtime:** keep paired terminal replay bounded and ordered ([1ae8156](https://gitlab.com/adea-ai/ade/adea/commit/1ae81568126badc6d6fe0b4a115fa5ba9642c2aa))
* **dev-runtime:** preserve Direct placement refusal details ([3185b23](https://gitlab.com/adea-ai/ade/adea/commit/3185b236cba01684a37f6a73b2317fafe2a349b9))
* **dev-runtime:** report unavailable Direct Dev endpoints ([c248144](https://gitlab.com/adea-ai/ade/adea/commit/c24814410b501977b9f6135e44eefab3dead4a16))
* **dev-runtime:** reserve capacity during Direct placement starts ([f858df3](https://gitlab.com/adea-ai/ade/adea/commit/f858df36bd31cbe2d27ba2b92f5b50faae422a95))
* **dev-runtime:** support Git 2.23 checkout commits ([65abb14](https://gitlab.com/adea-ai/ade/adea/commit/65abb14d0e3a987f6357438a02b436d6f17e92c0))
* **dev-runtime:** support parallel sandbox preview traffic ([9fc27f7](https://gitlab.com/adea-ai/ade/adea/commit/9fc27f707cc4e74b657558dca5ece670c3a653e4))
* **dev-runtime:** wait for bounded Direct harness starts ([c3cbc27](https://gitlab.com/adea-ai/ade/adea/commit/c3cbc27b48238bc21bd1c8e0c68f50c2433be424))
* **dev-view:** complete workspace teardown without reactive errors ([a707436](https://gitlab.com/adea-ai/ade/adea/commit/a707436d5740ceb9079f6cb4f712ab0bf9f36614))
* **dev-view:** honor explicit placement choices and fence comparisons ([453f7c1](https://gitlab.com/adea-ai/ade/adea/commit/453f7c12e3dbe4291bb217c3f46050d878c87b50))
* **dev-view:** keep command palette code out of the path picker ([fd5fc9b](https://gitlab.com/adea-ai/ade/adea/commit/fd5fc9b8e521dbf19dd1e5edab14cbacc57a5ee1))
* **dev-view:** keep Direct pairing available while machine access loads ([bf6d159](https://gitlab.com/adea-ai/ade/adea/commit/bf6d159310b47cbc2229fc10768182d23f531f48))
* **dev-view:** keep guest client-only machine settings local ([2891bff](https://gitlab.com/adea-ai/ade/adea/commit/2891bffe47da47379640fc56a2795a696971a678))
* **dev-view:** keep Machines on the narrow runtime import ([29c79c3](https://gitlab.com/adea-ai/ade/adea/commit/29c79c37e70f80ff7c493c8649af8dd75bd9dde1))
* **dev-view:** recover lost desktop terminal viewers ([5adb0f7](https://gitlab.com/adea-ai/ade/adea/commit/5adb0f7f1ee24582b85a19a9c918d62064b184a6))
* **dev-view:** refit terminals whose cell size changed after the fit ([bc3c196](https://gitlab.com/adea-ai/ade/adea/commit/bc3c1961efdce3582353388dff70993aadffa045))
* **dev-view:** release preview leases on session disposal ([6aecb78](https://gitlab.com/adea-ai/ade/adea/commit/6aecb78b1f3d111487e39b39a414ec1cdab7ce13))
* **dev-view:** verify paired terminal input receipts ([dd87757](https://gitlab.com/adea-ai/ade/adea/commit/dd87757f1db8e9e557876433e5924b5c3fc08df4))
* feedback is a toast, never an inline alert that shifts the view ([1d22c28](https://gitlab.com/adea-ai/ade/adea/commit/1d22c289bd21d6d87c13b8ee7eb14d44a9d37144))
* **machines:** expire stale direct route health ([caf3451](https://gitlab.com/adea-ai/ade/adea/commit/caf3451fad59631ab643e5b473e0864ff0666cb4))
* **machines:** serialize SSH service changes per machine ([17c96eb](https://gitlab.com/adea-ai/ade/adea/commit/17c96eb493c682faacb409b3d018769166784305))
* **machines:** strip internal SSH_ASKPASS wrapper from Herdr Core error messages ([f2f3f3a](https://gitlab.com/adea-ai/ade/adea/commit/f2f3f3aa3cdce5962d7857c0d2b6dc78f4ffc9e8))
* **tooling:** regenerate the workspace entry-point map ([f6c2e68](https://gitlab.com/adea-ai/ade/adea/commit/f6c2e6857778af17a0572e61e5f7a078edc46070))
* **ui:** move remaining alerts to toasts ([f066b8a](https://gitlab.com/adea-ai/ade/adea/commit/f066b8aecfb4e7f2016921d801e9dcac86db66b3))
* **ui:** retire unused feedback styles and style the members heading ([1e0e8b1](https://gitlab.com/adea-ai/ade/adea/commit/1e0e8b193f48a99df2e2fbcd921c90dc4180ce90))
* **ui:** use shared spacing tokens for the workspace skeleton ([33708b3](https://gitlab.com/adea-ai/ade/adea/commit/33708b30f2780581e3ee7900933451ac90b6e716))
* **web:** announce the root error with managed focus ([6f3cc06](https://gitlab.com/adea-ai/ade/adea/commit/6f3cc06dcf4410e4dedd72d506274d2c02be41f0))
* **web:** guest links security review fixes ([#409](https://gitlab.com/adea-ai/ade/adea/issues/409)) ([31b3032](https://gitlab.com/adea-ai/ade/adea/commit/31b303211af6482e579070d2a2b4c2f451add15e))
* **workspace:** keep Telegram dialog in its settings bundle ([7c7aa5b](https://gitlab.com/adea-ai/ade/adea/commit/7c7aa5b400b7e42eb24042ddbd8890ccdcc2cd72))


### Performance

* **desktop:** compress the optional chart chunk ([c814c8c](https://gitlab.com/adea-ai/ade/adea/commit/c814c8c61b2112abcba35756b47206459f97da8c))
* **dev-view:** defer paired placement follow-up ([e05e142](https://gitlab.com/adea-ai/ade/adea/commit/e05e142102de600998082172516b129da62ebf79))
* **machines:** return first verified Direct route and race pairing hello ([c3bcd19](https://gitlab.com/adea-ai/ade/adea/commit/c3bcd190c358d09ba3b4daeb8b1980e29a09a1ca))


### Tests

* **desktop:** pin the current native desktop contracts ([dee202b](https://gitlab.com/adea-ai/ade/adea/commit/dee202b7b2322f200a70a150f2ca584bd3b22b2d))
* **dev-runtime:** follow the shared registration boundary ([95fa06d](https://gitlab.com/adea-ai/ade/adea/commit/95fa06de975b1e5303738437cc5da34472355eec))
* **e2e:** expect Providers and Agent customization outcomes as toasts ([56524ab](https://gitlab.com/adea-ai/ade/adea/commit/56524ab1f0eda45fe267e01abf968440767a4306))
* **herdr:** use a socket-safe temp path for Core fixtures ([f084b2d](https://gitlab.com/adea-ai/ade/adea/commit/f084b2d48a2bcb30495e27311bb329b45c4b54ff))
* **qualification:** repair Adea coverage and browser fixtures ([dbf318b](https://gitlab.com/adea-ai/ade/adea/commit/dbf318b78021ad147273d49828788617dc73ad59))
* **visual:** reflect the Agents card spacing update ([41f1f6d](https://gitlab.com/adea-ai/ade/adea/commit/41f1f6d4747de8c99cce7ba7eb9baf2a8713510d))
* **workspace:** assert reorder failures in notifications ([636c0f3](https://gitlab.com/adea-ai/ade/adea/commit/636c0f3f4861aedf2fa5cab691f4a90cb3c7e359))
* **workspace:** observe toasts without replacing the renderer ([7b505e3](https://gitlab.com/adea-ai/ade/adea/commit/7b505e3e13af6642db9ecf63ca4143678c85e3fe))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.10.3 ([762e640](https://gitlab.com/adea-ai/ade/adea/commit/762e6404e0b921cf5a5b5b9d0861ad40bd02f02c))

## [0.162.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.161.0...v0.162.0) (2026-12-16)


### Features

* **agents:** connect owned agents to private Telegram chats ([b1ba4f6](https://gitlab.com/adea-ai/ade/adea/commit/b1ba4f6fb938a9b0471ae77be0c0c8aca76b1e0c)), refs [#408](https://gitlab.com/adea-ai/ade/adea/issues/408)
* **agents:** show every external agent connection on the Agents page ([9622100](https://gitlab.com/adea-ai/ade/adea/commit/962210095555fbaccf67d5e4aacea21b49e678b4))
* **cli:** allow direct Dev pairing on enrolled headless servers ([54510bd](https://gitlab.com/adea-ai/ade/adea/commit/54510bd121b626b1036bd60bd1e180d4197d1fa4))
* **desktop:** pop-out windows for Dev projects and sessions, and window capture to a chat draft ([50a920d](https://gitlab.com/adea-ai/ade/adea/commit/50a920dbab222986db5fbe10e03bcf88d4dab313))
* **dev-runtime:** close paired terminals on their owning host ([18f97ed](https://gitlab.com/adea-ai/ade/adea/commit/18f97edcebef57b5490e889a9decb89d6d137204))
* **dev-runtime:** commit staged changes on paired checkouts ([b26a399](https://gitlab.com/adea-ai/ade/adea/commit/b26a399bdacfc62f646d6692c47913eb2061eaad))
* **dev-runtime:** discover ports in the selected Sandbox guest ([2772aac](https://gitlab.com/adea-ai/ade/adea/commit/2772aac92195fc249b0b343662cf288c146fa0ba))
* **dev-runtime:** inspect paired Herdr terminal processes ([209d76f](https://gitlab.com/adea-ai/ade/adea/commit/209d76f32f1ff308decb71f48bccfae5dd214b27))
* **dev-runtime:** mutate Git index in paired Sandbox sessions ([0200a37](https://gitlab.com/adea-ai/ade/adea/commit/0200a37e585d979348f46ebebb427549b84c0555))
* **dev-runtime:** preview files from paired sandbox guests ([45db1fb](https://gitlab.com/adea-ai/ade/adea/commit/45db1fbd36b48aa6141d78950720ac9b7ebcb8ad))
* **dev-runtime:** refresh paired panes from worktree watcher revisions ([b091214](https://gitlab.com/adea-ai/ade/adea/commit/b091214c94236aa955403adaa795bc6c99ff52ab))
* **dev-runtime:** restart stopped paired sandbox sessions safely ([2783516](https://gitlab.com/adea-ai/ade/adea/commit/278351667c4d8c570aa90eef13e26527ca2e8c55))
* **dev-runtime:** save files in paired Sandbox sessions ([bf6363d](https://gitlab.com/adea-ai/ade/adea/commit/bf6363dac55eb0f5dd68be62838f9447de127a10))
* **dev-runtime:** scope paired resource reads to a Dev session ([566d674](https://gitlab.com/adea-ai/ade/adea/commit/566d674ba1836548f6d2b621e8c61e95d79bb7cf))
* **dev-view:** switch agent, fork from turn and compare agents ([de02597](https://gitlab.com/adea-ai/ade/adea/commit/de025973e5e820ac0d449bc106127bed3d45441d))
* **machines:** group remote routes by verified host identity ([f179a88](https://gitlab.com/adea-ai/ade/adea/commit/f179a88843dc83324be39862f4c745e16a2c08db))
* **machines:** show verified direct route diagnostics ([685c293](https://gitlab.com/adea-ai/ade/adea/commit/685c2934c7cbbfb2884eff1f393f785d50342f5b))
* **machines:** verify new direct addresses on reconnect ([06db0d6](https://gitlab.com/adea-ai/ade/adea/commit/06db0d6321dc595126dc58879d486a47bc43cf6b))


### Bug Fixes

* **dev-runtime:** close published Sandbox ports with the session ([4e1e285](https://gitlab.com/adea-ai/ade/adea/commit/4e1e28592e063ffd59e6377ae7ddaa2369f73f2b))
* **dev-runtime:** fence paired sandbox reads to their guest generation ([608ae16](https://gitlab.com/adea-ai/ade/adea/commit/608ae16e1e2983deb0ccb1b69705a91e20c2fb6a))
* **dev-view:** draw the Chat UI first run like Agent view's new conversation ([6bc771f](https://gitlab.com/adea-ai/ade/adea/commit/6bc771ff34c295bc622e5cfea8e483285d5ba10c))
* **machines:** configure Dev Runtime in direct server setup ([145b594](https://gitlab.com/adea-ai/ade/adea/commit/145b5946b29b5bb693eb50ae9e3d90dd9bd613c2))
* **machines:** recover direct routes without replaying commands ([46ef0eb](https://gitlab.com/adea-ai/ade/adea/commit/46ef0ebfaf039946ea986bae71da30bfd6f68077))
* prune old leftover views (Dev chat new conversation, empty states, duplicate Permissions) ([90b0f96](https://gitlab.com/adea-ai/ade/adea/commit/90b0f961e60f94d914ea02cba3802f2ffe7e01b8))


### Performance

* **machines:** prioritize terminal input and echo over long polls ([ceab03f](https://gitlab.com/adea-ai/ade/adea/commit/ceab03fd4137ac790dfa19f37ca10b45c53b42f9))


### Maintenance

* **app-sdk:** release 0.158.0 ([45092f8](https://gitlab.com/adea-ai/ade/adea/commit/45092f82704fc76b29f21ebd5d8a0dff6e14cdb9))
* **apps:** drop the host timer for the third-party app index ([1a630c1](https://gitlab.com/adea-ai/ade/adea/commit/1a630c1e390f3fbd5513cb1749e9b5349da4b287))

## [0.161.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.160.0...v0.161.0) (2026-12-15)


### Features

* **agents:** group conversations with several agents and coworkers ([#388](https://gitlab.com/adea-ai/ade/adea/issues/388)) ([9683a0b](https://gitlab.com/adea-ai/ade/adea/commit/9683a0bca467cb4da794a0f09b068cff4ab545de))
* **dev:** browse the paired sandbox guest ([4dff1af](https://gitlab.com/adea-ai/ade/adea/commit/4dff1af4ff9ddaa8de4bf10f79a850045ed87188))
* **dev:** edit files on paired hosts ([32bdbdd](https://gitlab.com/adea-ai/ade/adea/commit/32bdbdd34a3fc04fc1c43a8ee4edce0238abd4b0))
* **dev:** show files from the selected paired session ([4ed4e76](https://gitlab.com/adea-ai/ade/adea/commit/4ed4e76b49edb0add009f2d72d197d363432906b))
* **pi-device:** pin Pi host workspace-v10.7.0 (prompt caching per chat) ([bc72854](https://gitlab.com/adea-ai/ade/adea/commit/bc7285405dcc288500405a82f7fdc839f6777ce6))
* **runtime:** browse repositories on paired hosts ([33e4cac](https://gitlab.com/adea-ai/ade/adea/commit/33e4cac412d5982e9f05f176c769ab1baf8dd743))
* **runtime:** launch sandbox sessions on paired hosts ([0606ad8](https://gitlab.com/adea-ai/ade/adea/commit/0606ad8c5cb8e64d3294a599b8d0da1c3d01f6cf))
* **runtime:** launch worktree sessions on paired hosts ([6595efc](https://gitlab.com/adea-ai/ade/adea/commit/6595efc3433dfcb8f202d19b9b980eaf29eb8a84))
* **runtime:** read bounded file content on paired hosts ([b043ce6](https://gitlab.com/adea-ai/ade/adea/commit/b043ce6ff263d26bd5fd95cf0c30b989c0ab3fbc))
* **runtime:** route peer session lifecycle to the owning host ([72d4428](https://gitlab.com/adea-ai/ade/adea/commit/72d44282f060044c7842cefce12623510df7f319))
* **runtime:** run the Dev Runtime in Adea Server ([b284ceb](https://gitlab.com/adea-ai/ade/adea/commit/b284cebf8c1fb29ae1aeac6774bb0a521d5a25d3))
* **runtime:** save bounded text on paired hosts ([b382a6e](https://gitlab.com/adea-ai/ade/adea/commit/b382a6e715ed497ef4b2e234c13a3a806676af16))
* **runtime:** stage files in paired git checkouts ([74db124](https://gitlab.com/adea-ai/ade/adea/commit/74db124866489fae5a4226c33a3c892afef96c35))
* **sync:** per-folder sync between paired machines ([40888ef](https://gitlab.com/adea-ai/ade/adea/commit/40888eff4251f99a664d523e285c12e0784d95b0)), refs [#317](https://gitlab.com/adea-ai/ade/adea/issues/317)


### Bug Fixes

* **build:** keep Adea within the desktop startup budget ([542b7e9](https://gitlab.com/adea-ai/ade/adea/commit/542b7e9b39f3e7954a7dbbe1f43150ccb6558731))
* **build:** keep desktop client within the gzip budget ([3e956f4](https://gitlab.com/adea-ai/ade/adea/commit/3e956f408b5e63697de2801fd592b5dbb8395609))
* **build:** keep the verified UI pin for the desktop bundle ([41dc7b7](https://gitlab.com/adea-ai/ade/adea/commit/41dc7b7bf4a0ce3ec4088c2f4df3451f44d5494d))
* **ci:** check the desktop budget before shared UI upgrades merge ([42e5c99](https://gitlab.com/adea-ai/ade/adea/commit/42e5c99cee762a9b5a04484f717e69f1a349dc20)), refs [#393](https://gitlab.com/adea-ai/ade/adea/issues/393)
* **ci:** install workspace dependencies before qualification smoke ([1498ff5](https://gitlab.com/adea-ai/ade/adea/commit/1498ff5eb191d532c68a31ef44add3a1077df8ae))
* **ci:** restore Adea browser qualification ([07b3b5b](https://gitlab.com/adea-ai/ade/adea/commit/07b3b5beaae6ecc5f87f2a1a97a7c5a4539e8884))
* **ci:** restore Adea unit qualification ([ef5737f](https://gitlab.com/adea-ai/ade/adea/commit/ef5737f18fe86c8a1b607e8873eebb586086975e))
* **deps:** update adea-ai design system ([20be7e0](https://gitlab.com/adea-ai/ade/adea/commit/20be7e0acc1707482bf43d727682e4915f0a1e6d))
* **deps:** update adea-ai design system ([1f07520](https://gitlab.com/adea-ai/ade/adea/commit/1f0752062ede19d4da6ec215f23477c56168dcc3))
* **deps:** update adea-ai design system ([8816b6d](https://gitlab.com/adea-ai/ade/adea/commit/8816b6d224d071844b2dcdfd52af149e544ccfae))
* **deps:** update adea-ai design system ([f72caa4](https://gitlab.com/adea-ai/ade/adea/commit/f72caa4761f35e9cc1b4ab965e4c408096d8d56c))
* **deps:** update external non-major dependencies ([80e31af](https://gitlab.com/adea-ai/ade/adea/commit/80e31af584643ec754a2cb4d43d777d347e48f23))
* **desktop:** hold an update whose Pi host cannot reopen the agent data ([770593c](https://gitlab.com/adea-ai/ade/adea/commit/770593c07e36ce386d4acad9d24a2479a5e25e87)), refs [#295](https://gitlab.com/adea-ai/ade/adea/issues/295)
* **dev:** restore hosted desktop bundle budgets ([ad97f35](https://gitlab.com/adea-ai/ade/adea/commit/ad97f35dba6a150633cdc562fcaebbf13932ce90))
* **local-agent:** fail a lead turn its Pi host can never serve again ([9fbe726](https://gitlab.com/adea-ai/ade/adea/commit/9fbe7262d0922c9179ff03f3693acbc7c48b2ad1)), refs [#392](https://gitlab.com/adea-ai/ade/adea/issues/392)
* **projects:** read scanned .gitignore and workspace globs without regexes ([4c07d4b](https://gitlab.com/adea-ai/ade/adea/commit/4c07d4bb143b9a4bdf6a73732c2a5abeb2fcfbc4))
* **release:** move the adea.dev Daily channel after the GitHub publication ([eca29d3](https://gitlab.com/adea-ai/ade/adea/commit/eca29d33226fc23ee9f8fe3b96e12b0e23170766))
* **release:** restore qualified desktop dependency pins and budgets ([5818307](https://gitlab.com/adea-ai/ade/adea/commit/5818307e85a4e2611914b38d686480d3556297f8))
* **release:** retry stalled GitLab reads in the hosted desktop build ([0499e29](https://gitlab.com/adea-ai/ade/adea/commit/0499e29221c3b2d6576673ff9811e7a5164ff6b8))
* **state:** preserve pending writes in workspace snapshots ([b27f950](https://gitlab.com/adea-ai/ade/adea/commit/b27f95099d1dc29b8594083ef025c1d944af5b5c))
* **sync:** match .gitignore patterns without building regexes ([2aed325](https://gitlab.com/adea-ai/ade/adea/commit/2aed325011bbf9c8b2730903a9b7c7d0ff002ad8))
* **workspace:** dispose reactive leases from settled callbacks ([181bb04](https://gitlab.com/adea-ai/ade/adea/commit/181bb049a44c245b0437bcb4b8cc86c2f81f6ecb))
* **workspace:** settle sidebar DOM refs during teardown ([88c5a0c](https://gitlab.com/adea-ai/ade/adea/commit/88c5a0ca4b51574ba90d4528a5dbca1e24e25fcb))


### Performance

* **build:** compress desktop icon chunks by load group ([c759290](https://gitlab.com/adea-ai/ade/adea/commit/c759290715163af254e3b41eab8420e389426c09))
* **dev-view:** keep the Dev View entry under its bundle cap ([6b409fd](https://gitlab.com/adea-ai/ade/adea/commit/6b409fd54c8530acbbdb34ac261f23c0cc0c5e52)), refs [#389](https://gitlab.com/adea-ai/ade/adea/issues/389)


### Tests

* **ci:** cover Adea qualification boundary paths ([65565fb](https://gitlab.com/adea-ai/ade/adea/commit/65565fbc99264a558cd7b68e9805946b78d2ad7b))
* **ci:** run real Pi host cases in their qualification lane ([cab9298](https://gitlab.com/adea-ai/ade/adea/commit/cab9298cbc4a24d694f8d12ad40647f3b40fcd75))
* **relay:** exercise the Effect route ports ([326bca3](https://gitlab.com/adea-ai/ade/adea/commit/326bca317ab4e41ae239a7fa3b81524cb1ce66e4))
* **release:** verify current server owners and CLI layout ([e62a450](https://gitlab.com/adea-ai/ade/adea/commit/e62a450f029e361f182afbb069df84cf8900bb0a))
* **web:** align route fixtures with native authority ports ([89aa9d7](https://gitlab.com/adea-ai/ade/adea/commit/89aa9d7ca1c7ab91850832f4cc3e0d327c4cb409))
* **web:** verify admission before background project work ([c33293b](https://gitlab.com/adea-ai/ade/adea/commit/c33293bff82a73646ea924aa6296c3e7250edbe9))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.7.5 ([6fe4690](https://gitlab.com/adea-ai/ade/adea/commit/6fe4690b426e94fcee6c9262336ce2dd7739abec))
* **effect:** complete server and build workflow migration ([834cbec](https://gitlab.com/adea-ai/ade/adea/commit/834cbecfa04c87b1eb4ef8d250ad9735b2bc4fef))
* **runtime:** separate direct peer host from loopback bridge ([d798a26](https://gitlab.com/adea-ai/ade/adea/commit/d798a26756761f55a9737ef321c09e450fa92de7))

## [0.160.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.159.2...v0.160.0) (2026-12-14)


### Features

* **agents:** a follow-up typed while the lead works joins its run ([#386](https://gitlab.com/adea-ai/ade/adea/issues/386)) ([c2f6b61](https://gitlab.com/adea-ai/ade/adea/commit/c2f6b618ec1e47e1fd85a9a6f916244fb82a1ecf))
* **agents:** named Pi agents, per-agent memory, queued follow-ups and one host session per chat ([82c8f54](https://gitlab.com/adea-ai/ade/adea/commit/82c8f543c30dd522149a01f0de727ad49d08c748))
* **external-agents:** connect a Grok Bot and chat with it through Adea's relay ([#387](https://gitlab.com/adea-ai/ade/adea/issues/387)) ([163ad97](https://gitlab.com/adea-ai/ade/adea/commit/163ad9767c93a24be9d309a3c34cdad39b0d2aea))
* **external-agents:** connect an OpenAI dot through MCP Events and OAuth ([#387](https://gitlab.com/adea-ai/ade/adea/issues/387)) ([6608300](https://gitlab.com/adea-ai/ade/adea/commit/6608300e41a5d392b3b13d009868cacf9af12dbd))
* **pi-device:** pin Pi host workspace-v10.6.0 (one session per chat) ([df2d5ad](https://gitlab.com/adea-ai/ade/adea/commit/df2d5ade5263d2a5b888a7dcb0639cefa6dfc70b))


### Bug Fixes

* **adea:** align OAuth styling and conversation checks ([e0519bb](https://gitlab.com/adea-ai/ade/adea/commit/e0519bbc0cbe8347ba6b92b76ea86b3ff5c2aa17))
* **build:** fit desktop client within bundle limits ([f03c769](https://gitlab.com/adea-ai/ade/adea/commit/f03c76992b37cd555515965b2d89ef3604fa9e22))
* **deps:** update adea-ai design system ([30559eb](https://gitlab.com/adea-ai/ade/adea/commit/30559eb6022ffd6aeec9dbfc4fb5b6c24325658b))
* **desktop:** accept Pi relay conversation receipts ([7e445ad](https://gitlab.com/adea-ai/ade/adea/commit/7e445ad5fc1b9192476d48395189411e1aeaebe6))
* **external-agents:** mark the sign-in page escaper as reviewed for semgrep ([d8d6e48](https://gitlab.com/adea-ai/ade/adea/commit/d8d6e4838961f509c8d56dd683d430345bfa7296))


### Tests

* **adea:** find the lead's main conversation by name ([f2c5a68](https://gitlab.com/adea-ai/ade/adea/commit/f2c5a689b1d29990ca595b99bc6cf8f4c8af5d19))
* **release:** fix Windows shell fixture and trace installer checks ([352557c](https://gitlab.com/adea-ai/ade/adea/commit/352557c31ecb7a08a85747f0ff6e87932256505f))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.6.2 ([faa09bf](https://gitlab.com/adea-ai/ade/adea/commit/faa09bf52c9189d69e9663e6a20bfdb2431114e5))

## [0.159.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.159.1...v0.159.2) (2026-12-14)


### Bug Fixes

* **qualification:** check Docker authority before reading provenance ([5c6b729](https://gitlab.com/adea-ai/ade/adea/commit/5c6b729c2b35d94d34847fe8b135fb14b09faf00))
* **release:** adopt the verified macOS installer repair ([8e823a1](https://gitlab.com/adea-ai/ade/adea/commit/8e823a1a7e9c4c7582301b8a8a45b313f245b427))
* **release:** verify Windows cwd by its canonical path ([69e8138](https://gitlab.com/adea-ai/ade/adea/commit/69e8138aadaab3a5de0c99ae65e9963fd278681a))


### Tests

* **dev-view:** keep title prefix checks deterministic ([3777916](https://gitlab.com/adea-ai/ade/adea/commit/37779166c0f8c7be6229dca4b1dc7203f03c3a17))

## [0.159.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.159.0...v0.159.1) (2026-12-13)


### Bug Fixes

* **release:** create the hosted Windows output directory ([324a299](https://gitlab.com/adea-ai/ade/adea/commit/324a299ee2dded498cc8ac194236899bd1ac9ccf))
* **release:** qualify local Home and adopt the Mac build fix ([6fc752f](https://gitlab.com/adea-ai/ade/adea/commit/6fc752f24e4c25effaab6e90831674304e64ad9e))


### Tests

* **desktop:** qualify the standalone offline Home ([03a510b](https://gitlab.com/adea-ai/ade/adea/commit/03a510b1d462eab72c835065ed49cf6a58c10818))

## [0.159.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.158.0...v0.159.0) (2026-12-13)


### Features

* **app-library:** run Community and third-party apps in sandboxed frames ([59f937d](https://gitlab.com/adea-ai/ade/adea/commit/59f937db2deb361fc90707983ebc43397881b3ad))
* **app-library:** run downloaded apps' sidecars in an OS sandbox ([d68a3c4](https://gitlab.com/adea-ai/ade/adea/commit/d68a3c4e6c1f7aa7c4cc2ec5b10a896fd3b2c304))
* **app-packages:** stage pinned Linux sandbox tools, system bwrap first ([ea62c0c](https://gitlab.com/adea-ai/ade/adea/commit/ea62c0cd68814cf5765807dcb788428493c56d67))
* **sandbox:** make the warm sandbox ahead of the first session when Sandbox is the default ([34f17df](https://gitlab.com/adea-ai/ade/adea/commit/34f17dff78e9f7a20e78a4b5c638413dcaf5b2b9))


### Bug Fixes

* **adea:** repair desktop browser qualification ([b0a996b](https://gitlab.com/adea-ai/ade/adea/commit/b0a996bd318769c6300e828bf004692cd82349aa))
* **adea:** settle attachment and hosted browser flows ([b8761e3](https://gitlab.com/adea-ai/ade/adea/commit/b8761e3b75064a2a09f39b3171d6127e172524de))
* **app-library:** framed apps save downloads and take focus ([9b48934](https://gitlab.com/adea-ai/ade/adea/commit/9b489343c4a4fc37f87195a3079cfd2f26fa05e1))
* **app-packages:** sandboxed sidecars start on macOS ([128a044](https://gitlab.com/adea-ai/ade/adea/commit/128a0444c6c6dac34083027ae22e0f9ad123e012))
* Dec 13 app feedback (sandbox harness start, Chat UI only for agents, Pi chat follow, terminal background, tabs, settings) ([9825abc](https://gitlab.com/adea-ai/ade/adea/commit/9825abccec53d32cb342e041f7b247f01a279cb9))
* **deps:** update dependency @adea-ai/ui to v0.180.14 ([d8feb9a](https://gitlab.com/adea-ai/ade/adea/commit/d8feb9a9276f809910122569159f640cd0b7ef51))
* **deps:** update dependency @adea-ai/ui to v0.180.15 ([5af64be](https://gitlab.com/adea-ai/ade/adea/commit/5af64be7f335d7a2835988bd85a486ca6a45c83e))
* **desktop:** handle Herdr Core pipe disconnects ([10ca411](https://gitlab.com/adea-ai/ade/adea/commit/10ca411fbd065d55347f13b366dcdf69f0b84221))
* **desktop:** pin verified Pi Host workspace v10.5.51 ([3d82cc1](https://gitlab.com/adea-ai/ade/adea/commit/3d82cc1261dff5b2b9a21f9e068754860fadf20a))
* **desktop:** restore full Adea release qualification ([86325f6](https://gitlab.com/adea-ai/ade/adea/commit/86325f653052001fa41478a0c6985712f838c1a3))
* **release:** pin private desktop publisher staging ([fc16543](https://gitlab.com/adea-ai/ade/adea/commit/fc16543967cd0eb56c7c877339ed708ff70a2163))


### Tests

* keep the evidence repin check local ([7e8df9b](https://gitlab.com/adea-ai/ade/adea/commit/7e8df9b30af0ef69baa3d54a533159aeae7645b2))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.5.2 ([ae98490](https://gitlab.com/adea-ai/ade/adea/commit/ae984906c872633b5f4862b27102650dc5ec9186))
* **deps:** update dependency adea-ai/ade/control-plane to v10.5.52 ([d2e3a5f](https://gitlab.com/adea-ai/ade/adea/commit/d2e3a5f6747ec81c93b8e6c0f1505f45c93452fb))

## [0.158.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.157.0...v0.158.0) (2026-12-13)


### Features

* **dev-view:** add a project in a folder on any of your machines ([406a81b](https://gitlab.com/adea-ai/ade/adea/commit/406a81b459ead1d85f56071a091986fb649715b8))
* **machines:** access per SSH machine for controllers of this computer ([a4af6bb](https://gitlab.com/adea-ai/ade/adea/commit/a4af6bb910365bd1d4706f19f925bc801d3162c9))
* **machines:** Adea Desktop / Adea Server naming and connection + install chips ([c928855](https://gitlab.com/adea-ai/ade/adea/commit/c928855427581cd692a420cb6d72cac24c085b45))
* **machines:** set up and manage Adea on an SSH machine over SSH; three ways to add a machine ([d06d737](https://gitlab.com/adea-ai/ade/adea/commit/d06d73797554ab593b45097b207b3b982219d6a1))
* **octy:** machines tool sender and Pi host bridge ([fd5a657](https://gitlab.com/adea-ai/ade/adea/commit/fd5a657b78894b3e43eb343be418dca83ecbe360))
* **octy:** Octy acts with its own key and per-machine grants (Settings › Octy › Machines) ([b51471b](https://gitlab.com/adea-ai/ade/adea/commit/b51471be0ee2afc674903ab43c400259e2c7d728))
* **octy:** turn on the Octy machines tool (Pi host workspace-v10.5.1, lead profile v4) ([52e971f](https://gitlab.com/adea-ai/ade/adea/commit/52e971f946c28f665a934abdedf56d017d7a97b3))
* one machine runs Octy per workspace (Settings › Octy › Runs on) ([7452090](https://gitlab.com/adea-ai/ade/adea/commit/745209015380243d7937c2f33c172905433f5a17))


### Bug Fixes

* **app-library:** community install polish and scoped app stylesheets ([2a8cd4b](https://gitlab.com/adea-ai/ade/adea/commit/2a8cd4badcc68efa4b9c41d3edfba0be299683f3))
* Dec 12 evening app feedback (sandbox start, Octy and Machines settings, Chat UI after restart, worktree tabs) ([8983297](https://gitlab.com/adea-ai/ade/adea/commit/8983297ac8a2885f15adabdb53ceec4a52f94b88))
* **deps:** update adea-ai design system ([598171f](https://gitlab.com/adea-ai/ade/adea/commit/598171fab20553e10a6261a8c3b8cde8e82670cd))
* **deps:** update dependency @adea-ai/ui to v0.180.12 ([97e21d8](https://gitlab.com/adea-ai/ade/adea/commit/97e21d804cfbf5bccea356a15faf6523fe4cf20b))
* **deps:** update dependency @adea-ai/ui to v0.180.2 ([9bf2c95](https://gitlab.com/adea-ai/ade/adea/commit/9bf2c95491d736b5bb6fb008567023b8f59d7a3c))
* **deps:** update dependency @adea-ai/ui to v0.180.6 ([8a81046](https://gitlab.com/adea-ai/ade/adea/commit/8a81046f06a5b3423be7a0a6a2492c14827f0bf8))
* **deps:** update dependency @adea-ai/ui to v0.180.7 ([003bcb6](https://gitlab.com/adea-ai/ade/adea/commit/003bcb66d75cac05f1d1841a1256ac5fd0d5b99c))
* **deps:** update dependency @adea-ai/ui to v0.180.8 ([261240f](https://gitlab.com/adea-ai/ade/adea/commit/261240fe08ac7aacfb9198b7ed0e349060ca7507))
* **desktop:** restore desktop qualification ([7462c61](https://gitlab.com/adea-ai/ade/adea/commit/7462c6196a423d6b0a2383225959708c50b03a62))
* **release:** publish independently versioned npm packages ([0a05d57](https://gitlab.com/adea-ai/ade/adea/commit/0a05d57e6284f0a209d2e6fcd9ecf5cac4fdd260))


### Tests

* **db:** cover requested payer choices ([e2eb99e](https://gitlab.com/adea-ai/ade/adea/commit/e2eb99e988cae47b28f5bc07329b2de50cc8d999))


### Maintenance

* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.16.10 ([b6dc75b](https://gitlab.com/adea-ai/ade/adea/commit/b6dc75b88ce77ca54881f42a3fb9dfe64e3b3196))
* **deps:** update dependency adea-ai/ade/control-plane to v10.4.13 ([c19572c](https://gitlab.com/adea-ai/ade/adea/commit/c19572cffe1b4d45c19b4db22ad60fb6a87a031a))

## [0.157.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.156.0...v0.157.0) (2026-12-11)


### Features

* **app-library:** apply revocations before loading installed apps ([9f30cca](https://gitlab.com/adea-ai/ade/adea/commit/9f30ccab125b089f465d0a63b189d1d6545b430a))
* **app-library:** Community section with the signed community catalog ([8bdf2ac](https://gitlab.com/adea-ai/ade/adea/commit/8bdf2ac2ca64eb794a6a0ab42baba67171ded3b4))
* **app-library:** index third-party apps from author releases ([5a36ae7](https://gitlab.com/adea-ai/ade/adea/commit/5a36ae7d732c6ae48705561712267585f7482534))
* **app-library:** signed catalogs no longer have to expire ([e0b93e8](https://gitlab.com/adea-ai/ade/adea/commit/e0b93e8cb964aa0faef9378e841412393708ca37))
* **app-sdk:** show installed app contributions in Agent and Dev panes ([fb5acc1](https://gitlab.com/adea-ai/ade/adea/commit/fb5acc1336f34bbbab9688795fe701573b142ea5))
* **chat:** Chat UI round 2 (reasoning, AI Elements tools, real model pills, per-pane chat, history rail, terminal apps) ([0b04cfb](https://gitlab.com/adea-ai/ade/adea/commit/0b04cfb9bcd6bf6e07d22d4adfd58aa581077a48))
* **dev-view:** name ~800 more terminal apps (sbx as Docker Sandboxes) with logos and glyph tiles ([e380c45](https://gitlab.com/adea-ai/ade/adea/commit/e380c453f8332af252239121d81ceb348eb8153b))
* **settings:** one Your machines table, named control grants, new Machines › Octy page ([b7704d5](https://gitlab.com/adea-ai/ade/adea/commit/b7704d5d4d954825501a863be2371635278501d0))


### Bug Fixes

* **app-library:** harden package installation and host permissions ([0111d94](https://gitlab.com/adea-ai/ade/adea/commit/0111d9454f7e192d1445bb06c102c0a0c60b82f2))
* **apps:** bring the App SDK packages under the repository checks ([f0ea47c](https://gitlab.com/adea-ai/ade/adea/commit/f0ea47c8a247ae274aec123107158db991ced54c))
* Dec 11 afternoon app feedback (source control, default harness, folder trust, worktree tabs, Settings machines) ([e6d2f03](https://gitlab.com/adea-ai/ade/adea/commit/e6d2f03692f11200be7fc45d9bff1312d13e9c4d))
* **deps:** adopt provider-clean App Framework ([605f985](https://gitlab.com/adea-ai/ade/adea/commit/605f985ecf4e868082da87e884e0431e6598ccd6))
* **desktop:** mise harness updates pin the newest version ([b8d74ee](https://gitlab.com/adea-ai/ade/adea/commit/b8d74ee2605a1e2c2aaeaeb5a71286750b37309f))
* **desktop:** preserve sandbox warm pools and Pi installs ([c25e53c](https://gitlab.com/adea-ai/ade/adea/commit/c25e53c1b908010f4dc3c58f52ea7e4cf4babb08))
* **dev-view:** Dec 11 evening Dev view feedback (14 items) ([a7acdb0](https://gitlab.com/adea-ai/ade/adea/commit/a7acdb065cbcf4eed591eae8e83929cec8a38aee))
* **dev-view:** white-only logos (Goose, Mastra) keep a dark tile in light mode ([9b0cd64](https://gitlab.com/adea-ai/ade/adea/commit/9b0cd64cbc49f8231828bde6265b2b6237490105))
* **dev:** the needs-you dot goes on the session's own agent pane ([7b6998b](https://gitlab.com/adea-ai/ade/adea/commit/7b6998b0422488d15edb068364ed2330796c624a))
* **release:** emit the verified website installer receipt ([aaa8241](https://gitlab.com/adea-ai/ade/adea/commit/aaa8241a72fa4cf223897884947e572e8b8aa565))
* **sandbox:** no Codex update box in sandboxes ([94bd239](https://gitlab.com/adea-ai/ade/adea/commit/94bd239d24b1deed37deff0f6ad1091ec0f341ae))
* **settings:** Your machines keeps reacting; e2e follows the Machines hub and paged channels ([c9ab960](https://gitlab.com/adea-ai/ade/adea/commit/c9ab9603c62823291b143ae24e29aea97a61400e))
* **sidebar:** keep project names beside their actions; worktree icon on New session ([efc3439](https://gitlab.com/adea-ai/ade/adea/commit/efc3439a45883f98da024aa33cd195f82cf64126))
* **web:** block first render on the saved catalogue theme ([8b5b2db](https://gitlab.com/adea-ai/ade/adea/commit/8b5b2db22044464741f765cf3175d1b956be158c))
* **web:** keep the chosen theme's sheet render-blocking at start ([aa9391f](https://gitlab.com/adea-ai/ade/adea/commit/aa9391f33aa4601a40b7e0e0893e209a91640aca))


### Tests

* **e2e:** follow agent models into Machines › Octy ([90e125b](https://gitlab.com/adea-ai/ade/adea/commit/90e125b4949d330c8877d84de8e576f2f9863c8e))
* **e2e:** follow Dev rows, paged channels, chunked code, project worktrees and Machines › Octy ([b49dd86](https://gitlab.com/adea-ai/ade/adea/commit/b49dd86abe94780b789999a3ec7d0c72ca08f99b))


### CI

* **release:** keep the protected release run from being cancelled ([30ec88f](https://gitlab.com/adea-ai/ade/adea/commit/30ec88f43e0194ea22af20f921eae42ed654726c))
* **release:** take the undated release template from ci-templates 14d49bd4 ([2ba9420](https://gitlab.com/adea-ai/ade/adea/commit/2ba9420b72d8f368f16d5847c54744320338a447))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.4.10 ([117dcb0](https://gitlab.com/adea-ai/ade/adea/commit/117dcb04027479c7612eee487a5f6cf6653015fb))

## [0.156.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.155.0...v0.156.0) (2026-12-11)


### Features

* **app-library:** open installs from any source + SDK gaps for installed and MCP apps ([e695428](https://gitlab.com/adea-ai/ade/adea/commit/e695428022558c12fababbeead08d959838347f7))
* **appearance:** show the UI and Content fonts right under Agent view ([9a49025](https://gitlab.com/adea-ai/ade/adea/commit/9a49025f7f06022594c5bb0b4f1f5f4529c58e57))
* **apps:** App SDK, installable App Library apps and signed app packages ([150bc0b](https://gitlab.com/adea-ai/ade/adea/commit/150bc0b09a4694b02db85b21750184bd4279210c))
* **apps:** Dev draws through the App SDK ([f817c2e](https://gitlab.com/adea-ai/ade/adea/commit/f817c2ec513e1e66bc19014410aefd75374b2d78))
* **apps:** every view is an App SDK app ([1d20021](https://gitlab.com/adea-ai/ade/adea/commit/1d20021ab048f8d03bf33212a7dfdb45ba03fa5b))
* **contributing:** stage reviewed outside contributions safely ([a6bf795](https://gitlab.com/adea-ai/ade/adea/commit/a6bf795d46a0025e2668f7e31d6c67dac589ef6f))
* **desktop:** add Adea (Dev) agent control plane, CLI, and MCP server ([5f878e0](https://gitlab.com/adea-ai/ade/adea/commit/5f878e05bbb7a1778fb89c315eb10e412daabf84))
* **desktop:** add adea-dev-control skill, live log follow, auto-focus, and no-restart dep rebuild ([3feeef1](https://gitlab.com/adea-ai/ade/adea/commit/3feeef174a5da1807d9f331b89b353c797799ca1))
* **desktop:** expand Adea (Dev) agent control for all harnesses with full shell, runtime, terminal, and UI access ([261e3f8](https://gitlab.com/adea-ai/ade/adea/commit/261e3f850ef69777920f19b66b072a2a1a31eda1))
* **dev-view:** recognize every TUI as its own app tile (command line + foreground process), squircle tiles ([f5d20ee](https://gitlab.com/adea-ai/ade/adea/commit/f5d20ee9d1c0c96f909a93cb4ab0d173df882ef7))
* **dev-view:** show what a TUI shows (its window title) in its tab, pane header and hover card ([a5eb5b2](https://gitlab.com/adea-ai/ade/adea/commit/a5eb5b23e8022e5ea6db07bdf1fa522a2b473844))
* **dev-view:** use thesvg-color icons and broad TUI detection for app marks and session tabs ([ac08bcb](https://gitlab.com/adea-ai/ade/adea/commit/ac08bcbf55b3d1d031bf6a422286cde301083e93))
* **dev:** agents in Docker sandboxes, ADEA terminal view in sandbox panes, code sources ([bc8fd29](https://gitlab.com/adea-ai/ade/adea/commit/bc8fd29809dae34535656d9582a53d10699fc789))
* **dev:** Chat UI follows Codex, OpenCode and Gemini CLI sessions ([834571d](https://gitlab.com/adea-ai/ade/adea/commit/834571d4026e1edcbb69de20dcd02bc2a8024c0b))
* **dev:** Chat UI wraps the live harness session ([08a6c6e](https://gitlab.com/adea-ai/ade/adea/commit/08a6c6e18d0edddbfacbecd5acea28941bd2c6de))
* **dev:** needs-you dot on agent pane headers and sidebar projects ([a601b50](https://gitlab.com/adea-ai/ade/adea/commit/a601b505bdea29500041ae3e188ced8418b39361))
* **harness:** stdio MCP servers for every harness launch ([f50a97b](https://gitlab.com/adea-ai/ade/adea/commit/f50a97b3a3d104cc4078aac5162bbd0c81cf3102))
* **home:** say what each Needs you session asks for, and name late-bound harness panes ([fa2d5d7](https://gitlab.com/adea-ai/ade/adea/commit/fa2d5d7012a2609cf72378aad2610d99cee27e8a))
* **pi-device:** share the workspace's project folders with researcher children ([d149c72](https://gitlab.com/adea-ai/ade/adea/commit/d149c72a3b60e32ec6adc1420fe2a85fb239e67e))
* **sandbox:** one Claude sign-in per computer, Chat UI follows Claude Code in sandboxes, faster start ([e162097](https://gitlab.com/adea-ai/ade/adea/commit/e162097ed9c09b47a9a02520ae53a833e59cc94e))
* **settings:** machine-wide provider keys every workspace inherits ([b4c1b07](https://gitlab.com/adea-ai/ade/adea/commit/b4c1b077fe35112881457c989c545bb95c6ee7cd))
* **settings:** make Machines the central settings hub ([6cd529e](https://gitlab.com/adea-ai/ade/adea/commit/6cd529eae4a333130d8e1741101e4b2d4cd7d94f))
* **usage-limits:** add Antigravity plan usage via agy CLI ([28b474e](https://gitlab.com/adea-ai/ade/adea/commit/28b474ed1d331a00618e4ae0b94fd957e288f94e))
* **usage-limits:** support API credit balances and aligned Home sections ([8ff9242](https://gitlab.com/adea-ai/ade/adea/commit/8ff92426aaddb8d945c6ff85c9c53efb14807b15))


### Bug Fixes

* **app-sdk:** share readShallow and heldRead, which compiled app JSX imports ([6adb788](https://gitlab.com/adea-ai/ade/adea/commit/6adb788c9e69c586b4d2ead893745afb9998052a))
* **build:** keep the runtime decoder contract out of workspace startup ([d9a5c6a](https://gitlab.com/adea-ai/ade/adea/commit/d9a5c6a6735b99dd0063889d1d58780398c98fbe))
* **chat:** Chat UI sends again and shows the live model and effort ([897a9c4](https://gitlab.com/adea-ai/ade/adea/commit/897a9c4b04dc6ea0c3eb6ecec79b11a1303cfe08))
* **ci:** keep terminal spacing and durable helper checks green ([a6452bd](https://gitlab.com/adea-ai/ade/adea/commit/a6452bd65871cb655e4f613516920c1be23d2dc5))
* **ci:** repair Adea entrypoint, provider boundary, and Appearance checks ([0ca05b8](https://gitlab.com/adea-ai/ade/adea/commit/0ca05b8d27b7e254e417b2b59a3e64e7a4c06bec))
* **ci:** use the intended runtime in qualification fixtures ([8c7591d](https://gitlab.com/adea-ai/ade/adea/commit/8c7591d200064244042a1ce2720b70bdb1d87603))
* **db:** trigram index step finds gin_trgm_ops for a table owner on app, auth ([c4357be](https://gitlab.com/adea-ai/ade/adea/commit/c4357be5b51972d2832384fa5bdc8568261f227f))
* Dec 10 app feedback round (Home widgets, Cmd Q, terminal copy/background, tips card, GitButler worktrees) ([7728e26](https://gitlab.com/adea-ai/ade/adea/commit/7728e2683cad7978ea59b8bb83d3bbe141d8f4ce))
* **deps:** align App SDK with the verified UI pin ([381a2c9](https://gitlab.com/adea-ai/ade/adea/commit/381a2c9e07901ad83d01fd51e265fd6e3732937a))
* **deps:** pin UI 0.179.7 for workspace startup ([59f510c](https://gitlab.com/adea-ai/ade/adea/commit/59f510c7176f587c9b104b24cf3b9e9752da65bf))
* **deps:** update adea-ai design system ([4c51a5c](https://gitlab.com/adea-ai/ade/adea/commit/4c51a5c5ac523e2aac7e17269f2424848fdc43fd))
* **deps:** update adea-ai design system ([8c2f722](https://gitlab.com/adea-ai/ade/adea/commit/8c2f722712eaffc12c6d0923cfb588392b2d5e4e))
* **deps:** update dependency @adea-ai/ui to v0.177.51 ([9e8160c](https://gitlab.com/adea-ai/ade/adea/commit/9e8160ce4a7986682ad8d5b4f7309290b001a81a))
* **deps:** update dependency @adea-ai/ui to v0.179.1 ([6580b4f](https://gitlab.com/adea-ai/ade/adea/commit/6580b4ffd690242819767f022f0de29ec9bcc78d))
* **deps:** update dependency @adea-ai/ui to v0.179.9 ([52931ae](https://gitlab.com/adea-ai/ade/adea/commit/52931ae799a699e76e26e1cadd0fe194dcc3d4bf))
* **desktop:** GitButler branch from a TUI prompt; installer names the newest build and installs a side-by-side profile ([4189577](https://gitlab.com/adea-ai/ade/adea/commit/4189577ad63b44ab26bf70031a62f28f031b14a7)), refs [#344](https://gitlab.com/adea-ai/ade/adea/issues/344)
* **desktop:** pause live shell watcher while dev.pull installs dependencies ([ee2a4d6](https://gitlab.com/adea-ai/ade/adea/commit/ee2a4d62a45aacdcd6705880bb3f04a1e852c8a3))
* **desktop:** preserve durable herdr-core serve/hold processes across Adea (Dev) restarts ([c41762c](https://gitlab.com/adea-ai/ade/adea/commit/c41762c46008e4765d754635820649d7ed16874d))
* **dev-view:** attach the icon theme observer outside the render owner ([bc84deb](https://gitlab.com/adea-ai/ade/adea/commit/bc84deb9ba184fd0064e5c224fd4f600d97aac8e))
* **dev-view:** match gap above terminal toolbar to its bottom padding ([5fc6fab](https://gitlab.com/adea-ai/ade/adea/commit/5fc6fab8c99ab15cd6dd9c6f94e4b372e86bd29a))
* **dev-view:** onboarding cleanup, zoned archive time, entry chunk budget, console ring epoch ([597426d](https://gitlab.com/adea-ai/ade/adea/commit/597426da867f0eafb3e10076829333a04555a848))
* **dev-view:** persist running TUI agent labels across restarts and fullscreen toolbar launches ([7cda45f](https://gitlab.com/adea-ai/ade/adea/commit/7cda45f37e6f07632f594eea271509666c7d75e1))
* **dev-view:** scale icons with UI font zoom and open selected project folders ([b3f0795](https://gitlab.com/adea-ai/ade/adea/commit/b3f0795fec1ae1000fb833d9d3b15d6a7dc336aa))
* **dev-view:** size Catppuccin icons at 1rem consistently ([77196a9](https://gitlab.com/adea-ai/ade/adea/commit/77196a988ff785b29c5c3dc3a670e0b9221a783a))
* **dev-view:** update Catppuccin icon colors immediately on Appearance theme preview ([be24f6d](https://gitlab.com/adea-ai/ade/adea/commit/be24f6d10ffd2a7343bf4457cb80ea91c7edb4b9))
* **dev-view:** use plain Lucide Terminal icon for terminal tabs and launch menu ([ce1ae38](https://gitlab.com/adea-ai/ade/adea/commit/ce1ae38acdf6abc0d5183f44929b357799acfaaf))
* **dev:** floating panes move with the grab cursor; New terminal session keys sit by their names ([e9f74ea](https://gitlab.com/adea-ai/ade/adea/commit/e9f74ea0ea3537371122be16075ba1b757174ceb))
* **dev:** keep an agent's mark when the shell hides its command start ([da342ac](https://gitlab.com/adea-ai/ade/adea/commit/da342ac172fd6e69652ab65af467579313c1c188))
* **dev:** one even gap down terminal/agent panes; empty states fill and centre ([4492320](https://gitlab.com/adea-ai/ade/adea/commit/4492320cbccdd16dd2ac14c3b56b79447eaa8771))
* **dev:** sandbox mark uses theme colour and text tokens ([f6f4beb](https://gitlab.com/adea-ai/ade/adea/commit/f6f4beb321b8083c5a4178ac327d1bb7065abebf))
* **execution:** settle execution mode settings and add a worktree location ([cb1e716](https://gitlab.com/adea-ai/ade/adea/commit/cb1e716b6862978a0c1b659f797beab6c55b7061))
* **home:** count working terminal agents as running ([ab2ea9e](https://gitlab.com/adea-ai/ade/adea/commit/ab2ea9ece1bd6a1a4a01e8d9bd8d25032476f2a4))
* **home:** Home loads again in development builds ([37cd3c5](https://gitlab.com/adea-ai/ade/adea/commit/37cd3c5ad51ab594a55133e6cc50a1dca65a07ab))
* **home:** turn terminal tool requests into Needs you sentences ([590fb2e](https://gitlab.com/adea-ai/ade/adea/commit/590fb2e6805acd770594ce1e1b313e786d6ffe6c))
* **release:** remove the dated desktop preview window ([c1332b8](https://gitlab.com/adea-ai/ade/adea/commit/c1332b8d074a8a1b626a6cbd50c58def8a866b01))
* **release:** skip a refused first npm publish instead of failing main ([44b8e3e](https://gitlab.com/adea-ai/ade/adea/commit/44b8e3edc8819d29f26927c68de851a532aebd39))
* **sandbox:** Codex sign-in approval (openai) beside Claude's ([74ee557](https://gitlab.com/adea-ai/ade/adea/commit/74ee557eebd354b2eb9d19d0bec75ba6687f6b63))
* **sandbox:** ready warm sandbox, Claude sign-in, fullscreen Claude, Pi, unsplit whale ([bae76ec](https://gitlab.com/adea-ai/ade/adea/commit/bae76ec8b0b07cd990bbb53481f7b31eae36bb3d))
* **source-control:** find a repository's GitLab project without an origin remote ([71fd16e](https://gitlab.com/adea-ai/ade/adea/commit/71fd16ec18085599c9debce24bfe3d420350baa6))
* **test:** keep browser UI out of Playwright discovery ([80eae0e](https://gitlab.com/adea-ai/ade/adea/commit/80eae0e3049de4ef8acf0833ef60c4e7598beaa7))
* **test:** restore Adea unit source contracts ([4022e39](https://gitlab.com/adea-ai/ade/adea/commit/4022e390c5b4e6fc96ba780e6d197f90b26e4874))
* UI holds up at larger font sizes (usage chart, Home, Resources, Files sidebar, rail, sidebar rows) ([56dd9ea](https://gitlab.com/adea-ai/ade/adea/commit/56dd9eabf999a9a3b806aba89c9de041f5d2fd4d))
* **ui:** keep compact tree rows, gaps and chevron slots proportioned under UI font zoom ([5a55ad0](https://gitlab.com/adea-ai/ade/adea/commit/5a55ad04a9b5dd9f844de93d5d7c0774eea39f97))


### Performance

* **build:** re-baseline the desktop bundle caps and run the gate after every desktop client build ([057944b](https://gitlab.com/adea-ai/ade/adea/commit/057944bb0c9068539a3c8ab6e2898ddb50c0686a)), refs [#354](https://gitlab.com/adea-ai/ade/adea/issues/354)
* **db:** JIT off on the runtime role instead of a statement per snapshot read ([7a49a66](https://gitlab.com/adea-ai/ade/adea/commit/7a49a66a0fb948fd420857f4028936b60782ca47)), refs [#370](https://gitlab.com/adea-ai/ade/adea/issues/370)
* **desktop:** open straight into the workspace behind a loading bar; one spinner size ladder ([b55c6bb](https://gitlab.com/adea-ai/ade/adea/commit/b55c6bb04b6a6767ade62965b822c00cca22d694))
* **desktop:** per-session journal index, renderer storage deltas, steady relay certificate-cap test ([0e6e445](https://gitlab.com/adea-ai/ade/adea/commit/0e6e44564afae32a3faf357b75fecee3c6d67532))
* **dev-view:** incremental chat fold with a frame budget; watcher sends changed directories ([b34fc9a](https://gitlab.com/adea-ai/ade/adea/commit/b34fc9a940dfd27735c3f73ad20c31aad9c39257))
* **sandbox:** keep one warm sandbox so the next Sandbox session starts in about a second ([86c1fa5](https://gitlab.com/adea-ai/ade/adea/commit/86c1fa57e7d60e556c8265d319329337409f66c7))
* **web:** load catalogue theme stylesheets on demand ([457792a](https://gitlab.com/adea-ai/ade/adea/commit/457792a2c9ce32f36a747302f68bc27acd024636)), refs [#363](https://gitlab.com/adea-ai/ade/adea/issues/363)
* **web:** one-read lead-turn status on the relay path, paged channels with per-conversation read state, one Home lead sweep ([622bd82](https://gitlab.com/adea-ai/ade/adea/commit/622bd827b1566d24d68987c482c10a69a2b6dd42))


### Documentation

* point every placeholder docs-site link at its real page ([8b2d1f6](https://gitlab.com/adea-ai/ade/adea/commit/8b2d1f65376b4fd14666013b242066b445a9281a)), refs [#340](https://gitlab.com/adea-ai/ade/adea/issues/340)
* **readme:** add the App Library and describe the new clips ([6d6c95f](https://gitlab.com/adea-ai/ade/adea/commit/6d6c95f335565a4f8c982b76ac9f30271571f659))


### Tests

* **e2e:** refresh reviewed Linux workspace and chat baselines ([d36e8d4](https://gitlab.com/adea-ai/ade/adea/commit/d36e8d4765ce97aa3903615970bb8a55bff33378))


### CI

* **factory:** prepare shared templates and registry routes ([7c0299a](https://gitlab.com/adea-ai/ade/adea/commit/7c0299a78d035cb2791c1598fdbf3f695d342e97))
* restore the Factory Release Please source route ([12b976a](https://gitlab.com/adea-ai/ade/adea/commit/12b976ac4633b83595ebe43a1b395d4fd300e834))


### Maintenance

* **deps:** @adea-ai/ui 0.179.4 (Meter gauge and Board lanes scale with the UI font) ([492e43f](https://gitlab.com/adea-ai/ade/adea/commit/492e43ff3165a97a0bd4d824ca8c4462bf209be9))
* **deps:** pin the shared Renovate project by ID ([a86ed72](https://gitlab.com/adea-ai/ade/adea/commit/a86ed7219384e1cdf0124cc10a90ec63b67b8709))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.16.7 ([93acf6f](https://gitlab.com/adea-ai/ade/adea/commit/93acf6fc818aa91d5e976e4474fbfd89b4cae0a5))
* **deps:** update dependency adea-ai/ade/control-plane to v10.4.3 ([1f6869b](https://gitlab.com/adea-ai/ade/adea/commit/1f6869b13c0db88fe524c0af57d94238734033c2))
* **deps:** update dependency adea-ai/ade/control-plane to v10.4.9 ([0a4f8f6](https://gitlab.com/adea-ai/ade/adea/commit/0a4f8f61aa9bdd4c6c6c05a209037ba7c2ba4353))
* **design:** retire the built-in Design view, Design tools move to Settings ([ca9d58d](https://gitlab.com/adea-ai/ade/adea/commit/ca9d58d6160d4db2603c2ec1980e8ad629210be9))
* **release:** remove retired CI input fallbacks ([718f254](https://gitlab.com/adea-ai/ade/adea/commit/718f2549f3c482951b726323e15da107240c4e1c))
* **scripts:** finish the TypeScript conversion follow-ups and fix the live watcher restart filter ([cb9ceb5](https://gitlab.com/adea-ai/ade/adea/commit/cb9ceb5e211f50239e9569b56a250af1f9a6c416)), refs [#376](https://gitlab.com/adea-ai/ade/adea/issues/376)
* **ui:** bump @adea-ai/ui to 0.179.13 and turn on adea/overlay-bounds ([8705d28](https://gitlab.com/adea-ai/ade/adea/commit/8705d2808f0d77a2fffb94e36fadcb533a5bc0d3))

## [0.155.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.154.0...v0.155.0) (2026-12-10)


### Features

* **dev-runtime:** default terminal harnesses to fullscreen TUI mode ([95312d0](https://gitlab.com/adea-ai/ade/adea/commit/95312d022a2b188baa359514a6695c91f21c5c31))
* **dev-view:** unify Catppuccin icons and sidebar styling ([1a0d417](https://gitlab.com/adea-ai/ade/adea/commit/1a0d4174a3e7f170ae033217d01e5645a8a3ad84))
* **harness:** make Antigravity a first-class ACP harness ([b200f69](https://gitlab.com/adea-ai/ade/adea/commit/b200f695d269a5ea1cdbc415d5d002d65b26c15a))
* **resources:** list machine processes on Linux ([d6ffefc](https://gitlab.com/adea-ai/ade/adea/commit/d6ffefc18a3e541961acea1c8d3af2570ed4149a))
* **workspace:** load older artifacts on demand ([af3c874](https://gitlab.com/adea-ai/ade/adea/commit/af3c87469a903f252f41bac9da29dbd6bbaa3a8a))


### Bug Fixes

* **agent-view:** calm threads panel and running card; theme-colored action buttons ([eb4503a](https://gitlab.com/adea-ai/ade/adea/commit/eb4503a1042067ab4c6ddc8fab1d018506beb9e5))
* **agent-view:** deleting the open conversation moves off it ([6d5698f](https://gitlab.com/adea-ai/ade/adea/commit/6d5698f0332d337f1ef8a732358c1e757d5033c3))
* **agent-view:** threads panel follows the conversation on screen ([b2b9378](https://gitlab.com/adea-ai/ade/adea/commit/b2b937841cd5f7b99c0e52a4068830ac67636d91))
* **build:** enforce measured desktop client budgets ([5ffef4e](https://gitlab.com/adea-ai/ade/adea/commit/5ffef4e37af837b2a8f21ea6e7fc7154804a679c))
* **ci:** align Node and Playwright toolchain pins ([c5a5b5a](https://gitlab.com/adea-ai/ade/adea/commit/c5a5b5ada4f3161101d0ee2d6616432f310748ee))
* **ci:** keep native E2E on the patched Playwright image ([edfc278](https://gitlab.com/adea-ai/ade/adea/commit/edfc27827c3356a92be00f8826005ce878899ae7))
* **ci:** keep the release SBOM out of qualification replays ([76bcb06](https://gitlab.com/adea-ai/ade/adea/commit/76bcb0625a76a03b8a7ab4213984ee15747fe6cb))
* **ci:** pin the Playwright image to the dependency at 1.65.2 ([84f35fa](https://gitlab.com/adea-ai/ade/adea/commit/84f35fae80f387f72e0f302fecfbaea4aae6d040))
* **ci:** track all inputs to the UI button guard ([6bb6e1e](https://gitlab.com/adea-ai/ade/adea/commit/6bb6e1e9859b7e679941e1e94b82b8e723c8f118))
* **deps:** align Framework and Voice with the verified release ([b04e23f](https://gitlab.com/adea-ai/ade/adea/commit/b04e23ffe8aa6d418d7a30cb34004a3c91b778ad))
* **deps:** restore Renovate's runtime pin launcher ([8b6ba65](https://gitlab.com/adea-ai/ade/adea/commit/8b6ba652c2172226b12700700575597b13c78c37))
* **deps:** update adea-ai design system ([2c44588](https://gitlab.com/adea-ai/ade/adea/commit/2c44588d7c8a8196635534f25ad000c251444bc6))
* **deps:** update dependency @adea-ai/ui to v0.177.41 ([808125a](https://gitlab.com/adea-ai/ade/adea/commit/808125ac97cc4e0f301ca1bac3570301fc9ba594))
* **deps:** update dependency @adea-ai/ui to v0.177.46 ([6e7556d](https://gitlab.com/adea-ai/ade/adea/commit/6e7556d328629cfb2b745902c56190e2c8b21c99))
* **deps:** update dependency @adea-ai/ui to v0.177.50 ([e6a9350](https://gitlab.com/adea-ai/ade/adea/commit/e6a935032fd03a81c81ba233242fa914fe8d54fb))
* **deps:** update external non-major dependencies ([ca3ce94](https://gitlab.com/adea-ai/ade/adea/commit/ca3ce94e31112c1dd67a9b27e1bcfc4fe337a5a3))
* **desktop:** build the Windows extractor from its relocated path ([c464df8](https://gitlab.com/adea-ai/ade/adea/commit/c464df89cd5a3831fd37ef6c6cec51436517a850))
* **desktop:** keep skills on the reviewed 1.9.0 pin ([a48c276](https://gitlab.com/adea-ai/ade/adea/commit/a48c27651b29897c64cbc7c5419d11d06730b28c))
* **desktop:** probe a harness CLI only when it is launched, signed in to, or rescanned ([444b6bf](https://gitlab.com/adea-ai/ade/adea/commit/444b6bfe72919fb3629925873eccc8caed84555e))
* **desktop:** stop the launcher wrapper counting as a running app ([eb564b4](https://gitlab.com/adea-ai/ade/adea/commit/eb564b492854d26105f2ab29c852cdc237f22ca5))
* **dev-view:** avoid signal write during RuntimeTerminalPane render ([ccd465f](https://gitlab.com/adea-ai/ade/adea/commit/ccd465fa01256f44d0c51bcc99ccc446072e24de))
* **dev-view:** hand the keys to any running TUI and keep its command through screen clears ([40687b7](https://gitlab.com/adea-ai/ade/adea/commit/40687b7018410b33131dbfb5adb91666e3b5bb8e))
* Kanban cards fit their lane; Home names sessions and reads over any scene ([77da017](https://gitlab.com/adea-ai/ade/adea/commit/77da01774667ab7817d856d1537679dd0e124b11))
* **plugins:** browse main's catalog snapshot when the asset branch is missing ([7005b44](https://gitlab.com/adea-ai/ade/adea/commit/7005b443ca6eff6b9027a7042bb51e3b690befbd))
* **qualification:** align artifact reads and request auth checks ([4ec3791](https://gitlab.com/adea-ai/ade/adea/commit/4ec3791520a6072adae1d979b0de02129df17855))
* **release:** accept the .tar.gz command-line archive on Windows ([1d26771](https://gitlab.com/adea-ai/ade/adea/commit/1d267713adcdeb9b62c1aa288ace4919d64279ef))
* **release:** keep the legacy desktop tag route closed ([006da67](https://gitlab.com/adea-ai/ade/adea/commit/006da6790071dde52ad38b52097a7c5319e5df03))
* **release:** keep the tag stage rule on the full desktop route ([4ef58e7](https://gitlab.com/adea-ai/ade/adea/commit/4ef58e7f4d1da442c1bdf672e52ccca2a9f5ba2a))
* **release:** refuse tag handoffs without a configured GitHub lane ([5075a9e](https://gitlab.com/adea-ai/ade/adea/commit/5075a9eb421a8d0271d5676924e9569975fbea58))
* **release:** tag the full desktop lane from the fleet handoff ([e2e6ffc](https://gitlab.com/adea-ai/ade/adea/commit/e2e6ffc0b95f5227e6efcbc05487d04a28157e73))
* **release:** wire the approved Daily preview to the verified GitHub build ([043100e](https://gitlab.com/adea-ai/ade/adea/commit/043100eb8a12b6a3c478b171b9cacaaeed11b019))
* **renovate:** keep the skills rule in packageRules ([4758a9b](https://gitlab.com/adea-ai/ade/adea/commit/4758a9b230687abd43b0253ac5a9c11c27dd2048))
* **skills:** align runtime with the reviewed 1.9.0 pin ([35eb8d6](https://gitlab.com/adea-ai/ade/adea/commit/35eb8d66e70b6be1ffbd9d6c009277d7409c5b39))
* **skills:** match the guarded adapter to the locked SDK ([67d2f17](https://gitlab.com/adea-ai/ade/adea/commit/67d2f1711c8cd260b737b7b2fe2e9e5c5568c991))
* **test:** restore coverage of the test preload guards ([99b4d8f](https://gitlab.com/adea-ai/ade/adea/commit/99b4d8fbae074a71d6a35f2f106b6056c711cd68))
* **ui:** use a semantic token for Home focus contrast ([a0d2a7a](https://gitlab.com/adea-ai/ade/adea/commit/a0d2a7af870659207919adb7217daecfef3d1b26))
* **web:** keep Dev fixtures and Sandbox decoding off startup ([77cf7ec](https://gitlab.com/adea-ai/ade/adea/commit/77cf7ec696beb4b5f03d43cad92ed2e34493e877))
* **web:** resolve Link2 through the canonical Lucide icon ([6b9a484](https://gitlab.com/adea-ai/ade/adea/commit/6b9a4847da80170e006e46fc34b5b122ce3b0162))
* **web:** share the GitLab source and feedback links ([df56712](https://gitlab.com/adea-ai/ade/adea/commit/df567126e312ce0a43a182edb2334236011e6db5))
* **workspace:** keep selected artifact labels after refresh ([1b32a36](https://gitlab.com/adea-ai/ade/adea/commit/1b32a36ca03be0cc89637a6c43a9aba4b19f80d9))


### Performance

* **api:** page the artifact list instead of returning the whole history ([92c70b8](https://gitlab.com/adea-ai/ade/adea/commit/92c70b8064b5b05d9096b1ef2f52c555c760a3e3))
* **db:** give workspace search a trigram index instead of five table scans ([33f3609](https://gitlab.com/adea-ai/ade/adea/commit/33f36097217808d7aba9a3965d856bca57583ce5))
* **db:** index the paged artifact read so a page costs the page ([0ce43d0](https://gitlab.com/adea-ai/ade/adea/commit/0ce43d0b7ef36b63b8734b420ca8aff1bc0ab754))
* **db:** replay addressed turns in one authorized snapshot ([4c6cde9](https://gitlab.com/adea-ai/ade/adea/commit/4c6cde9de73bf8ac41e7a84ed79f92ed52e1476e))
* **desktop:** bound fast failures in machine reachability probes ([002649d](https://gitlab.com/adea-ai/ade/adea/commit/002649dffc322958b8532b2f1c8523a0a5f63907))
* **desktop:** cut git status to one call and reuse the worktree store parse ([e23f793](https://gitlab.com/adea-ai/ade/adea/commit/e23f79306d2c8bdd3de1a901418c55e09be934e5))
* **desktop:** pace terminal output to the renderer's acks ([1989d29](https://gitlab.com/adea-ai/ade/adea/commit/1989d295a8dadbcf68aea009f7e1d075b5fc44ac))
* **desktop:** send live browser frames at the pane’s pixel scale ([9d3f70d](https://gitlab.com/adea-ai/ade/adea/commit/9d3f70d3a58bae2f0fe04d9cf2621af9a702b3c8))
* **desktop:** skip fdatasync for streamed assistant deltas ([988e67e](https://gitlab.com/adea-ai/ade/adea/commit/988e67e70b7f46787f8985054ae70d64ff8a802a))
* **desktop:** sweep expired screenshot captures ([59c7b73](https://gitlab.com/adea-ai/ade/adea/commit/59c7b73c3e942d1957268f70e260f8528daab138))
* **dev-view:** debounce and batch Files pane re-lists ([1414ae5](https://gitlab.com/adea-ai/ade/adea/commit/1414ae532cb9e14201b7065ddb6339edfbdf661f))
* **dev-view:** poll the console tail by ring position, only while visible ([2bd8bb9](https://gitlab.com/adea-ai/ade/adea/commit/2bd8bb92246602a76ce60450a86fb8b1186805cd))
* **dev-view:** re-read only the changed worktree's diff count ([afc96b4](https://gitlab.com/adea-ai/ade/adea/commit/afc96b4ec7712d237bb8b78b2a62d36d29066393))
* **dev-view:** send one cumulative ack per animation frame ([f809d2b](https://gitlab.com/adea-ai/ade/adea/commit/f809d2be086878340b7e40b8367a3a624aea42cf))
* **dev-view:** write terminal output once per frame, not once per host frame ([7dda822](https://gitlab.com/adea-ai/ade/adea/commit/7dda8221f6e3ba25238634955775c14c6e092074))
* **nav:** render stale sidebar dates in the current time zone ([b661178](https://gitlab.com/adea-ai/ade/adea/commit/b661178cbf3b31bdc95d98bb95b6ea305836a860))
* stop rebuilding per-frame context, screen rows and lead approvals ([db810d9](https://gitlab.com/adea-ai/ade/adea/commit/db810d9b290bf5bb3d4e87d294db173ea9a7c7fd))
* **ui:** read one page of artifacts and backfill the ones a message names ([8f09b4c](https://gitlab.com/adea-ai/ade/adea/commit/8f09b4c03148b88ba34c43f1d41e479b7828650b))
* **ui:** reuse date formatters without pinning the time zone ([2bde2d4](https://gitlab.com/adea-ai/ade/adea/commit/2bde2d42b0d0f5b3db2a2e8e78a46487682d1b54))
* **ui:** stop polled lists from re-rendering every row on each tick ([8bca4b7](https://gitlab.com/adea-ai/ade/adea/commit/8bca4b71755ed5a37917008d0910dfeea694bb2c))
* **web:** build the auth service once per request, not once per call site ([202c93e](https://gitlab.com/adea-ai/ade/adea/commit/202c93e183ec294a207600e6c1f7ce0606d00d59))
* **web:** coalesce simultaneous lead child reads ([da5d13a](https://gitlab.com/adea-ai/ade/adea/commit/da5d13aab3d304f1a19e111e9669220305d3ae36))
* **web:** defer desktop workspace warm-up off the startup path ([e4b866b](https://gitlab.com/adea-ai/ade/adea/commit/e4b866bfbb2835aac3502e6c4993c2149d280d19))
* **web:** pause unattended usage reads and back off provider startup retries ([8309d3e](https://gitlab.com/adea-ai/ade/adea/commit/8309d3e1ca2925296fc6aa900a372612eb81a87f))
* **web:** read lead-turn status in one transaction ([a474721](https://gitlab.com/adea-ai/ade/adea/commit/a474721acb8170f3cdf190fb12ba031b15af5d29))
* **web:** sign event replay cursors in parallel ([bc52f6b](https://gitlab.com/adea-ai/ade/adea/commit/bc52f6be3bae9134990f0b7d18fd0aa9dc123fea))


### Reverts

* **db:** build the trigram search indexes out of band, not as a migration ([83fc00a](https://gitlab.com/adea-ai/ade/adea/commit/83fc00a5b41f55610c17a69df3dd375806ea011d))


### Documentation

* animated README clips from the current app ([6264b5c](https://gitlab.com/adea-ai/ade/adea/commit/6264b5cfd9ac59aabd184284bd1c5e61f06977ca))
* bring back the Octy row in the README ([4eb6c36](https://gitlab.com/adea-ai/ade/adea/commit/4eb6c361dc2a2a6bc1052c0605496054bcaf0ecc))
* bring back the Resources row in the README ([166f372](https://gitlab.com/adea-ai/ade/adea/commit/166f372cb20c390c63097455d709f27f15024157))
* README as a product page, prune old evidence, plans and decisions ([232c058](https://gitlab.com/adea-ai/ade/adea/commit/232c0586caae5f15884cfb040f67185f3308eca9))


### Tests

* **auth:** repair qualification coverage and remote chat fixtures ([3a74143](https://gitlab.com/adea-ai/ade/adea/commit/3a741438a450cb4c54516f504dd16a56b2a68acd))
* **desktop:** follow the packaged lane script into scripts/dev-runtime ([ba12d69](https://gitlab.com/adea-ai/ade/adea/commit/ba12d690942ed3c85b11ba46d7f22a0271d4729b))
* recognize workspace library manifests on Windows ([39de459](https://gitlab.com/adea-ai/ade/adea/commit/39de459a5abb1a5e10a365936193f51c6d2896a4))
* refresh the Linux task panel theme baseline ([ec230f6](https://gitlab.com/adea-ai/ade/adea/commit/ec230f61c9f0f409a65bb3609c8cc1c90e9938e3))
* refresh the macOS task panel theme baseline ([82f2b66](https://gitlab.com/adea-ai/ade/adea/commit/82f2b66e6e6f870ec27a13330b7f245e6e219997))
* **scripts:** return the relocated script tests to the coverage run ([fda268f](https://gitlab.com/adea-ai/ade/adea/commit/fda268f9085f09e4736a7be2011490568bbfbb8e))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.3.52 ([7a87dfc](https://gitlab.com/adea-ai/ade/adea/commit/7a87dfcde0ff0af50dec76bed419a92d3fb924a2))
* **evidence:** extract the typed JUnit parser ([a839f88](https://gitlab.com/adea-ai/ade/adea/commit/a839f884f7999d89156fae3a70f71d479546b855))
* **renovate:** open external updates once a week ([0bb9b0a](https://gitlab.com/adea-ai/ade/adea/commit/0bb9b0ad224ccf59fd9459b9fc154ee0e6876896))
* **typescript:** finish the start-script typing and tool-module conversion ([38c72fa](https://gitlab.com/adea-ai/ade/adea/commit/38c72facbb7a05f8e8686b7ba1ecf134dc2f04cc))

## [0.154.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.153.0...v0.154.0) (2026-12-09)


### Features

* **release:** emit a CycloneDX SBOM with every release pipeline ([e20eeba](https://gitlab.com/adea-ai/ade/adea/commit/e20eeba985492eb5587db2bf6fd86b5397c2a126))
* **release:** publish the SBOM as a verified release asset ([2dc3f0f](https://gitlab.com/adea-ai/ade/adea/commit/2dc3f0f99e6daa8cc84c515aa0f1e4b1dacb63fb))
* **release:** stage verified Intel Voice input for the GitHub preview ([c0d4166](https://gitlab.com/adea-ai/ade/adea/commit/c0d416697ad39d7083e404a5bbdea90639b4e198))
* **terminal:** tell agent TUIs whether the terminal is dark or light ([ae805d3](https://gitlab.com/adea-ai/ade/adea/commit/ae805d3a345b39f553971ffbeae5a85bef9bcb5c))


### Bug Fixes

* **ci:** bind Adea hosted installer credentials ([f64df62](https://gitlab.com/adea-ai/ade/adea/commit/f64df62e40c0c206e930a7168403579ad7761d53))
* **ci:** bound Dev View memory and require hosted release tags ([b2a2c64](https://gitlab.com/adea-ai/ade/adea/commit/b2a2c6484d503e52e222e5fe34f04dcd12aab60b))
* **ci:** retain desktop checks after script moves ([be5b0bc](https://gitlab.com/adea-ai/ade/adea/commit/be5b0bca210af72a4c62d519792acaed62a6f26a))
* **deps:** update adea-ai design system ([3d9ca56](https://gitlab.com/adea-ai/ade/adea/commit/3d9ca566f176d53aa49d162874bf72909ce98a26))
* **deps:** update dependency @adea-ai/ui to v0.177.18 ([c782711](https://gitlab.com/adea-ai/ade/adea/commit/c782711c730bc2333b4f0ea157265fe1c522e764))
* **release:** qualify the protected Adea GitHub preview ([a1d9762](https://gitlab.com/adea-ai/ade/adea/commit/a1d9762d1183489177013e82047262aa163c72dc))
* **release:** use the approved GitHub preview token ([a261d9e](https://gitlab.com/adea-ai/ade/adea/commit/a261d9e28324c9f32e9555e630a96935fe3aa1c2))
* **release:** use the production Intel Voice input ([19befe7](https://gitlab.com/adea-ai/ade/adea/commit/19befe7596f11be24b8abac33759e4d43c9fe238))
* repair Adea qualification fixtures and history rebuild cost ([b014b5e](https://gitlab.com/adea-ai/ade/adea/commit/b014b5e80225a7e7cde10b6cb2506cbb37bf8fdb))


### Documentation

* add CITATION.cff ([0197c8f](https://gitlab.com/adea-ai/ade/adea/commit/0197c8fcb79e5bc891ea262834049a31007840b0))
* delete the prose that now lives on the documentation site ([c74431a](https://gitlab.com/adea-ai/ade/adea/commit/c74431afce29e1f1b9e5a351603ac39ece5ef89e))
* point the docs tree at the documentation site ([14491b0](https://gitlab.com/adea-ai/ade/adea/commit/14491b0fc99dfeb76f6f96a4febfbdad8a6c8011))
* purge the evidence and plans for closed milestones ([011d7be](https://gitlab.com/adea-ai/ade/adea/commit/011d7beaa80f7490eb48031b423f1b5b20c3de1f))


### Tests

* **web:** stabilize desktop and workspace browser fixtures ([77aafc9](https://gitlab.com/adea-ai/ade/adea/commit/77aafc9fc3454eb1aa3f8b70c0752e9cb3becd86))


### Maintenance

* Add workspace build prerequisite tests ([ee46647](https://gitlab.com/adea-ai/ade/adea/commit/ee466477f707f97c7b9f92698bf121402e1e4010))
* Align workspace build qualification tests ([c62c625](https://gitlab.com/adea-ai/ade/adea/commit/c62c625b29b54b06e263cbd7ea5cf3480944e3a1))
* Apply the approved Adea preview deadline ([2df1cd5](https://gitlab.com/adea-ai/ade/adea/commit/2df1cd5b08e75fd6a562e3d61c4954ae0a12d1ee))
* **community:** keep CONTRIBUTING where GitLab links it and retire the old handle ([fb2b7b3](https://gitlab.com/adea-ai/ade/adea/commit/fb2b7b3ba3c700be6ab9e9715824ac2369fe8bef))
* **community:** keep the community files where each forge reads them ([fdfe824](https://gitlab.com/adea-ai/ade/adea/commit/fdfe824c1ad7a4c451097fb11d3ac34653809fb2))
* **deps:** update dependency adea-ai/ade/control-plane to v10.3.33 ([d7eae5e](https://gitlab.com/adea-ai/ade/adea/commit/d7eae5ef82b9bc3755702750cf16e25e9e227a06))
* **npm:** point the published package at GitLab ([4ed3621](https://gitlab.com/adea-ai/ade/adea/commit/4ed36215849dad99acb2cec2bcd5639be0d64932))
* point references at GitLab instead of the retired GitHub organisation ([24c1c48](https://gitlab.com/adea-ai/ade/adea/commit/24c1c488b2c471ab3acdeab35aa5751692b429c8))
* point the About dialog at the GitLab project ([dacd6d3](https://gitlab.com/adea-ai/ade/adea/commit/dacd6d38c530980ab6d4aaffd2fd7053d8ad9026))
* retire the old handle ([cab04b7](https://gitlab.com/adea-ai/ade/adea/commit/cab04b700da828eee7ba46d61aa9e993b691eb3a))
* **scripts:** group scripts by domain ([4773f69](https://gitlab.com/adea-ai/ade/adea/commit/4773f69fed3db97a44825269759afba4f31fa3d2))
* sync the shared agent configuration ([cbab00d](https://gitlab.com/adea-ai/ade/adea/commit/cbab00d8038fe7573f605dd23de30392983da5e3))
* sync the shared agent configuration ([7aaf207](https://gitlab.com/adea-ai/ade/adea/commit/7aaf2072856b8fa9a0077e9688095d61dce3b770))
* sync the shared agent configuration from the template ([327bde9](https://gitlab.com/adea-ai/ade/adea/commit/327bde939d64909c9da7f7c60a5affd1e4bcd81a))
* **web:** remove dangling CLAUDE.md shim ([71fe15b](https://gitlab.com/adea-ai/ade/adea/commit/71fe15bcc8ed0909cd23fbb3153af958fc47192b))

## [0.153.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.152.0...v0.153.0) (2026-12-08)


### Features

* **release:** prepare the native GitHub desktop build matrix ([c3514a3](https://gitlab.com/adea-ai/ade/adea/commit/c3514a3e1da5d3b63f4203b0b7b9634c27e6c5fe))
* **release:** stage protected Adea GitHub unsigned preview ([a46c5b4](https://gitlab.com/adea-ai/ade/adea/commit/a46c5b44d98c18d49d326f59505729249363dc7b))


### Bug Fixes

* **dev-view:** machine display names in folder panes, first project step copy ([b64581f](https://gitlab.com/adea-ai/ade/adea/commit/b64581f43991e993985c631b0a3a10aeb24f5e04))

## [0.152.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.151.0...v0.152.0) (2026-12-08)


### Features

* **dev-view:** bind each project to one machine and folder ([#326](https://gitlab.com/adea-ai/ade/adea/issues/326)) ([e72d7a9](https://gitlab.com/adea-ai/ade/adea/commit/e72d7a9b0c216694c383ab9065f866196b0ed6a5))
* **dev-view:** create and run Sandbox sessions ([ac50feb](https://gitlab.com/adea-ai/ade/adea/commit/ac50feb7c119801e4efc167cebc50097e2de9036)), refs [#329](https://gitlab.com/adea-ai/ade/adea/issues/329)
* **dev-view:** Dev view onboarding ([#333](https://gitlab.com/adea-ai/ade/adea/issues/333), [#334](https://gitlab.com/adea-ai/ade/adea/issues/334), [#335](https://gitlab.com/adea-ai/ade/adea/issues/335)) ([28e55d3](https://gitlab.com/adea-ai/ade/adea/commit/28e55d319fdce9f1d3c3834a6bc7b23d16c8cee5))
* **dev-view:** Docker Sandboxes execution provider ([25e569c](https://gitlab.com/adea-ai/ade/adea/commit/25e569c54714637661f0aeca985ebe7a01cbd317))
* **dev-view:** execution modes and Machines settings ([#325](https://gitlab.com/adea-ai/ade/adea/issues/325), [#337](https://gitlab.com/adea-ai/ade/adea/issues/337)) ([94499ce](https://gitlab.com/adea-ai/ade/adea/commit/94499ce25d384c6a8f731c31008649fc25508e80))
* **dev-view:** local and worktree execution providers ([#327](https://gitlab.com/adea-ai/ade/adea/issues/327), [#328](https://gitlab.com/adea-ai/ade/adea/issues/328)) ([2f08816](https://gitlab.com/adea-ai/ade/adea/commit/2f08816c05e7af5c0add4d4a72fe8fa6b75d0ae7))
* **dev-view:** per-machine harness inventory ([#332](https://gitlab.com/adea-ai/ade/adea/issues/332)) ([a9b3036](https://gitlab.com/adea-ai/ade/adea/commit/a9b3036b7d567b8f5d549b789dc093b4cd2f1388))
* **dev-view:** per-machine prerequisite manager ([#330](https://gitlab.com/adea-ai/ade/adea/issues/330)) ([5b2fc4f](https://gitlab.com/adea-ai/ade/adea/commit/5b2fc4fd793ddff695ab9e548e70ce9f49c41673))
* **dev-view:** route every session tool through its execution context ([61f4c5b](https://gitlab.com/adea-ai/ade/adea/commit/61f4c5bea15b511612e4c68f5a9353713a2deeb9)), refs [#338](https://gitlab.com/adea-ai/ade/adea/issues/338)
* **dev-view:** unified machine connection and LAN discovery ([#331](https://gitlab.com/adea-ai/ade/adea/issues/331)) ([055409e](https://gitlab.com/adea-ai/ade/adea/commit/055409ea046356f9dadbc1370d588448dfec2d48))
* **release:** define the hosted desktop-v2 cohort ([8581026](https://gitlab.com/adea-ai/ade/adea/commit/85810269d6a84e45178c33a2193560b77ee5bc43))
* **release:** mirror verified Adea installers to GitHub ([0e82e9b](https://gitlab.com/adea-ai/ade/adea/commit/0e82e9b49fa1eae07cc870c1e4a97aca858c93dd))


### Bug Fixes

* **ci:** verify the readiness receipt before merge ([e2c53c6](https://gitlab.com/adea-ai/ade/adea/commit/e2c53c636d449171087dbb2a76f1926b06829693))
* **deps:** bind the verified App Framework 0.77.21 release ([b7cfb1d](https://gitlab.com/adea-ai/ade/adea/commit/b7cfb1d782cbce682a8b40e670ac5c9e894ea0dc))
* **deps:** pin Framework 0.77.25 for Intel packaging ([7ea44d2](https://gitlab.com/adea-ai/ade/adea/commit/7ea44d248bbb69a754556f1be53558ec357c13e4))
* **deps:** update dependency @adea-ai/ui to v0.177.12 ([7edd644](https://gitlab.com/adea-ai/ade/adea/commit/7edd6449f0b28614fb13136152a824fdc6584b95))
* **deps:** update dependency @adea-ai/ui to v0.177.13 ([7461de8](https://gitlab.com/adea-ai/ade/adea/commit/7461de8d7aaad003678f2fb61bcc5a6a7f545cb3))
* **deps:** update dependency @adea-ai/ui to v0.177.14 ([4a939fc](https://gitlab.com/adea-ai/ade/adea/commit/4a939fca9801b8dbb324bc9dae521814dcc1d117))
* **deps:** update dependency @adea-ai/ui to v0.177.15 ([066eacb](https://gitlab.com/adea-ai/ade/adea/commit/066eacb5fd69ecda0f298b630a3ae8ef8572938e))
* **deps:** update external major dependencies (major) ([d204d2b](https://gitlab.com/adea-ai/ade/adea/commit/d204d2bbff20e8bde290cc6e128fee80ed2bdc99))
* **desktop:** verify Intel Mac release payload provenance ([5e84388](https://gitlab.com/adea-ai/ade/adea/commit/5e843884b1d7bd3fcc313dc557f2aa43a29e3782))
* **dev-view:** archived worktrees, complete sandbox handoff and Linux file chooser ([3261733](https://gitlab.com/adea-ai/ade/adea/commit/3261733cbddcd433ac79a0ccba8e57f5a52030ae))
* **dev-view:** close [#336](https://gitlab.com/adea-ai/ade/adea/issues/336) qualification gaps (sandbox orphan, vertical mode mark, dead migration planner) ([8e41aef](https://gitlab.com/adea-ai/ade/adea/commit/8e41aef6657856341a01eb11752e0bcce812ccbe))
* **dev-view:** execution mode and sandbox follow-ups ([2f6ed09](https://gitlab.com/adea-ai/ade/adea/commit/2f6ed09a01ea5675da03371d8ce60573a45638c6)), refs [#343](https://gitlab.com/adea-ai/ade/adea/issues/343)
* **dev-view:** find git on Windows and never fall back to Local ([b35a271](https://gitlab.com/adea-ai/ade/adea/commit/b35a271f1f920d6f9c4f698b46a3e2106013031c))
* **dev-view:** keep an SSH folder's terminals in a stable order ([f11e174](https://gitlab.com/adea-ai/ade/adea/commit/f11e174df4d3dda687d39b93f4ca1167a7a4411b)), refs [#346](https://gitlab.com/adea-ai/ade/adea/issues/346)
* **dev-view:** keep work on sandbox delete and Linux qualification record ([01c5b7a](https://gitlab.com/adea-ai/ade/adea/commit/01c5b7ab64ce559663a1941a5d9b252211092a5d))
* **dev-view:** reattach a kept shell at the pane's size with its scrollback ([bc97b54](https://gitlab.com/adea-ai/ade/adea/commit/bc97b549bd51836161475b37d66aed854dd24865))
* **dev-view:** repaint switched terminals, settle the grid before replay, keep pane layouts and agents ([5bd7c41](https://gitlab.com/adea-ai/ade/adea/commit/5bd7c41e8d7b8f13be8ceb9a090d84843a863abd))
* **dev-view:** sandbox start failures and Windows qualification record ([52c31ff](https://gitlab.com/adea-ai/ade/adea/commit/52c31ff9431917bd4856d387eb17f0dce96d8daa))
* **dev-view:** show the clicked terminal of an SSH machine folder ([8d99a55](https://gitlab.com/adea-ai/ade/adea/commit/8d99a554de41f278c704f2691d9b504cc0bf6c8e)), refs [#346](https://gitlab.com/adea-ai/ade/adea/issues/346)
* **dev-view:** SSH machine projects use their machine's modes; repair remote harnesses ([6ac4033](https://gitlab.com/adea-ai/ade/adea/commit/6ac4033ce4ae212fc48adbaf20a816aa52deab53))
* **dev-view:** start Windows sessions and surface prepare failures ([7e9055e](https://gitlab.com/adea-ai/ade/adea/commit/7e9055e6f3c213614997e90fafb6634d5163ed8b))
* **dev-view:** use spacing tokens in the Resources pane ([49bae32](https://gitlab.com/adea-ai/ade/adea/commit/49bae329a0b597f3029b807e9a1aff34471b7359))
* **dev-view:** Windows worktree paths, mode overrides and sandbox lifecycle ([d02afbb](https://gitlab.com/adea-ai/ade/adea/commit/d02afbb1a7c33b888079c70fb6eaa2d1ed6b2cd3))
* **dev:** allow changing a GitButler machine to Worktree ([79d085a](https://gitlab.com/adea-ai/ade/adea/commit/79d085a8fb8bd5ba5300a1305107c4e0fb75a0bd))
* **machines:** offline in seconds, waiting terminal start, machine names, folder row, tab pick ([b39a70e](https://gitlab.com/adea-ai/ade/adea/commit/b39a70e8190978ed240cfad6b8b6cb1c8961a0ca)), refs [#341](https://gitlab.com/adea-ai/ade/adea/issues/341)
* **machines:** one machine status, offline refusals, ordered remote terminal input ([999e24c](https://gitlab.com/adea-ai/ade/adea/commit/999e24cf3f4c9fac6da3cd8a7748549c0403a112))
* **release:** attach a verified website installer receipt ([7166841](https://gitlab.com/adea-ai/ade/adea/commit/71668419fbcb14dd0b802f4a4040e7a41ff55ea3))
* **release:** supply Linux CEF build prerequisites ([7ca8586](https://gitlab.com/adea-ai/ade/adea/commit/7ca8586ceae5d7bf68e31e971c49c3953abd6bcd))
* **release:** verify GitHub assets without publishing credentials ([dc58d94](https://gitlab.com/adea-ai/ade/adea/commit/dc58d943607243d684b304565073752e4fc29539))


### Documentation

* **adea:** remove the migrated management operation record ([7dcdb6a](https://gitlab.com/adea-ai/ade/adea/commit/7dcdb6a81c3a1deb523cbaa62aafb53869eafa4f))
* **readme:** lead with Adea downloads and the product canvas ([da4ac03](https://gitlab.com/adea-ai/ade/adea/commit/da4ac03757531fae19fa9e92505c7e6d6fe3a4b8))
* record milestone 4 device runs (macOS, two machines, delete rechecks) ([771bcd4](https://gitlab.com/adea-ai/ade/adea/commit/771bcd4e3430ed34be54f4f2432c55a62d57ccae))
* record Ubuntu and more SSH-host device runs for milestone 4 ([ef1812b](https://gitlab.com/adea-ai/ade/adea/commit/ef1812be804a7844da29e985eb9f0b36acf12624))
* record Ubuntu sandbox rows and SSH Q11 recheck ([83670ab](https://gitlab.com/adea-ai/ade/adea/commit/83670ab76e7eb37d8cc61bf4834561dfaea84bc2))


### Tests

* **adea:** repair coverage fixture and the unread board scenario ([1bbbc66](https://gitlab.com/adea-ai/ade/adea/commit/1bbbc6676054800884e0b5a8b1e88e46e159ec64))
* **dev-view:** cross-platform qualification record and failure-path tests ([#336](https://gitlab.com/adea-ai/ade/adea/issues/336)) ([f133c87](https://gitlab.com/adea-ai/ade/adea/commit/f133c8779f5671cb95f33ee201b7989057ea543d))
* **release:** guard the GitLab shared-package publisher ([265779b](https://gitlab.com/adea-ai/ade/adea/commit/265779bfb8078bb9f20b596f4216a029bfc6db02))
* **web:** align native fixture and dev sidebar accessibility assertions ([51753ea](https://gitlab.com/adea-ai/ade/adea/commit/51753ea8c7df806ae64cff6265b6a13831cc0989))
* **web:** follow the Effect entry access in apps/web tests ([68f8ed6](https://gitlab.com/adea-ai/ade/adea/commit/68f8ed61672ffc569d5e733585bce5e77c195957))
* **web:** match usage ranges and permissions navigation ([eb00051](https://gitlab.com/adea-ai/ade/adea/commit/eb000514d3671cc4bf9e00d747aca9954dace5fd))
* **web:** verify current Linux browser baselines and task navigation ([7f5c55c](https://gitlab.com/adea-ai/ade/adea/commit/7f5c55cdc7bbf503a0931854e195f60586aa7c2a))
* **web:** verify current machine settings and Dev runtime controls ([d56f3bf](https://gitlab.com/adea-ai/ade/adea/commit/d56f3bf1d0e906a49fd832b0e5e48d19bf67a948))
* **web:** verify the current appearance and file manager controls ([21757f2](https://gitlab.com/adea-ai/ade/adea/commit/21757f20969c4cffc816e1797b2da576c337e0e5))


### Maintenance

* **ci:** remove the retired GitHub npm publishing workflow ([4f94ab7](https://gitlab.com/adea-ai/ade/adea/commit/4f94ab7427f5937a999066701bda29609706846c))
* **ci:** retire legacy GitHub workflows ([398e706](https://gitlab.com/adea-ai/ade/adea/commit/398e7065c5c4f5a3a84504272d92593864552caa))
* **deps:** update dependency adea-ai/ade/control-plane to v10.3.30 ([a667b1e](https://gitlab.com/adea-ai/ade/adea/commit/a667b1ea89097ec6e7a3b528bcce24524f625308))
* remove stale code, dead declarations and superseded docs ([e065996](https://gitlab.com/adea-ai/ade/adea/commit/e0659967721aaed18cf43ce94a3e250f3100bd29))
* **repo:** prune generated files and dormant GitHub workflows ([d69aa5c](https://gitlab.com/adea-ai/ade/adea/commit/d69aa5cc281cd2a6aca719bef10c8a3f99044b0f))
* **scripts:** group checks, assets, fixtures and diagnostics ([92603b4](https://gitlab.com/adea-ai/ade/adea/commit/92603b49bf7751cb6c0e277deb211f4ba91e38cf))
* **scripts:** group database tools ([1c42320](https://gitlab.com/adea-ai/ade/adea/commit/1c42320dc1e7a9ae6e63f25e8b9046e5cd7e9045))
* **scripts:** group development runtime reports ([356b78f](https://gitlab.com/adea-ai/ade/adea/commit/356b78ff713a31fbf853fefc8707daad57ff3374))
* **scripts:** group installed-app verification tooling ([b33f27b](https://gitlab.com/adea-ai/ade/adea/commit/b33f27b24f28848070b0b2f155b61b4d74f39b04))
* **scripts:** group the local build-cache tooling ([2d9e696](https://gitlab.com/adea-ai/ade/adea/commit/2d9e6968690fdc52aba7a5b77c4acc333adb42be))
* **skills:** remove Three.js agent skills from Adea ([c7feda7](https://gitlab.com/adea-ai/ade/adea/commit/c7feda74ee09357682a113aa311db5cface91517))

## [0.151.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.150.0...v0.151.0) (2026-12-06)


### Features

* **desktop:** Glass on macOS blurs the desktop behind the window ([4a2b017](https://gitlab.com/adea-ai/ade/adea/commit/4a2b017063e2d926eeaa8ab3e38aa000a8b614fb))
* **desktop:** layer the page on macOS so the focused pane and menus read a step stronger ([53a3edd](https://gitlab.com/adea-ai/ade/adea/commit/53a3edde07f0a26a688fe52c3384ad5edbefe17b))
* **desktop:** per-pane window layers and acrylic Glass on Windows (WebView2) ([e4a43fd](https://gitlab.com/adea-ai/ade/adea/commit/e4a43fda3970589cab5bc5c97bbcd470856586af))
* **desktop:** render Windows with WebView2 instead of bundled CEF ([74ba455](https://gitlab.com/adea-ai/ade/adea/commit/74ba4555766de6c5abb57641c3aace7cfb8366d6))
* **desktop:** Window Opacity (Opaque, Transparent, Glassy) fades the whole window ([578d867](https://gitlab.com/adea-ai/ade/adea/commit/578d8670ab6eaa7b8b0414c28fcff562732237bd))
* **desktop:** Window Opacity Glass (renamed from Glassy), Glass strength slider, options on one row ([3f979ee](https://gitlab.com/adea-ai/ade/adea/commit/3f979ee6f86cddd1f7f379046e89b7be5c5b1143))
* **desktop:** Window Opacity Transparent strength slider (Omarchy's 98.5% by default) ([911ce55](https://gitlab.com/adea-ai/ade/adea/commit/911ce55c074caf9d6cbce69748a5c61bb68059d9))
* **dev-view:** adopt ui Toolbar, Listbox and ComboboxField; enable no-component-roles ([673013f](https://gitlab.com/adea-ai/ade/adea/commit/673013f260c23542ce1be01ba9e8fdd428f9af1b))
* **dev-view:** one-click junk clean in Resources ([b4b9e3e](https://gitlab.com/adea-ai/ade/adea/commit/b4b9e3e6915a1b888657bf9966cc0074ad11fde8))
* shared dictation mic button in Agent, terminal toolbar and Chat UI (ui 0.172.1) ([ae521c3](https://gitlab.com/adea-ai/ade/adea/commit/ae521c3455b2832f4ffef6dcdae6d6f9eede5b1f))
* **ui:** draw usage gauges with the design system Meter (ui 0.175.1) ([b55b739](https://gitlab.com/adea-ai/ade/adea/commit/b55b739a91f144c11c3bd8b34d9ebaee6fc07402))
* **workspace-ui:** Appearance Tooltips setting and one rail tip (ui 0.173.0) ([e933cd3](https://gitlab.com/adea-ai/ade/adea/commit/e933cd3cfd5c7da292bbf924ebc471c4558a60df))


### Bug Fixes

* **chat:** drop a CLI's usage tips from Chat UI replies ([02d17fb](https://gitlab.com/adea-ai/ade/adea/commit/02d17fb9b5ab01c20e14e39a36eb5a00d4c2a2d1))
* **deps:** align App Framework and Voice at 0.77.11 ([150b1b7](https://gitlab.com/adea-ai/ade/adea/commit/150b1b7a2f98b2799c32b12af5d326c4f82fd47e))
* **deps:** align app-framework and voice at 0.77.8 ([cef17c5](https://gitlab.com/adea-ai/ade/adea/commit/cef17c5f9a6f2a2c21d7a1b114e4807310b30eed))
* **deps:** align app-framework and voice pins ([520ddb0](https://gitlab.com/adea-ai/ade/adea/commit/520ddb07c545e4fd48929ae902e17658bdcda6e5))
* **deps:** pin minimatch to patched 11.0.10 ([3437a20](https://gitlab.com/adea-ai/ade/adea/commit/3437a200f3906b8652fad8a4ad82c833ff6e297d))
* **deps:** pin verified App Framework 0.77.12 ([e87f341](https://gitlab.com/adea-ai/ade/adea/commit/e87f341f8e049104b43adb9b906985980730d025))
* **deps:** update adea-ai design system ([88765e5](https://gitlab.com/adea-ai/ade/adea/commit/88765e5c47aebbec3a791e9ef71e9c75937813f1))
* **deps:** update adea-ai design system ([7ba865e](https://gitlab.com/adea-ai/ade/adea/commit/7ba865e7a154cbcea7188fff16b3332fa1662174))
* **deps:** update adea-ai design system ([751634b](https://gitlab.com/adea-ai/ade/adea/commit/751634b4700eb8cfb269e4631b301749b0dfc695))
* **deps:** update dependency @adea-ai/ui to v0.175.2 ([3b51257](https://gitlab.com/adea-ai/ade/adea/commit/3b51257f05decf4a33c9f69278f1525bdeb50ff1))
* **deps:** update dependency @adea-ai/ui to v0.177.11 ([ab1a1b4](https://gitlab.com/adea-ai/ade/adea/commit/ab1a1b4cab6c887fbfce2550e14893d596558d26))
* **deps:** update dependency @adea-ai/ui to v0.177.5 ([bad96e3](https://gitlab.com/adea-ai/ade/adea/commit/bad96e3757118847ed0be42eb587c212133dfbb6))
* **deps:** update dependency @adea-ai/ui to v0.177.9 ([0e7edca](https://gitlab.com/adea-ai/ade/adea/commit/0e7edcacdd906c26a4d2ac9c6d125dc931c5fd87))
* **desktop:** an old Codex session log never replaces a newer live ChatGPT reading ([9bdeef1](https://gitlab.com/adea-ai/ade/adea/commit/9bdeef1337b3aab6dd9992cf631382274e52cddb))
* **desktop:** give the device-local Pi host its keyring head file ([4afa9f1](https://gitlab.com/adea-ai/ade/adea/commit/4afa9f1d104fff18b1d5b8c4caa209d1d55bd0f6))
* **desktop:** no blank window on a quick relaunch on Windows ([22902ad](https://gitlab.com/adea-ai/ade/adea/commit/22902adaf92b105b559e7e396e4bf56bd7d55a92))
* **desktop:** Window Opacity works on macOS (load the native helper) ([927dd09](https://gitlab.com/adea-ai/ade/adea/commit/927dd095720b8e4f9651339b1a6fd20f4a9021d1))
* **dev-runtime:** end closed panes' terminals for good and show other workspaces' shells ([3cbd66d](https://gitlab.com/adea-ai/ade/adea/commit/3cbd66d4cc50dfd556f4f2c410b984db9fb5e705))
* **dev-view:** polish the Resources panel and stop counting your checkouts as ADEA's storage ([26a5058](https://gitlab.com/adea-ai/ade/adea/commit/26a5058c024734bc7745f05cb90d5fa875eaf3fb))
* **home:** use a centered semicircle for usage quotas ([170d0ea](https://gitlab.com/adea-ai/ade/adea/commit/170d0ea27673b8e063cf319983a074ce43079965))
* same-look dropdowns and pickers on Mac, Windows and Linux (ui 0.174.0) ([18cc104](https://gitlab.com/adea-ai/ade/adea/commit/18cc1043740aa23185115e9417a8fd445253fd60))
* **ui:** chat unread is the accent dot; Git section counts are muted text ([3f686e9](https://gitlab.com/adea-ai/ade/adea/commit/3f686e9be11f3275763d41ca4a4c08bc29d500c0))
* **usage-limits:** Settings shows the same limit window Home does ([2afbb8e](https://gitlab.com/adea-ai/ade/adea/commit/2afbb8e5158e9830aa9a97553fc4dde886011c06))
* **web:** cut Hyperdrive queries per poll so an open client stays inside the free quota ([61ebb9f](https://gitlab.com/adea-ai/ade/adea/commit/61ebb9f93fe429389ccf9abd72b48b385097a988))
* **web:** log the error behind "Unable to open Adea" ([08fb08a](https://gitlab.com/adea-ai/ade/adea/commit/08fb08abeb5839810a3c7b3a3014af6361fe85b5))


### Maintenance

* **deps:** app-framework 0.76.0 + voice 0.8.1; sidebar toggle tip shows the live chord ([2baf8c3](https://gitlab.com/adea-ai/ade/adea/commit/2baf8c315e42a630ea95e419b081413db42da7b2))
* **deps:** update dependency adea-ai/ade/control-plane to v10.3.26 ([df3b48b](https://gitlab.com/adea-ai/ade/adea/commit/df3b48b7f4aa0f4afbc132e1726caf9f8f0b2d36))

## [0.150.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.149.0...v0.150.0) (2026-12-04)


### Features

* **appearance:** Agent view setting (Agent TUI | Chat UI), no CLI / Chat switch on panes ([2685061](https://gitlab.com/adea-ai/ade/adea/commit/26850615f54efac1c2c838eca6e1c7cdea175658))
* **chat:** Chat UI drives any agent CLI through its terminal ([6ad65d3](https://gitlab.com/adea-ai/ade/adea/commit/6ad65d3e97d0c60d51bcd6075e7e1979bcfab873))
* **dev:** session tabs take the top bar row ([97abbb5](https://gitlab.com/adea-ai/ade/adea/commit/97abbb5617492d29840c98a460f3f355843a0592))


### Bug Fixes

* **chat:** Chat UI reads real CLIs cleanly and never answers a CLI's menu for you ([9d852c0](https://gitlab.com/adea-ai/ade/adea/commit/9d852c0c2f54c21bc3e94a85bb27096cb19c2e35))
* **chat:** show a CLI's own question as its screen shows it ([82dc0dc](https://gitlab.com/adea-ai/ade/adea/commit/82dc0dc17070fb5dc66263493037075a02a0c057))
* Dec 4 app feedback (window drag, notifications, archive, usage, dropdowns, tooltips, layout) ([f580b73](https://gitlab.com/adea-ai/ade/adea/commit/f580b73d18c398095e795e1c7a12a365b96790b3))
* **design:** open Claude Design canvases in the system browser ([cdb2a3e](https://gitlab.com/adea-ai/ade/adea/commit/cdb2a3e1f49cf6044f622f1247b3d5a1e0f3e4f5))
* **desktop:** accept Windows drive and UNC paths when authorizing a project root ([50b318d](https://gitlab.com/adea-ai/ade/adea/commit/50b318d3ca95eeb25a82525de8507a7433d31dc4)), refs [#323](https://gitlab.com/adea-ai/ade/adea/issues/323)
* **desktop:** use Windows-aware paths for bootstrap cwd and the native folder dialog ([829c801](https://gitlab.com/adea-ai/ade/adea/commit/829c801da4de7ce647b84bc9e6f291e230339443))
* **dev-view:** terminal panes fill their pane again after the kept-pane wrapper ([6ad978c](https://gitlab.com/adea-ai/ade/adea/commit/6ad978c918914933940e7a343ceac8e30c749686))
* **dev:** drop the Git pane's repository row; Files bar names the workspace folder ([41acbbd](https://gitlab.com/adea-ai/ade/adea/commit/41acbbdb5cecce31aa37ad7f74e928cca68e6bd3))
* **git:** normalize diff prefixes for hunk operations ([023ece1](https://gitlab.com/adea-ai/ade/adea/commit/023ece11acc9b79c5ffe119a4b63ef7e3ad9ae9e))
* **relay:** keep every keyring revision and seed the Pi host keyring head (CP190-F45, CP190-F46) ([10f53bf](https://gitlab.com/adea-ai/ade/adea/commit/10f53bfb5040bf1a922ca8d9a260c0ebbc334cbb))
* **repos:** read default branch from local config ([3416745](https://gitlab.com/adea-ai/ade/adea/commit/34167459e8a86decea131816f7498e259525327b))
* **terminal:** remove ADEA_ variables in the PowerShell wrapper ([1996160](https://gitlab.com/adea-ai/ade/adea/commit/1996160a79394738d3a09135b601d2918996f633))
* **terminal:** start a Windows shell in session terminals ([da98663](https://gitlab.com/adea-ai/ade/adea/commit/da98663369331070f598884bf0a8cb6b196bd58f))
* **ui:** one icon-button size per context across the app ([96b450d](https://gitlab.com/adea-ai/ade/adea/commit/96b450db5aa677a9406a74c6674cffecc19b94f9))


### Performance

* **dev:** instant session tab switches; new tabs start the harness without a prompt flash ([72f52c3](https://gitlab.com/adea-ai/ade/adea/commit/72f52c346bb9b6c6163a0e1e3b8e38e35003dff0))


### Tests

* **dev-view:** expect the system copy cursor on terminal chips ([df1a508](https://gitlab.com/adea-ai/ade/adea/commit/df1a5089e4b9eb1c8a7ea8994c78e63913da2ada))
* **scripts:** fix failing scripts tests on main ([e4f2a43](https://gitlab.com/adea-ai/ade/adea/commit/e4f2a4399ce80efe2cdb4ba056d73b39eae6236e))


### CI

* include ci-templates d1300d07 for the macOS job TMPDIR fix ([59bd65c](https://gitlab.com/adea-ai/ade/adea/commit/59bd65cd9e78d4b2914fadb42aa25f27f80582a6))
* **release:** pin aws-cli in mise for the Linux release lane ([6eaf1d6](https://gitlab.com/adea-ai/ade/adea/commit/6eaf1d6fb82623eddc58cd1b930f6294afcea47b))
* **release:** pin the release helper to a21c89e ([1361db4](https://gitlab.com/adea-ai/ade/adea/commit/1361db49023933f3a111c51ae44e4d3e90deee31))


### Maintenance

* **auth:** own request and entry access with Effect ([7e0a90e](https://gitlab.com/adea-ai/ade/adea/commit/7e0a90e40e344cb3d07ad3f72557184fbc7f3019))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.16.0 ([a0f5b1c](https://gitlab.com/adea-ai/ade/adea/commit/a0f5b1cbc729c131a7bb55a5de23c6dfe3fcf29b))
* **deps:** update dependency adea-ai/ade/control-plane to v10.3.22 ([458dbb1](https://gitlab.com/adea-ai/ade/adea/commit/458dbb11154653b7532bb0d25c282b8fa86d37e4))

## [0.149.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.148.0...v0.149.0) (2026-12-04)


### Features

* **dev-view:** continue the harness conversation between CLI and chat ([a3b9100](https://gitlab.com/adea-ai/ade/adea/commit/a3b91000a1237fd0f3e563544090bbcc67fd21a4))
* **dev-view:** continue the harness conversation from chat in the CLI ([7f2d2bb](https://gitlab.com/adea-ai/ade/adea/commit/7f2d2bb79c297adc4582aeee7048a83c1a1e4433))
* **dev-view:** VS Code layout for the Files section bar and Git pane ([4696ab9](https://gitlab.com/adea-ai/ade/adea/commit/4696ab99e639e7e7a4167d1532d0f69e9e936c91))
* **dev:** GitLab push and merge requests in the Git pane ([37b3c1c](https://gitlab.com/adea-ai/ade/adea/commit/37b3c1c9fae61af0c478b36c8ea4965298c43e8d))
* **harness:** isolate OpenCode 2.x launches with a per-launch policy home ([bbe209b](https://gitlab.com/adea-ai/ade/adea/commit/bbe209bbd4f4c852148f5244784efaf45d975296))
* **help:** link the Help Center shortcuts to Keyboard settings ([c29eba3](https://gitlab.com/adea-ai/ade/adea/commit/c29eba35703c9117ddbd6b12755ad034b652896d))
* **relay:** approve a new machine with a recovery key when no approver is online ([28dd3b0](https://gitlab.com/adea-ai/ade/adea/commit/28dd3b0441a60ce2afef907c385e3b47f38a69d8)), refs [#322](https://gitlab.com/adea-ai/ade/adea/issues/322)
* **release:** use the shared Framework channel rollout ([42bfb0a](https://gitlab.com/adea-ai/ade/adea/commit/42bfb0a4366c5f93e8fd0a5415ef845803e18b82))


### Bug Fixes

* **browser:** opening a Claude Design canvas no longer shows "claude.ai is blocked" ([908608b](https://gitlab.com/adea-ai/ade/adea/commit/908608bd8d113f8b72f4f5dfaf27647652b70943))
* **deps:** update adea-ai design system ([694063e](https://gitlab.com/adea-ai/ade/adea/commit/694063e36d4d2de60e6815881991e5d05f58ad45))
* **deps:** update dependency @adea-ai/ui to v0.170.0 ([ae507a0](https://gitlab.com/adea-ai/ade/adea/commit/ae507a0050d5ba758811b3580aefd9f4f8733bff))
* **deps:** update dependency @adea-ai/ui to v0.170.1 ([4c9fd7d](https://gitlab.com/adea-ai/ade/adea/commit/4c9fd7d6150d239c985da81e83f69c52e8fa6a0c))
* **dev-view:** Add machine choices full width; real-runtime e2e follows the sheet and wrapper-gated command input ([2e60c5e](https://gitlab.com/adea-ai/ade/adea/commit/2e60c5e2a7576f4f5beca8b819f635bc88df3e9c))
* **dev:** avoid scanning plain history replies past the preview ([88ee83d](https://gitlab.com/adea-ai/ade/adea/commit/88ee83d443c81e5cc592d617f1a2b3ba587c6b05))
* **privacy:** start the completion sound player with telemetry off ([4fdea52](https://gitlab.com/adea-ai/ade/adea/commit/4fdea52ecb53a3d57b528b8d63cb59d0aea52b2e))
* **settings:** compact Who manages devices grid, and no control flush against a section border ([fbf83a0](https://gitlab.com/adea-ai/ade/adea/commit/fbf83a05a700fb7955fa7b9b9bf13fd5929cbb9c))
* **ui:** one small accent dot instead of numbered badges ([5247017](https://gitlab.com/adea-ai/ade/adea/commit/52470173b151f906ba0164035fc265c6849c4eb0))


### Performance

* **web:** parse the desktop trusted origins once per configured value ([82b4117](https://gitlab.com/adea-ai/ade/adea/commit/82b4117481fe18005c6917cbe16b79956e9b0d9b))


### Tests

* **browser:** wait for the initial viewport fit ([3ece4f5](https://gitlab.com/adea-ai/ade/adea/commit/3ece4f5b0ad4b91c625e2f158ae54d78c9af8952))
* **dev:** build the exact cited reply size in constant passes ([11a2808](https://gitlab.com/adea-ai/ade/adea/commit/11a28085507f7b581df10323aa69f23e2edccadf))
* **e2e:** pre-check round 4 baselines, sidebar minimum, load-proof cost tests, Files bar branch name ([5e3839f](https://gitlab.com/adea-ai/ade/adea/commit/5e3839f455c929c78f7350b8218459489030aeb2))
* **e2e:** put the agent-view-local store under a base the Pi host trusts ([d89fe46](https://gitlab.com/adea-ai/ade/adea/commit/d89fe46400be583a5f51c0e15559579322fd1c03))
* **e2e:** re-cut stale Linux chat-view and workspace baselines (pre-check round 2) ([e10852c](https://gitlab.com/adea-ai/ade/adea/commit/e10852c3d69e4727a7968bd6c7d7fa82bb13a0af))
* **e2e:** re-cut workspace-project-populated-light from pre-check round 2 ([964a0a5](https://gitlab.com/adea-ai/ade/adea/commit/964a0a5a37db8d227cca89d7bb703479ae173d50))
* **e2e:** refresh ChatView attention and reconnect baselines ([1d950d7](https://gitlab.com/adea-ai/ade/adea/commit/1d950d757d39dcf75f0cf97c83a392cd748e5fca))
* **e2e:** refresh reviewed ChatView live-indicator baselines ([224c812](https://gitlab.com/adea-ai/ade/adea/commit/224c8121d763936cd63c85aff4617cbee5e5fdf3))
* **e2e:** refresh reviewed workspace appearance and task baselines ([0bd178b](https://gitlab.com/adea-ai/ade/adea/commit/0bd178b454af492e6ed1789111cfcaa216704590))
* **e2e:** verify the terminal menu's split-right shortcut ([1eca7f6](https://gitlab.com/adea-ai/ade/adea/commit/1eca7f60b1481a181078fbf7416414b0a4c84b80))
* **e2e:** wait for the pending annotate before rejecting it; show why the Agent view sidecar's host exited ([4d5c32b](https://gitlab.com/adea-ai/ade/adea/commit/4d5c32bc77f64303f7cb0ae5eb43cf416d7a6790))
* **scripts:** allow the terminal block frames' see-through status tint ([4b7f175](https://gitlab.com/adea-ai/ade/adea/commit/4b7f1753e7f7cff0972003d58f6827fb8514b391))
* **scripts:** cover the privacy child-process check and channel proof CLIs ([aa1c950](https://gitlab.com/adea-ai/ade/adea/commit/aa1c950b9e952be6a605bbfd5e5f57804c115c2f))
* **web:** the approvers keyring read also reads relay presence ([65b8187](https://gitlab.com/adea-ai/ade/adea/commit/65b8187779f1746337bf8442a6462afe7743b8bd))


### Maintenance

* **lint:** turn on adea/settings-rows-children with @adea-ai/ui 0.170.0 ([a95d807](https://gitlab.com/adea-ai/ade/adea/commit/a95d8078b7014225e7bc87fc48508a0a5234b306))

## [0.148.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.147.0...v0.148.0) (2026-12-04)


### Features

* **cli:** add a connected-machine soak sampler and verdict for adea serve ([e00eead](https://gitlab.com/adea-ai/ade/adea/commit/e00eead36bc67b92d1cf2918a156a80019d67cc4))
* **desktop:** play a subtle sound when a turn finishes ([89d95ee](https://gitlab.com/adea-ai/ade/adea/commit/89d95ee49318d9db87f6f7e356d41224d7c333cf))
* **dev-runtime:** hand a harness conversation between terminal and chat ([80b6e08](https://gitlab.com/adea-ai/ade/adea/commit/80b6e081e1ac9bb82c9e40d9d8528e422266218e))
* **dev-view:** highlight the zoom button on a zoomed pane ([b57c27a](https://gitlab.com/adea-ai/ade/adea/commit/b57c27afc2a3f3074d732556e5225d25608de341))
* **dev-view:** one-line commit box and compact history in the Source control pane ([77592bc](https://gitlab.com/adea-ai/ade/adea/commit/77592bc088e8208ffc9bf21e78f88ac6eef516c0))
* **dev-view:** pick the split for an opened file from the current layout ([38e2383](https://gitlab.com/adea-ai/ade/adea/commit/38e238330ab4002ac51893bb5880c2db3bcc57b5))
* **dev-view:** show chat in the agent's own pane with a CLI / Chat switch ([260e80f](https://gitlab.com/adea-ai/ade/adea/commit/260e80f4406c49cd00060c76865f99fd19e7f80c))
* **packaging:** dry-run channel publisher and container install proofs ([6e44b72](https://gitlab.com/adea-ai/ade/adea/commit/6e44b720e93ad36169bcd6998afe46dea9a96166))
* **scripts:** record relay latency for the [#31](https://gitlab.com/adea-ai/ade/adea/issues/31) soak and check the [#17](https://gitlab.com/adea-ai/ade/adea/issues/17) Windows CLI row ([63b48cd](https://gitlab.com/adea-ai/ade/adea/commit/63b48cd19e313e46f536aa601073498e4bb6f82b))
* **shortcuts:** pane moves by direction, session and rail chords, tooltips, Cmd+T new tab ([725759a](https://gitlab.com/adea-ai/ade/adea/commit/725759ab14928849e601e12d3fa0b183e11bc1d2))


### Bug Fixes

* **agent-view:** open on Agents, never on a project conversation nobody opened ([12e134e](https://gitlab.com/adea-ai/ade/adea/commit/12e134ec2eb884bba26f4f8bf452ab475028c24d))
* **deps:** update @adea-ai/ui to 0.168.3 to restore the rail hover tips ([951fdb4](https://gitlab.com/adea-ai/ade/adea/commit/951fdb4894c14e9cd5d54bae10cf83e76d561684))
* **deps:** update adea-ai design system ([c19270d](https://gitlab.com/adea-ai/ade/adea/commit/c19270dd0086b2e231c672edfc523805edf83e36))
* **deps:** update dependency @adea-ai/ui to v0.168.6 ([59f0db0](https://gitlab.com/adea-ai/ade/adea/commit/59f0db01c89240298ddaf176982126b183012825))
* **desktop:** keep a desktop sign-in across relaunches ([8bbcf09](https://gitlab.com/adea-ai/ade/adea/commit/8bbcf09f388d7972f4ef5a2facff57912b7b2b0b))
* **desktop:** preserve local work during saved sign-in restore ([bfc2c6d](https://gitlab.com/adea-ai/ade/adea/commit/bfc2c6dd59e15ebf96805a7814e72a8464f00d6d))
* **desktop:** retry the saved sign-in's cloud open and log why it failed ([417b03c](https://gitlab.com/adea-ai/ade/adea/commit/417b03ce2a84cdee7b9bde81ca7000321c2cc957))
* **desktop:** show offline as a toast and keep the window from scrolling ([1129f1c](https://gitlab.com/adea-ai/ade/adea/commit/1129f1cfa55ebb3ee5164d45921053afebf24836))
* **dev-runtime:** keep the command input after the host restarts ([703a297](https://gitlab.com/adea-ai/ade/adea/commit/703a29713a556714cdc6ce415d72fa7475e085d3))
* **dev-view:** keep a turn's work lines when its oldest line is evicted ([1b11ffe](https://gitlab.com/adea-ai/ade/adea/commit/1b11ffeda0015bd704c5dd7d5961649cbffdca7f))
* **dev-view:** keep chat usable after the session's harness ends ([75fc086](https://gitlab.com/adea-ai/ade/adea/commit/75fc08696b89c06f7f47d07f46a471fde6b6407e))
* **dev-view:** keep the grid unfocused when the output is clicked at the prompt ([50eadd9](https://gitlab.com/adea-ai/ade/adea/commit/50eadd960d16474bb50eddfe7a58bca922eb89d2))
* **dev-view:** label the files sidebar's Source control switch "Git" ([b157ab9](https://gitlab.com/adea-ai/ade/adea/commit/b157ab9f6cab1f39eaae6656e5d220b0ff263794))
* **dev-view:** no error for non-GitHub remotes in the Source control pane ([e6b5fe4](https://gitlab.com/adea-ai/ade/adea/commit/e6b5fe44940f2392f1b3261157e2e106bb252ab8))
* **dev-view:** replace a pane's terminal when the host no longer lists it ([a012750](https://gitlab.com/adea-ai/ade/adea/commit/a012750024682a3fc4ca434d7a9adcb748d4a042))
* **dev-view:** show a failed command's output and thin the terminal scrollbar ([d22e36b](https://gitlab.com/adea-ai/ade/adea/commit/d22e36b2f2d1ab1dd8fc975b51ce6f6b4cff8466))
* **dev-view:** show the first harness's own reasoning default in Auto ([35e440d](https://gitlab.com/adea-ai/ade/adea/commit/35e440d717259571ab16a7ec906540f7b7ba4578))
* **dev-view:** show the harness icon and name for agent sessions ([ad3c1c3](https://gitlab.com/adea-ai/ade/adea/commit/ad3c1c3accabb07e98257bba694c3ba32061e984))
* **privacy:** turn vendor telemetry off for programs Adea starts on its own ([e2aa1d1](https://gitlab.com/adea-ai/ade/adea/commit/e2aa1d11f7c5e104dffe11809130167984914398))
* **relay:** read the stored keyring once on the keyring read ([41c7184](https://gitlab.com/adea-ai/ade/adea/commit/41c718404e342ee63305520493edc286992b88e1))
* **ui:** pad pane status lines everywhere and hold stylesheets to spacing tokens ([59472de](https://gitlab.com/adea-ai/ade/adea/commit/59472de16852b94388ad12e32b4652f9a418351e))
* **unit:** hermetic harness-in-shell test, safe terminal pane teardown, roomier capture inspection bounds ([a3b7fc2](https://gitlab.com/adea-ai/ade/adea/commit/a3b7fc2c9d95afdb2dafd3e4080c518e0e48fe52))
* **web:** pre-bundle the terminal search and WebGL addons in dev ([75dc8f6](https://gitlab.com/adea-ai/ade/adea/commit/75dc8f6eee6eb42be3b68cc17a6b16ef17673991))
* **workspace-nav:** scale the sidebar minimum with the text zoom ([461bca4](https://gitlab.com/adea-ai/ade/adea/commit/461bca4ebad617ed5ee7dda773246605f8810da8))


### Performance

* **web:** one statement for desktop session and membership on workspace routes ([78bd3af](https://gitlab.com/adea-ai/ade/adea/commit/78bd3af846cd54c9e2aede7a45d1856163966192))


### Tests

* **db:** allow bounded restore time under runner load ([848853d](https://gitlab.com/adea-ai/ade/adea/commit/848853d7561dbe926665857f200944e76167fdc9))
* **e2e:** choose unread chord for browser platform ([d4c78cb](https://gitlab.com/adea-ai/ade/adea/commit/d4c78cbb59cba8cc2f8174fa417e232c26128103))
* **e2e:** follow the Agents-list landing and other Dec 2-4 product changes ([441e9ec](https://gitlab.com/adea-ai/ade/adea/commit/441e9ec397e97c4efb53021098c48be69931235c))
* **e2e:** give the Agent view sidecar its keyring head file ([81832a2](https://gitlab.com/adea-ai/ade/adea/commit/81832a268fb5ac5ba68b9afeca6bfcc8c0e17ae1))
* **e2e:** give the terminal pane harness a wrapped shell where a spec uses the command input ([b95de78](https://gitlab.com/adea-ai/ade/adea/commit/b95de788fcb66122ea9c7dca7309d2c777ccc031))
* **e2e:** name the Needs-you worktree row in full in the cert aria snapshot ([f6210b0](https://gitlab.com/adea-ai/ade/adea/commit/f6210b0fa92904a4120c8561e977131f8a822927))
* **e2e:** press shortcut chords for the browser's platform, not the host's ([ea80908](https://gitlab.com/adea-ai/ade/adea/commit/ea80908cbd5ddf365bfb18a941d25eb7bdaf2890))
* **e2e:** re-cut stale Linux baselines and follow the current Agent view flows ([f70f1f5](https://gitlab.com/adea-ai/ade/adea/commit/f70f1f5732e751bc346d28f1b1af671c0388aa65))
* **e2e:** re-cut the attention light mobile chat-view baseline ([286b354](https://gitlab.com/adea-ai/ade/adea/commit/286b3543ed6681cc2b4fd1e5b2ac68ce76daea8a))
* **e2e:** reopen the Product conversation after the drafts reload ([f22ca2f](https://gitlab.com/adea-ai/ade/adea/commit/f22ca2f44343cad85134132eb8f87bbb7bc04562))
* **e2e:** stabilize chat fixture and conversation expectations ([457ccb5](https://gitlab.com/adea-ai/ade/adea/commit/457ccb556418c3383461599741a7d6130b18844b))
* **e2e:** workspace switch drops the draft under either Agent view landing ([916abd8](https://gitlab.com/adea-ai/ade/adea/commit/916abd85ef4e9b2627104cb5efa44d8141f18686))
* **e2e:** worktree row names carry the Needs-you explanation ([ed784de](https://gitlab.com/adea-ai/ade/adea/commit/ed784de422b6206fdebd4d69b2fc28e038dbb51d))
* **scripts:** cover the spacing token command so test:coverage holds its 80% bar ([51aa381](https://gitlab.com/adea-ai/ade/adea/commit/51aa381738ab8abd40828751a67d548e5afbef7c))

## [0.147.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.146.0...v0.147.0) (2026-12-04)


### Features

* **appearance:** follow the system theme by default ([3811dff](https://gitlab.com/adea-ai/ade/adea/commit/3811dff47b74e61e33b789b206bb62c87612ca15))
* **appearance:** follow the system theme without a toggle ([397409c](https://gitlab.com/adea-ai/ade/adea/commit/397409cb4b289ced816d5200c6d9b93655c7bbd1))
* **design:** add the Design view to the App Library ([9d214d7](https://gitlab.com/adea-ai/ade/adea/commit/9d214d7f8046354892e88bc40aba8f4c5737c228))
* **dev-view:** pane icon tiles, hover pane list and working dots on session tabs ([236ed26](https://gitlab.com/adea-ai/ade/adea/commit/236ed2684001dc1f21f70e2d066dcae06717dc74))
* **machines:** Dev work on account machines, remove a folder, pick where New session starts ([3d7be3e](https://gitlab.com/adea-ai/ade/adea/commit/3d7be3e019a10b5e0493b82b3d22cb5a6d512a1d))


### Bug Fixes

* **agent:** run Octy on a ready model and make provider setup clear ([3e37e03](https://gitlab.com/adea-ai/ade/adea/commit/3e37e0364012ff11bd2df420878bff0ce931fc92))
* **appearance:** respect explicit system theme choices ([32be5af](https://gitlab.com/adea-ai/ade/adea/commit/32be5af159836d1f9b7618ca39a4ed24157e3822))
* **ci:** pin resilient release evidence helper ([4bfbbfc](https://gitlab.com/adea-ai/ade/adea/commit/4bfbbfcc0eab38a1abeef76c84f309b18e03225e))
* **cli:** run whoami and icacls from System32 so adea serve works under Git Bash ([09d2e2b](https://gitlab.com/adea-ai/ade/adea/commit/09d2e2b2175e9e45e75a36c9fd7bd753bdcfd296))
* **deps:** update adea-ai design system ([24b907c](https://gitlab.com/adea-ai/ade/adea/commit/24b907c938749b74cd2322cc110b571b2862d2d5))
* **deps:** update external non-major dependencies ([6f08fd7](https://gitlab.com/adea-ai/ade/adea/commit/6f08fd74e5945200a6d39cdca4fe40c20dcef107))
* **desktop:** give the Linux Setup installer an app icon ([3ce2fd1](https://gitlab.com/adea-ai/ade/adea/commit/3ce2fd10a727f19323ae51c699d606e3c0716f5f))
* **desktop:** give the Windows app the Adea icon instead of Bun's ([89993c5](https://gitlab.com/adea-ai/ade/adea/commit/89993c5a124828da6381f39410efd521e9a4af60))
* **desktop:** make sign-in work on Linux and Windows ([87e268d](https://gitlab.com/adea-ai/ade/adea/commit/87e268d3e7523863d88f4ccec19053738077943f))
* **desktop:** read app archives without the zstd program so release:inspect runs on Windows ([ac164bd](https://gitlab.com/adea-ai/ade/adea/commit/ac164bda8ab26fd1ca5c0cdb39e6d60884a75af4))
* **desktop:** start the Pi host in installed Windows and Linux apps ([3d2471c](https://gitlab.com/adea-ai/ade/adea/commit/3d2471cdc0d287650d30ee204a8615be84030eda))
* **desktop:** turn Goose telemetry off when Adea starts it ([6c516fd](https://gitlab.com/adea-ai/ade/adea/commit/6c516fd93e207d903888baf4820db9517d5beea1))
* **dev-runtime:** end an archived session’s terminals ([b6701d9](https://gitlab.com/adea-ai/ade/adea/commit/b6701d9ba37458febf748239632457d955403ef3))
* **dev-view:** hover focus reaches a file just opened in the editor ([312eeb8](https://gitlab.com/adea-ai/ade/adea/commit/312eeb8dbfcc1cdd2d707ca9e3448fcf6e41b907))
* **dev-view:** keep the keys on the grid when a terminal runs a program ([6678f52](https://gitlab.com/adea-ai/ade/adea/commit/6678f528d97c659bea5ca742e0032cfda590ffde))
* **install:** close the Windows installer window on its own ([7565dda](https://gitlab.com/adea-ai/ade/adea/commit/7565dda13a6923745c172e22008d97e7cd320989))
* keep harness update diagnostics safe to display ([7d14102](https://gitlab.com/adea-ai/ade/adea/commit/7d14102be5d6032306e1ec272573c35066dfbf9a))
* **providers:** finish model setup when only the lead pick was left ([45a6e12](https://gitlab.com/adea-ai/ade/adea/commit/45a6e1236143bebb2eea6744a5c2516ea0fbdd2c))
* **relay:** collect a queued turn's answer live when its machine comes back ([9256d74](https://gitlab.com/adea-ai/ade/adea/commit/9256d741815a015297d718efadbe5c3faa2b77d8))
* **release:** pin qualified history helper ([69d6f27](https://gitlab.com/adea-ai/ade/adea/commit/69d6f27f2ad647ce6a2ac73b43954792120e4c38))
* tonight's nightly failures in provider setup, settings and e2e harnesses ([4c9e1e4](https://gitlab.com/adea-ai/ade/adea/commit/4c9e1e418552fba53944ee89a4e6fc783c6e15e6))
* **top-bar:** keep the corner counts in the bell and threads toggle names ([ffb2df1](https://gitlab.com/adea-ai/ade/adea/commit/ffb2df1cd03dc0faefd77f5f8254dbdd98d597a6))
* **top-bar:** one corner badge for the sidebar toggle and the bell ([6bfb22d](https://gitlab.com/adea-ai/ade/adea/commit/6bfb22d867159207c775c53b1713b532cad02335))
* **workspace-nav:** keep sidebar rows mounted through live session updates ([0069aa2](https://gitlab.com/adea-ai/ade/adea/commit/0069aa2922cd86bc320a4af221ac75b918188174))
* **workspace-nav:** retain sidebar change ancestry ([61f3b51](https://gitlab.com/adea-ai/ade/adea/commit/61f3b51d9cebef27f1140b6ed44f3034d042576f))


### Performance

* reconcile memory improvements with current main ([b985035](https://gitlab.com/adea-ai/ade/adea/commit/b9850358174d37ba021a8668df6313a59be86c53))


### Documentation

* **ci:** correct release merge guidance ([b7079f7](https://gitlab.com/adea-ai/ade/adea/commit/b7079f734e97d48ff317b74a7983fda78f81f7d5))
* **ci:** update merge workflow guidance ([8288265](https://gitlab.com/adea-ai/ade/adea/commit/828826584d9e44ae1199cb125473b8d0c9aa9ac0))
* **desktop:** clarify durable keyring writes ([4c7a9ea](https://gitlab.com/adea-ai/ade/adea/commit/4c7a9eab41a240afb62005936742d2875a3a3cda))
* **evidence:** record Linux reinstall recovery and the shared chat component map ([d164572](https://gitlab.com/adea-ai/ade/adea/commit/d1645729e639824ae9821808f38c634e2891a551))
* update free-plan merge guidance ([391bf71](https://gitlab.com/adea-ai/ade/adea/commit/391bf7191a3380352a1cd5d716e7fec6d58dcf0a))


### Tests

* **desktop:** sync keyring durability regression coverage ([7a809c9](https://gitlab.com/adea-ai/ade/adea/commit/7a809c9a2d35ecea29282d749aa6bc54d687eb6d))
* **pi-host:** record bounded readiness exit results ([b1f0593](https://gitlab.com/adea-ai/ade/adea/commit/b1f05933128ffd199d7fe0f76ad69dbf73876ed1))
* report safe Pi host readiness diagnostics ([5303233](https://gitlab.com/adea-ai/ade/adea/commit/5303233195f5bd7e14245e169d0cb37548105221))


### CI

* **release:** pin the fixed release helper for the nightly ([361a299](https://gitlab.com/adea-ai/ade/adea/commit/361a299ede6330ec0ff6f2dc119861ad371f184d))
* **release:** pin the release helper that waits out evidence throttling ([82a7253](https://gitlab.com/adea-ai/ade/adea/commit/82a725385a8d5e71815d1d24c9d26d63f14936ac))


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.3.12 ([28e8751](https://gitlab.com/adea-ai/ade/adea/commit/28e87516dcfea94d6acf93eab46c37cbe2672e32))
* **deps:** update dependency adea-ai/ade/control-plane to v10.3.9 ([321ed80](https://gitlab.com/adea-ai/ade/adea/commit/321ed8004a2a9c02e17b0c8df85d8717bc7c9080))
* drop the dead @ui-sdk/core beta.13 patch ([4ff60c4](https://gitlab.com/adea-ai/ade/adea/commit/4ff60c4d5107aaf5179740d03c530f5782c05339))

## [0.146.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.145.1...v0.146.0) (2026-12-03)


### Features

* approve or deny harness permission requests inline ([494206b](https://gitlab.com/adea-ai/ade/adea/commit/494206b972f32a74472fecece870332db78af605))
* **cli:** adea model, and set up a key's models when it is saved ([6050d78](https://gitlab.com/adea-ai/ade/adea/commit/6050d78b15780cb7959d3e85ca6c0a53887ef019))
* **conversation:** one transcript for the Agent view and Dev chat at an output detail ([0f46e9c](https://gitlab.com/adea-ai/ade/adea/commit/0f46e9c87074893662f382d8f9f5393cfdeac323))
* **conversation:** shared fold and summary composites in dev chat, markdown agent messages ([eddd68d](https://gitlab.com/adea-ai/ade/adea/commit/eddd68d476c8bfda50b8e3bf94dd867b6292604b))
* **desktop:** qualify the published .deb and AppImage before the Daily advances ([ec42357](https://gitlab.com/adea-ai/ade/adea/commit/ec423574b5ba1bcf317fc52bd2dbf9927a3ee7e1))
* **desktop:** qualify the published Linux CLI through install.sh before the Daily advances ([e8f5821](https://gitlab.com/adea-ai/ade/adea/commit/e8f582158acabbce2eb307efc3a56bd9bd309146))
* **octy:** pin the Octy lead profile v3 on pi-host workspace-v10.3.0 ([b20afb5](https://gitlab.com/adea-ai/ade/adea/commit/b20afb56fd182e3d060af9294d0646bd28488fa9))
* peer machine control, add machine sheet, multi-host project folders, peer sessions ([da6fd33](https://gitlab.com/adea-ai/ade/adea/commit/da6fd336d13fa202038dc454e6d921afc0b13aae))
* **shortcuts:** per-OS defaults, every shortcut editable or off, kept per device ([438f333](https://gitlab.com/adea-ai/ade/adea/commit/438f33347519dde5950237122d646455620b5b0f))
* **web:** rename and revoke machines from Octy's Machines page ([4ab95dd](https://gitlab.com/adea-ai/ade/adea/commit/4ab95dd176ae4e82e81ec7cf79c3fcefefeab413))


### Bug Fixes

* **api-client:** read a prepared lead turn on its machine so Start enables ([e8695f2](https://gitlab.com/adea-ai/ade/adea/commit/e8695f2d5d67b858f62910701be5bbfc92c664d3))
* **build:** keep Windows absolute paths bundled in library builds ([ea44932](https://gitlab.com/adea-ai/ade/adea/commit/ea44932a162a8f7a360915fccdddc5c234a7571f))
* **cli:** keep the machine's name when adding a provider key ([ea81755](https://gitlab.com/adea-ai/ade/adea/commit/ea81755c8746c03d9c4879385e6565244195f6b2))
* **cli:** name a taken Pi host port instead of a damaged store ([c4beb17](https://gitlab.com/adea-ai/ade/adea/commit/c4beb17deede50903aab4b8d7e3dd706f9f79355))
* **cli:** notice a revoke at once and say so; reconnect once the host is ready ([b32344d](https://gitlab.com/adea-ai/ade/adea/commit/b32344dd78b5b9ec2bb604bc768710be639fc6a5))
* **cli:** say a revoked machine's Pi agent is restarting, not that its store may be damaged ([2bc1999](https://gitlab.com/adea-ai/ade/adea/commit/2bc19992819da360ed05dfb18537a9ff633ebaa8))
* Dec 2 app feedback round (Agent view, Dev terminal, settings, search, notifications) ([2188611](https://gitlab.com/adea-ai/ade/adea/commit/218861172dbbb16deda1f77481e744040eea17a5))
* **deps:** update adea-ai design system ([097076b](https://gitlab.com/adea-ai/ade/adea/commit/097076b8e9066b7bde1b392dc3960d02c1772fdc))
* **desktop:** say why a harness update failed instead of blaming the runtime ([dae1376](https://gitlab.com/adea-ai/ade/adea/commit/dae1376b3863a632c03ae1cc9cd1978f0631fd77))
* **device-sync:** bound a former keyring manager's sync acts to its terms ([0b2641f](https://gitlab.com/adea-ai/ade/adea/commit/0b2641f169a55e900e3a3b76a5d4f4bab04b207a))
* **skills:** offer Try again after a 429 cooldown and resend the same query ([18d40ff](https://gitlab.com/adea-ai/ade/adea/commit/18d40ff842940ffb2721022d7fc5e414697c0bd1)), refs [#318](https://gitlab.com/adea-ai/ade/adea/issues/318)
* **web:** give the notifications badge the accent fill ([2b5c222](https://gitlab.com/adea-ai/ade/adea/commit/2b5c2224a491110c872e9815e6c0257859852387)), refs [#123](https://gitlab.com/adea-ai/ade/adea/issues/123)
* **web:** hash passwords in a Durable Object so sign-in fits Workers Free ([7798fc8](https://gitlab.com/adea-ai/ade/adea/commit/7798fc8008ac110904792c59953056b768c6b213))
* **web:** run octy-web next to the production database ([d687b44](https://gitlab.com/adea-ai/ade/adea/commit/d687b442e9b73ba4a2c303c2a36eb6b7f41274a2))


### Performance

* **web:** cut per-request auth and query round trips ([c1e3e4b](https://gitlab.com/adea-ai/ade/adea/commit/c1e3e4b59e1ba62c03a312dd61cf546bab1fbf9b))
* **web:** provide request services without building layers ([475da73](https://gitlab.com/adea-ai/ade/adea/commit/475da73aa3548a0bbaa71cda6f52205eef212840))


### Tests

* **desktop:** align the live Pi host fixture with the product pin ([a3f5b04](https://gitlab.com/adea-ai/ade/adea/commit/a3f5b04c55ec4f325e244e7d21b104770ed1351f))
* **dev:** isolate Dev View test files ([38a79c6](https://gitlab.com/adea-ai/ade/adea/commit/38a79c6d22d668f93c2a8428e0e6ff6725520d0c))
* **web:** select the exact generic new conversation action ([9757c70](https://gitlab.com/adea-ai/ade/adea/commit/9757c70d1babd463d2fd92721e50a6fa60705742))


### CI

* give the security scans the one-CPU lane ([38cf695](https://gitlab.com/adea-ai/ade/adea/commit/38cf6958c9f5222f8f9446dcc5473169555e8c5f))
* **release:** run the throttled-retry release helper ([ce52a3d](https://gitlab.com/adea-ai/ade/adea/commit/ce52a3d3fda3bc59375c6fa9e384d50c376da5fd))


### Maintenance

* **desktop:** pin pi-host workspace-v10.3.8 ([76a9486](https://gitlab.com/adea-ai/ade/adea/commit/76a948648063bc49d643a45f942c056116661e32))

## [0.145.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.145.0...v0.145.1) (2026-12-02)


### Maintenance

* **deps:** update dependency adea-ai/ade/control-plane to v10.1.38 ([3025a38](https://gitlab.com/adea-ai/ade/adea/commit/3025a38329acfa353259593491b01dd466def9fa))

## [0.145.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.144.1...v0.145.0) (2026-12-02)


### Features

* **desktop:** export and restore device-local Home ([aabf5ff](https://gitlab.com/adea-ai/ade/adea/commit/aabf5ffd76806adca360ed3f7e9c67d86c8742e1))
* **packaging:** stage verified Linux package-manager inputs ([bf770a4](https://gitlab.com/adea-ai/ade/adea/commit/bf770a49e6ca97c6ec53536fd2715f4aa6ae4917))


### Bug Fixes

* **agent:** drop the duplicate machine picker from Threads ([471b60e](https://gitlab.com/adea-ai/ade/adea/commit/471b60ee0f45e6effa42e56f6f966a1c7bb3dc88)), refs [#307](https://gitlab.com/adea-ai/ade/adea/issues/307)
* **agent:** surface workspace machine selection ([894a5aa](https://gitlab.com/adea-ai/ade/adea/commit/894a5aa1abcd486d3eafa9cabaeb593d4f01ac40))
* **ci:** format suite boundary check ([73bc1ae](https://gitlab.com/adea-ai/ade/adea/commit/73bc1aed8468b0e8bc8a4fa67705d4005dccf6fd))
* **ci:** install the Linux desktop qualifier runtime libraries ([b260ffb](https://gitlab.com/adea-ai/ade/adea/commit/b260ffbf5510edf0b00fa07e4abecf83085ae7ff))
* **ci:** isolate desktop release jobs from fleet tests ([c3b3723](https://gitlab.com/adea-ai/ade/adea/commit/c3b3723ce93ce43e17fbe6a3872ae5728d84e3fa))
* **ci:** retain screenshot evidence from failing browser tests ([a61fb78](https://gitlab.com/adea-ai/ade/adea/commit/a61fb7844fb2591c1fac7b37b2ac08d0242e6854))
* **ci:** reuse native Bun for the Windows release extractor ([70b9bee](https://gitlab.com/adea-ai/ade/adea/commit/70b9beea915c2619a0353e4b1bbc95dbf0b0cbb2))
* **ci:** route release metadata to the self-hosted Linux runner ([66cd482](https://gitlab.com/adea-ai/ade/adea/commit/66cd4824dec3f461cee5972d3cd941e5c363ffc8))
* **ci:** run Adea Linux x64 desktop builds on our runner ([a6ad5ce](https://gitlab.com/adea-ai/ade/adea/commit/a6ad5ce3c1c5eeaac85c7bc0b4b26a506f8543e5))
* **ci:** run real checks on ordinary Adea MRs ([c1c8c79](https://gitlab.com/adea-ai/ade/adea/commit/c1c8c79f9ce13669d1f3cab5c4b04745db04d54f))
* **cli:** provider keys on a direct-only host, and a Windows service a standard user can install ([3061463](https://gitlab.com/adea-ai/ade/adea/commit/3061463071ed2223138d619d838debc7930f35fe))
* **cli:** report hosted relay admission separately ([2dd7ded](https://gitlab.com/adea-ai/ade/adea/commit/2dd7dede6c8dc8bb7ee1277574a6f9f179c1cf9e))
* **cli:** verify persisted relay primary pins ([661a2b4](https://gitlab.com/adea-ai/ade/adea/commit/661a2b499e0baf611023df6e12824caf0ff1f805))
* **data:** stop reading an archived workspace while the shell moves off it ([c743b96](https://gitlab.com/adea-ai/ade/adea/commit/c743b961063a0c21951c420c3d36e44dd1ffa2bd))
* **deps:** pin patched ws across workspaces ([ad5ce9e](https://gitlab.com/adea-ai/ade/adea/commit/ad5ce9e9250b8712a256e86d68e7a0e9dfac61ae))
* **deps:** refresh verified release package pins ([107063c](https://gitlab.com/adea-ai/ade/adea/commit/107063c0f228079e3f6d0b46f74ddc61b33ab3a6))
* **deps:** update dependency @adea-ai/ui to v0.162.23 ([f9ed16e](https://gitlab.com/adea-ai/ade/adea/commit/f9ed16eeb9ea0323a722184ed9f91e154b8065de))
* **deps:** update dependency @adea-ai/ui to v0.162.25 ([42f7ed6](https://gitlab.com/adea-ai/ade/adea/commit/42f7ed6a367dc49d1c3a4de35950a610cefb68a6))
* **deps:** update dependency ccusage to v20.1.2 ([4493bc3](https://gitlab.com/adea-ai/ade/adea/commit/4493bc361fd87efbfb11e675463e325270c55b1d))
* **deps:** update external dependencies and verify cf deploy guards ([c1d66d6](https://gitlab.com/adea-ai/ade/adea/commit/c1d66d602a8e48b605f5a770d097421e2562dd47))
* **deps:** update external non-major dependencies ([bfbd311](https://gitlab.com/adea-ai/ade/adea/commit/bfbd311ffe28e01f16134c9aab96250f4773b0c6))
* **deps:** update tar and its Framework consumer ([b62713d](https://gitlab.com/adea-ai/ade/adea/commit/b62713d45cfd1ea368fbdb100847995fd3081d94))
* **deps:** update vite-plus to 1.8.0 ([7a34ec0](https://gitlab.com/adea-ai/ade/adea/commit/7a34ec04d193a87ec0dabe027778f5b1f5b28f11))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([a6932be](https://gitlab.com/adea-ai/ade/adea/commit/a6932be0a6b8a09f5b780b3a52b564edd91c2b2f))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([29432a5](https://gitlab.com/adea-ai/ade/adea/commit/29432a5105d9aacc5cb3a439a4affbd062e45f7b))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([d64ecd5](https://gitlab.com/adea-ai/ade/adea/commit/d64ecd56cf74f0ec870f7780b125ef928d375ed1))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([6d7a130](https://gitlab.com/adea-ai/ade/adea/commit/6d7a13014c4bc665ac34fac65c8a016f78d07102))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([7f1f17e](https://gitlab.com/adea-ai/ade/adea/commit/7f1f17ea4049b85af8cca175584dc82ebede162e))
* **desktop:** package Linux AppImage instance activation ([a408b98](https://gitlab.com/adea-ai/ade/adea/commit/a408b989d00c7c501ebd9acad9ebf64f3e46aff7))
* **desktop:** prepare the pinned CEF helper before Windows packaging ([9e7e29f](https://gitlab.com/adea-ai/ade/adea/commit/9e7e29f0269022e6ed43b6ec8da6f0b0da4c6114))
* **desktop:** require full Home backup GCM tags ([6a077f2](https://gitlab.com/adea-ai/ade/adea/commit/6a077f23fe1d982001807404ec8c61e54bac30d9))
* **desktop:** update each harness through the manager that installed it ([892e272](https://gitlab.com/adea-ai/ade/adea/commit/892e27242576de4d10e5d7bedab727fc3e1afae0))
* **desktop:** use the verified Windows CEF codec fallback ([86e54da](https://gitlab.com/adea-ai/ade/adea/commit/86e54dafe36184527fb8aeb525c6c8305d33be31))
* **evidence:** refresh native lease directory scans ([48abdab](https://gitlab.com/adea-ai/ade/adea/commit/48abdabf9bb3a3f64e06afbf1f43055ded5c464b))
* **gitbutler:** allow scoped temporary repositories ([0d26b53](https://gitlab.com/adea-ai/ade/adea/commit/0d26b5314eebdddc4eb96e9db73b9371c8c12268)), refs [#306](https://gitlab.com/adea-ai/ade/adea/issues/306)
* **harness:** explain when OpenCode 2 cannot isolate native config ([c7b9c06](https://gitlab.com/adea-ai/ade/adea/commit/c7b9c069fce901f86a75f474e5ff39161ce627cd))
* **harness:** reap ACP processes after failed starts ([6677cf9](https://gitlab.com/adea-ai/ade/adea/commit/6677cf9d4de38340ca7b677c424949af82e063e0))
* **machines:** show approval, denial, and renewal feedback ([58245f7](https://gitlab.com/adea-ai/ade/adea/commit/58245f71a105e44236403dae567df87794618112)), refs [#309](https://gitlab.com/adea-ai/ade/adea/issues/309)
* **machines:** surface enrollment requests in settings ([73ecce3](https://gitlab.com/adea-ai/ade/adea/commit/73ecce3e26466ff7044f422272fd81a5656839a1))
* **relay:** respect the machine chosen in hosted Chat ([1deb3da](https://gitlab.com/adea-ai/ade/adea/commit/1deb3da5087c696627cc771cc9544d852b25337c))
* **release:** keep Linux x64 build receipts as JSON ([2eeb458](https://gitlab.com/adea-ai/ade/adea/commit/2eeb458475e00b6de84fdc4e2f6bcd26998d612e))
* **release:** verify Adea Linux ARM64 package payloads ([5b278df](https://gitlab.com/adea-ai/ade/adea/commit/5b278df6960e60d236586086ab1c9104f49c903b))
* run the pinned Hutch preflight natively on ARM64 ([556794b](https://gitlab.com/adea-ai/ade/adea/commit/556794bba1038c492c46d80ac0264530c1b24d4d))
* **runtime:** wait for scope handoff before reading resources ([0812c85](https://gitlab.com/adea-ai/ade/adea/commit/0812c851abeccc2388ed53f6119e24ebe10b6c1b))
* **settings:** wrap runtime inventory machine controls ([b440882](https://gitlab.com/adea-ai/ade/adea/commit/b440882861fd5941a86c83871ec7401aaa0af5f7)), refs [#310](https://gitlab.com/adea-ai/ade/adea/issues/310)
* **sim:** restore HQ on designer return and prevent duplicate launches ([24f9293](https://gitlab.com/adea-ai/ade/adea/commit/24f92932c11fd6d720e6380c0c3e129bfac00ae2))
* **sim:** use CSP-compatible styles in the hosted frame ([bdf377e](https://gitlab.com/adea-ai/ade/adea/commit/bdf377ecb593077d215a703252b26bc4622abf10))
* **test:** bind the Adea acceptance harness to the traced worker ([4fab2f4](https://gitlab.com/adea-ai/ade/adea/commit/4fab2f4e6b7d7a8e163a942be78652bf07381320))
* **test:** clean up pools after a failed restore proof ([cf1bbc4](https://gitlab.com/adea-ai/ade/adea/commit/cf1bbc4a28ba74e83f9987c24289aa94d0786fbf))
* **web:** pin wrangler 4.164.0 so octy-web deploys with cf rc.2 ([42082c1](https://gitlab.com/adea-ai/ade/adea/commit/42082c164554d5aa0634007588ffc9fc06bfe571))
* **windows:** verify the Adea standalone EXE on hosted CI ([1866f04](https://gitlab.com/adea-ai/ade/adea/commit/1866f04c104c9cecd528f4fd4e4207658aa08aa1))
* **workspace-ui:** keep hidden file pickers from overflowing their dialog ([bdd9a34](https://gitlab.com/adea-ai/ade/adea/commit/bdd9a346ddac882c73e0791974f07193fc0f214f))
* **workspace:** sync machine selection entry-point map ([87c6e40](https://gitlab.com/adea-ai/ade/adea/commit/87c6e4018ecdcbd543b40bf499af62ddbd9d9127))


### Performance

* **octy:** load the narrow service credential schema ([ba90de9](https://gitlab.com/adea-ai/ade/adea/commit/ba90de95274a4cb150a4bd4a312f280065692650))


### Tests

* align suite boundary with ordinary MR rules ([40e2383](https://gitlab.com/adea-ai/ade/adea/commit/40e2383deaa626bb799c753814ca1636bbdace2b))
* cover ordinary MR qualification rules ([4c76888](https://gitlab.com/adea-ai/ade/adea/commit/4c76888da35083425f6c791dab477105c132e907))
* **db:** port the test-suite overlay's database test fixes ([4a6bfd0](https://gitlab.com/adea-ai/ade/adea/commit/4a6bfd0e3ba3d260c33a1c9c03d76d1e30c2ae96))
* **desktop:** make the process sampler's event-loop test deterministic ([56bf238](https://gitlab.com/adea-ai/ade/adea/commit/56bf23893edd28a9e1f3a692b06b5b87daaea87f))
* **desktop:** port the test-suite overlay's desktop test fixes ([9011678](https://gitlab.com/adea-ai/ade/adea/commit/90116782d1de34eaf5193a215a588924b65c04f5))
* **desktop:** wait for prepared worktree retirement ([cb40ad3](https://gitlab.com/adea-ai/ade/adea/commit/cb40ad3b93e043a0a087e31da3e8ab3de292f49d))
* **dev-view:** port the test-suite overlay's dev-view test fixes ([9607125](https://gitlab.com/adea-ai/ade/adea/commit/9607125cd9d34810ed09cdd88bb509c92df4f647))
* **e2e:** declare the relay keyring 401 the revoked session causes ([e90cfc8](https://gitlab.com/adea-ai/ade/adea/commit/e90cfc8d3de175f91d7bbac7f58c0e6b57919be8))
* **e2e:** guard the workspace archive lifecycle against unexpected page problems ([a6ac50e](https://gitlab.com/adea-ai/ade/adea/commit/a6ac50e55998bcd40c8356641f79c81a40764bb3))
* **e2e:** judge the streaming delta against this machine's frame floor ([216d2a6](https://gitlab.com/adea-ai/ade/adea/commit/216d2a6eefb08d5a2d058880557ddc2f65c8cf45))
* **e2e:** port the test-suite overlay's e2e fixes ([0b2cb3f](https://gitlab.com/adea-ai/ade/adea/commit/0b2cb3f6a8f47e91b0ca631147bbe20b9656a8ad))
* **e2e:** stop matching the ui-sdk announcer as the app's alert ([1725676](https://gitlab.com/adea-ai/ade/adea/commit/17256768cec47d91ecd37587c9c4a62b2c686bbb))
* expect the GitLab Linux desktop release job ([2941daa](https://gitlab.com/adea-ai/ade/adea/commit/2941daacf6699ce3aa1108abdb16d32b4420d0e7))
* **harness:** seed offline OpenCode plugin dependencies ([cb09179](https://gitlab.com/adea-ai/ade/adea/commit/cb091794f2cca6ea1b3957d8ba6b5878a837c206))
* **release:** cover Flatpak manifest staging directly ([725dcb4](https://gitlab.com/adea-ai/ade/adea/commit/725dcb45247c5533e98f4dec05c6f77fca2a93af))
* **scripts:** port the test-suite overlay's script test fixes ([d4a0034](https://gitlab.com/adea-ai/ade/adea/commit/d4a00349fc6ec0457d15c73813f1e3bbd5684d1f))
* **state:** wait for observed ticks after failures ([82e279b](https://gitlab.com/adea-ai/ade/adea/commit/82e279b44bb06390b5c7e97e627a587bc17a232f))
* verify native ARM64 Debian and AppImage launches ([3950c68](https://gitlab.com/adea-ai/ade/adea/commit/3950c688eab2b2cd5504033c1f4fb921bd5bc573))
* **web:** port the test-suite overlay's web unit and integration test fixes ([3452562](https://gitlab.com/adea-ai/ade/adea/commit/3452562660c6798ac022b614f6f1959ae979d9c8))
* **web:** refresh Linux Threads snapshots ([3e84e5c](https://gitlab.com/adea-ai/ade/adea/commit/3e84e5c71ea8bfdf9bcec38341c43a5f4dc993d9))
* **web:** wait for the Dev sidebar presentation to mount ([42b0386](https://gitlab.com/adea-ai/ade/adea/commit/42b0386087e38cb97ca1df8cef54cc42971d60e8))
* **workspace-ui:** port the test-suite overlay's workspace-ui and ui test fixes ([53a5a6e](https://gitlab.com/adea-ai/ade/adea/commit/53a5a6ea87336011ff332ab3ba3359939416658c))


### CI

* allow Linux desktop dry-run on main ([53d77c3](https://gitlab.com/adea-ai/ade/adea/commit/53d77c3a4e197abb1f37c22d71959881a6b19c5d))
* clean the checkout before the Linux desktop release ([711fc0c](https://gitlab.com/adea-ai/ade/adea/commit/711fc0ca6313a5940c1b84b76033d46dd8d77d27))
* clear e2e receipt dirs before the Linux desktop release ([1da9c9c](https://gitlab.com/adea-ai/ade/adea/commit/1da9c9cdf001ede801c7f6ccc04314703aba55ed))
* export the release tag for the Linux desktop script ([f02c551](https://gitlab.com/adea-ai/ade/adea/commit/f02c55116409a4e67948083cf0f0c0bcb7b55858))
* **merge:** keep required checks on ordinary merge requests ([34eb526](https://gitlab.com/adea-ai/ade/adea/commit/34eb5268d68c28ad5a24a58e6c4484de6757d8da))
* retire CircleCI; the release lane is on GitLab ([f08d3ba](https://gitlab.com/adea-ai/ade/adea/commit/f08d3ba29370eaef589d798fd46efca3cbecdab2))
* run Adea Daily and Stable coordination on owned Linux ([9515078](https://gitlab.com/adea-ai/ade/adea/commit/9515078fad3c987f0e85b725fcffcea5622f36d4))
* run Adea Linux desktop releases on hosted CircleCI ([310f45a](https://gitlab.com/adea-ai/ade/adea/commit/310f45a1f86b2b42b43efcceda7da82350fc6849))
* run Adea release metadata and npm on hosted CircleCI ([cb2c827](https://gitlab.com/adea-ai/ade/adea/commit/cb2c82783e2020bf8ac2d70f83069d1704ef5bb4))
* run the whole desktop release lane on GitLab ([c14eb34](https://gitlab.com/adea-ai/ade/adea/commit/c14eb34673bebb66d01cd39fd727a6b27704904c))
* run the Windows desktop daily, and pin the release tag pipeline ([3d9e54f](https://gitlab.com/adea-ai/ade/adea/commit/3d9e54fc11e3c7ff470660bcc9fdd386ad84f0ab))
* stage Adea Linux ARM64 packages on hosted CircleCI ([c18d6f8](https://gitlab.com/adea-ai/ade/adea/commit/c18d6f8416c4eecad8e667b951f76f096fe4a4ac))
* start the Linux desktop release immediately ([9422aaa](https://gitlab.com/adea-ai/ade/adea/commit/9422aaa7d682f4dd2713a34cef929f61fe469b4c))
* use shared release template ([5a2be98](https://gitlab.com/adea-ai/ade/adea/commit/5a2be98cb1c47cfecad7dba1833777f237a59940))
* verify Adea ARM64 package artifacts on protected main ([3c99993](https://gitlab.com/adea-ai/ade/adea/commit/3c9999300f430522c83a37026aa40775423ddcc5))
* verify the acceptance worker in the existing static lane ([296604b](https://gitlab.com/adea-ai/ade/adea/commit/296604b585636a5e18f8a35a7a52b46f9a66d8b8))


### Maintenance

* **deps:** lock file maintenance ([edb0b8b](https://gitlab.com/adea-ai/ade/adea/commit/edb0b8b8139fe33c4df42e9eaf81bbde40f14f8e))
* **deps:** update dependency adea-ai/ade/control-plane to v10.1.27 ([25fdff8](https://gitlab.com/adea-ai/ade/adea/commit/25fdff827a06bb1b6cf93256dc376df9c4ad96b3))

## [0.144.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.144.0...v0.144.1) (2026-11-29)


### Bug Fixes

* **release:** pin the verified desktop release tools ([cac2c52](https://gitlab.com/adea-ai/ade/adea/commit/cac2c5278d88488be242992293574000a8ea7afd))
* **release:** use hosted macOS and public tag checkout for desktop ([253e342](https://gitlab.com/adea-ai/ade/adea/commit/253e3428df77e48d8bc2c5df4f963bfe637b06f4))
* **workspace-ui:** keep focus in the manage group dialog while a save is pending ([db1f387](https://gitlab.com/adea-ai/ade/adea/commit/db1f387133a3db1af261edd84613cc9608836aa3))


### Tests

* **auth:** give the backup-restore database drops their own bound ([9cc8280](https://gitlab.com/adea-ai/ade/adea/commit/9cc82802cce090d17d670654462217d0e974da7d))
* **desktop:** leave the live Pi host file out of the unit run ([abe7a8e](https://gitlab.com/adea-ai/ade/adea/commit/abe7a8e3826aa415d0659fcfd7f712bd0e0e73a2))
* **desktop:** wait for reconnect subscription acknowledgement ([73e223b](https://gitlab.com/adea-ai/ade/adea/commit/73e223b6d0f2c93db2f8136b13fa304edfdadbb4))

## [0.144.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.143.1...v0.144.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* **desktop:** draw the macOS window with the system webview

### Features

* **appearance:** follow the system theme on Linux (Omarchy and freedesktop) ([c8ac9b2](https://gitlab.com/adea-ai/ade/adea/commit/c8ac9b254c5719a74a8dd9028ad5bed9bd35dcaf))
* **desktop:** draw the macOS window with the system webview ([c8ecb19](https://gitlab.com/adea-ai/ade/adea/commit/c8ecb19131e9578d3201051d49a99e701d10a35c))
* **release:** regenerate the Release Tools receipt from verified registry bytes ([8b820fb](https://gitlab.com/adea-ai/ade/adea/commit/8b820fbae7c57431038ea3c760bded6ee9a7b55e))
* **release:** report raw and trusted status per platform in the Daily gate ([45eb33e](https://gitlab.com/adea-ai/ade/adea/commit/45eb33e42612ad89a0adc3cdb3907834e74bda93))
* **sim:** serve purchased models to signed-in sessions only ([29d1666](https://gitlab.com/adea-ai/ade/adea/commit/29d1666a2112a885c932dcce9bce586462a58d85))


### Bug Fixes

* Adea app feedback, Nov 28 round ([8b5175e](https://gitlab.com/adea-ai/ade/adea/commit/8b5175ef9135156c0c10cbbc41d2d3351c24da6f))
* **appearance:** resolve namespaced Omarchy catalogue themes ([03311ee](https://gitlab.com/adea-ai/ade/adea/commit/03311ee5d8be1d0be1ff31db1c7ccf5c3eca5fc6)), refs [#302](https://gitlab.com/adea-ai/ade/adea/issues/302)
* **cache:** qualify the pinned Vite+ 1.7 client ([fea6df6](https://gitlab.com/adea-ai/ade/adea/commit/fea6df660c0a5c8322b3d0dc880df06f6637ce0e))
* **ci:** qualify Adea with Playwright 1.65.1 ([3f4c4dc](https://gitlab.com/adea-ai/ade/adea/commit/3f4c4dcefa71963993eb51567e7366c1a69bc8b1))
* **ci:** synchronize verified Release Tools 0.11.1 receipt ([714cf5b](https://gitlab.com/adea-ai/ade/adea/commit/714cf5bffb863f4d189f99851c78b2d922effa99))
* **ci:** verify release package receipts before the build ([aaac460](https://gitlab.com/adea-ai/ade/adea/commit/aaac460b872fe4050adc4f7ef9f0bb250d7bd07f))
* **cli:** owner-only access lists on Windows and win32-correct CLI tests ([7d50693](https://gitlab.com/adea-ai/ade/adea/commit/7d50693a6f196819255644cab59a5c4c9a76882a))
* **deps:** update external non-major dependencies ([d92430b](https://gitlab.com/adea-ai/ade/adea/commit/d92430b28b393793f6c4a917fdd64f176c7de158))
* **deps:** use @adea-ai/app-framework 0.63.4 for one sidebar toggle during boot ([5472209](https://gitlab.com/adea-ai/ade/adea/commit/5472209982e915f137770c2abd8061cc23ca2518))
* **deps:** use @adea-ai/ui 0.162.13 for the one-scroll model picker ([436661a](https://gitlab.com/adea-ai/ade/adea/commit/436661a824d7f73a52e1f097dc05261f9b0485ad))
* **deps:** use @adea-ai/ui 0.162.15 for a visible focus ring ([ef9085d](https://gitlab.com/adea-ai/ade/adea/commit/ef9085d6be10e62a16f9364b60d7ebf0e37b4a85))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([53fe0ca](https://gitlab.com/adea-ai/ade/adea/commit/53fe0caf0602240f3f84edbabd0a8c1effaade93))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([456c20e](https://gitlab.com/adea-ai/ade/adea/commit/456c20e5cd50bdfceb5863d22d63bc8ff13af9e1))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([a71abd9](https://gitlab.com/adea-ai/ade/adea/commit/a71abd9a1b38ee7e1b0f60c5d40ac583ed2bb770))
* **desktop:** compile the Adea (Dev) launcher on macOS 27 and keep the old one on failure ([8419001](https://gitlab.com/adea-ai/ade/adea/commit/8419001254a66e99a130aed0d55e6a5ac85f16ab))
* **desktop:** count only this checkout's runner in the Adea (Dev) supervisor ([0ca237f](https://gitlab.com/adea-ai/ade/adea/commit/0ca237f03b3c7368b35175eda7711bbf8fdfba23))
* **desktop:** cut relay polling and cold-isolate Worker CPU ([#292](https://gitlab.com/adea-ai/ade/adea/issues/292), round 2) ([6306756](https://gitlab.com/adea-ai/ade/adea/commit/6306756b3997e66655b82bdd14117d3a053eaa74))
* **desktop:** end a Dev run whose ACP harness process ended ([6406076](https://gitlab.com/adea-ai/ade/adea/commit/640607673af9f7c6e0e7d5305def4875d8595df8))
* **desktop:** end a removed project's terminals ([90dbfd2](https://gitlab.com/adea-ai/ade/adea/commit/90dbfd2fc7a534da228401fefb078dd819304629))
* **desktop:** keep the person's own Codex and OpenCode hooks and MCP servers out of Adea launches ([d3cf8a5](https://gitlab.com/adea-ai/ade/adea/commit/d3cf8a546a1c5b914b0bb82086fb3d0219dc5282))
* **desktop:** launch Adea (Dev) like a normal app and keep it running ([df1d094](https://gitlab.com/adea-ai/ade/adea/commit/df1d0941d16e3858c628ed74547beb0d2e47c0be))
* **desktop:** leave a promptless ACP run awaiting input after Start again ([04b5d51](https://gitlab.com/adea-ai/ade/adea/commit/04b5d51c635499753bdf309c381a6c39531fe498))
* **desktop:** list the Pi host store's holders on Windows with the Restart Manager ([e72aea9](https://gitlab.com/adea-ai/ade/adea/commit/e72aea9e1e820750e279eca375c20e5ac50bfed3))
* **desktop:** pass the provider cause to the lead turn and keep following it ([80182f0](https://gitlab.com/adea-ai/ade/adea/commit/80182f071c7233be7a8034cd355f5f07a82f1cd4))
* **desktop:** pin Control Plane Pi host workspace 10.1.15 ([efec745](https://gitlab.com/adea-ai/ade/adea/commit/efec7459400d5f7eeff91a7513506a081a9b613f))
* **desktop:** pin Electrobun to the framework-pinned 2.0.5 so release builds pass the native digest check ([217568a](https://gitlab.com/adea-ai/ade/adea/commit/217568ab18e7833e321a75c3c13c8427a6f6408a))
* **desktop:** pin the Pi host to workspace-v10.1.19 ([1f2256c](https://gitlab.com/adea-ai/ade/adea/commit/1f2256cc9f98e6f019b38d60b806e3089f8901d8))
* **desktop:** pin the Pi host to workspace-v10.1.20 ([3733873](https://gitlab.com/adea-ai/ade/adea/commit/37338731bf52a52b4c3d77b2d81f4e3aac3f560a))
* **desktop:** pin the Pi host to workspace-v10.1.21 ([3a5bc9c](https://gitlab.com/adea-ai/ade/adea/commit/3a5bc9c284d1b6ac103e3c0d785ceab57a0f6f15))
* **desktop:** pin the Pi host to workspace-v10.1.23 ([ac929bb](https://gitlab.com/adea-ai/ade/adea/commit/ac929bbfdf736fd8a1a072131c6c13c8820a4fc1))
* **desktop:** preserve legacy data when the new directory is empty ([ed7eb1e](https://gitlab.com/adea-ai/ade/adea/commit/ed7eb1e556edfdf118efc261d3c41d539cde74aa)), refs [#294](https://gitlab.com/adea-ai/ade/adea/issues/294)
* **desktop:** re-prove the project folder before a terminal opens in it ([80a1a63](https://gitlab.com/adea-ai/ade/adea/commit/80a1a6397929526615b01f378c001edff603be7b))
* **desktop:** record root bookmark audit in the workspace audit trail ([cbe4c7e](https://gitlab.com/adea-ai/ade/adea/commit/cbe4c7e95e71d8eec6f5e5980a498fd0bc232762))
* **desktop:** restore Files for scoped managed worktrees ([1082e5a](https://gitlab.com/adea-ai/ade/adea/commit/1082e5af874d9ef42fa86433a189b38256c432f1)), refs [#303](https://gitlab.com/adea-ai/ade/adea/issues/303)
* **desktop:** revoke a removed project's folder access and recheck it when a session starts ([d5acd66](https://gitlab.com/adea-ai/ade/adea/commit/d5acd668060d70e448d796036d8571fd761160e3))
* **desktop:** settle Dev sessions whose terminal harness ended ([1ec0c20](https://gitlab.com/adea-ai/ade/adea/commit/1ec0c20ec2186ca55ea2cf3a8e0a1d1b269e148b))
* **desktop:** ship the single-instance Linux launcher and gate on it ([4d76307](https://gitlab.com/adea-ai/ade/adea/commit/4d76307ff060986954980d606f9973eb0ea12436))
* **desktop:** show the running window on a second Linux launch and keep pre-0.144 Linux data ([11a654b](https://gitlab.com/adea-ai/ade/adea/commit/11a654be68fddc971e2f71e01f2ceb083cbbacf8))
* **desktop:** start Adea (Dev) when its bundle hands off, not focus the exiting bundle ([c13a0a8](https://gitlab.com/adea-ai/ade/adea/commit/c13a0a8ab518365100431618271eb45ca7c4ed43))
* **desktop:** tell a recreated project folder apart by its creation time ([079f45a](https://gitlab.com/adea-ai/ade/adea/commit/079f45a66b25fb88567cb8709b0ebab81522c010))
* **dev-view:** add a project and start its session at once ([2e733d0](https://gitlab.com/adea-ai/ade/adea/commit/2e733d007e12dcae4d47d8ea8bdb3d7a8415b2b9))
* **dev-view:** open no shell in a refused folder; bump @adea-ai/ui to 0.162.17 ([c2181d2](https://gitlab.com/adea-ai/ade/adea/commit/c2181d2b07de4bb1811879f7b23641c84de59a37))
* **dev-view:** reach a terminal-launched session from Terminal and Chat ([e1468ba](https://gitlab.com/adea-ai/ade/adea/commit/e1468baed0658247908949cdec072c5ab86d64ae))
* **dev-view:** use literal projection warning messages ([5ef78c2](https://gitlab.com/adea-ai/ade/adea/commit/5ef78c26780d8adc12ff7c702ce864e1f4f2bb62)), refs [#297](https://gitlab.com/adea-ai/ade/adea/issues/297)
* **e2e:** generate Tailwind sources in bundled harnesses ([1df43bb](https://gitlab.com/adea-ai/ade/adea/commit/1df43bb3658e593eaf9f7e6e0f18401e87dae09e))
* **hq:** follow the app theme in the Agent Sim frame and offer the sign-in link ([19c670e](https://gitlab.com/adea-ai/ade/adea/commit/19c670e5a70b8110514f901666fb7b200800fad7))
* Mac check follow-ups for the Nov 28 round ([0a6b8fe](https://gitlab.com/adea-ai/ade/adea/commit/0a6b8fe09a95da759d92992476453a2cb54e8599))
* nightly repair of integration 1/2, integration 2/2, sim-frame-host, sim-frame-host-tests, unit, e2 ([0bf3713](https://gitlab.com/adea-ai/ade/adea/commit/0bf37135e27ac4050fabd24b5aff6baf1ae6b796))
* **release:** plan Homebrew again and rehearse every package channel offline ([60189d8](https://gitlab.com/adea-ai/ade/adea/commit/60189d8ce4c98ac00d449b1b974f84bea1bbb341))
* **release:** stage the APT repository from the release's .deb name ([44bb25a](https://gitlab.com/adea-ai/ade/adea/commit/44bb25a52e36770bc53cf7f8df256db008c8fa0e))
* **sim:** show sign in, not an outage, when the HQ launch is denied ([6065df4](https://gitlab.com/adea-ai/ade/adea/commit/6065df46e5f17ad3aa735719e0173936bc68fd38))
* **themes:** pin the compatible Omarchy catalogue ([1e097ef](https://gitlab.com/adea-ai/ade/adea/commit/1e097efb505387d5a418f15a7ba4cf83e8b47206))
* **workspace-ui:** keep child job states current and stop false payer warnings on ended turns ([4eed01f](https://gitlab.com/adea-ai/ade/adea/commit/4eed01f3aaf1cea0926b0a1890bc1d5d237ddf5f))
* **workspace-ui:** read a streaming lead turn's events at most twice a second ([a9ddffb](https://gitlab.com/adea-ai/ade/adea/commit/a9ddffb49953747b58888372cd4087980dfd79ed))
* **workspace-ui:** read child jobs every 5 s and don't show a refused send as sent ([aaa93c1](https://gitlab.com/adea-ai/ade/adea/commit/aaa93c1a17810c613df3d0e27f0cd6cf19ca1ff7))
* **workspace-ui:** say when this computer's agent host isn't responding ([a68c37a](https://gitlab.com/adea-ai/ade/adea/commit/a68c37a732d986127c133e8c29a35e92d6969558))
* **workspace-ui:** show a lead turn stopped by an unreachable model provider ([2f4d19d](https://gitlab.com/adea-ai/ade/adea/commit/2f4d19dfda059f367dd48b7822bef28b27ba8c20))


### Performance

* **auth:** resolve the desktop session in the hot route's own statement ([#292](https://gitlab.com/adea-ai/ade/adea/issues/292), round 4) ([6494a1b](https://gitlab.com/adea-ai/ade/adea/commit/6494a1bfc3ce9e33d3dbdd39e528af5cb4294f26))
* **db:** send the per-request desktop statements in one round trip each ([#292](https://gitlab.com/adea-ai/ade/adea/issues/292), round 3) ([ef2a124](https://gitlab.com/adea-ai/ade/adea/commit/ef2a124653a3ffedea6c5e6618f17907b229883a))
* **web:** fold relay scope and members permission reads into one statement each ([#292](https://gitlab.com/adea-ai/ade/adea/issues/292)) ([0e8d611](https://gitlab.com/adea-ai/ade/adea/commit/0e8d611f2076568d784492e20c3137c004ab2296))
* **web:** let the Workers invocation close the request's database client ([#292](https://gitlab.com/adea-ai/ade/adea/issues/292), round 5) ([b46eb79](https://gitlab.com/adea-ai/ade/adea/commit/b46eb7916546eb45c3534044f84b435ae9a2cc4d))


### Documentation

* **evidence:** record the Nov 27-28 live runs and move the M18 candidate runs to the next daily ([bdb5466](https://gitlab.com/adea-ai/ade/adea/commit/bdb5466cf43ff216ba915d21b0eff96b6dbe7153))
* **release:** choose the Release Please version when preparing one by hand ([99eca2d](https://gitlab.com/adea-ai/ade/adea/commit/99eca2dc5ca39e304189a48a6d48ecf384d3a166))


### Tests

* **cf:** accept the pinned Cloudflare release candidate ([4be577e](https://gitlab.com/adea-ai/ade/adea/commit/4be577eee9f5ffac99d825b7d6aebafaffb02139))
* cover desktop records and release pin branches ([16c144e](https://gitlab.com/adea-ai/ade/adea/commit/16c144e9da60efc79b50772546bcb5ba91f01bfc))
* **desktop:** verify the first session in its real checkout ([c43f5f0](https://gitlab.com/adea-ai/ade/adea/commit/c43f5f0cabb6d41aeb21c009cb31d9bdbeb6d686))
* **e2e:** open the workspace thread from the same reading position on every platform ([c878de0](https://gitlab.com/adea-ai/ade/adea/commit/c878de02515455d7a486e0aeb77bf83eb8edf203))
* **e2e:** refresh darwin baselines after thread-open and toggle fixes ([4b17b64](https://gitlab.com/adea-ai/ade/adea/commit/4b17b64032f4ec9cb6f05ab550e9c57e44d2f9fd))
* **e2e:** refresh the darwin visual baselines ([5315d23](https://gitlab.com/adea-ai/ade/adea/commit/5315d2327ff0299b521af96410aad82152e9b5cd))
* **e2e:** wait for the commit, not load, while the entry chunk is held ([a2fd128](https://gitlab.com/adea-ai/ade/adea/commit/a2fd128c05bd4192ba1355bfdba8c3fc759740bc))
* **evidence:** apply the M18 owner rulings and map control-plane evidence ([81a7589](https://gitlab.com/adea-ai/ade/adea/commit/81a75895520a8ccf6e02634aefbb006c5cb2f0af))
* **evidence:** close A13 on the lead ruling and record the A37 ruling ([0e06925](https://gitlab.com/adea-ai/ade/adea/commit/0e06925c82a9408f8513fc9083f3e77c2a1d7028))
* **evidence:** re-pin the M18 manifest at the v0.143.1 candidate ([8050ea0](https://gitlab.com/adea-ai/ade/adea/commit/8050ea0d5baaeff8319aa62c8a42d9c3228af758))
* **machines:** check the known hosts location for every platform on any host ([c1e61ad](https://gitlab.com/adea-ai/ade/adea/commit/c1e61ada1af7a5097da0e44607c191dda6017dbe))
* **web:** refresh Linux baselines for the new focus outlines ([7d9ea2c](https://gitlab.com/adea-ai/ade/adea/commit/7d9ea2c273b6e3ad8ee916a613a142a97977e164))
* **web:** supply the desktop auth fixture's appearance boundary ([e59956d](https://gitlab.com/adea-ai/ade/adea/commit/e59956d4e729895674796157ee4c85c6be5ca5d4))


### CI

* **desktop:** accept a CircleCI cloud Windows executor in the installer build guard ([b6b2413](https://gitlab.com/adea-ai/ade/adea/commit/b6b2413168b741c63d2f55ab8ec803bb724c73e4))
* **desktop:** publish the .deb and AppImage to the feed on each tag (raw, unsigned) ([4d27e65](https://gitlab.com/adea-ai/ade/adea/commit/4d27e65a96089143d2358025f33069d473c9c428))
* **release:** build and publish the Windows x64 daily on every tag ([c298680](https://gitlab.com/adea-ai/ade/adea/commit/c298680870c85acabae20e53bb5fb922050de750))
* **release:** stage the package-manager channels after each Stable promotion ([4bcf3d6](https://gitlab.com/adea-ai/ade/adea/commit/4bcf3d62823edbd7878fa251e329f1a8f224c977))


### Maintenance

* **deps:** pin Adea Release Tools to 0.11.3 ([1f16759](https://gitlab.com/adea-ai/ade/adea/commit/1f16759dfd40d25d9306f57d162e81234afa11e1))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.11.1 ([be490f0](https://gitlab.com/adea-ai/ade/adea/commit/be490f02e6ff8da22d6fcb16e9444408adcd59c2))
* **deps:** update dependency @adea-ai/app-framework-release-tools to v0.11.2 ([75ca02a](https://gitlab.com/adea-ai/ade/adea/commit/75ca02ac0a72845f609185e09a5201a7910d3327))
* **deps:** update Undici to 8.13.1 ([7851c5c](https://gitlab.com/adea-ai/ade/adea/commit/7851c5c80a410fb87002ad9017456e41a4df8b54))

## 0.143.1

* Merge branch 'fix/epicgames-fork-network' into 'main'
* fix(github): keep EpicGames fork network out of the repository listing
* Merge branch 'ci/linux-desktop-jobs-on-runner' into 'main'
* ci: run the Linux desktop daily, catch-up and stable on adea-ai/linux
* Merge branch 'fix/upgrade-framework-0616' into 'main'
* fix(deps): upgrade App Framework to 0.61.6
* Merge branch 'fix/atomic-framework-voice-0614' into 'main'
* fix(deps): upgrade Framework and Voice together
* Merge branch 'fix/first-run-dialog-overlap-v2' into 'main'
* fix(dev): keep the first-run picker closed while the GitButler offer is open
* Merge branch 'fix/check-shared-voice-pin-on-train' into 'main'
* fix(ci): block independent Adea Voice dependency bumps
* Merge branch 'fix/align-voice-with-framework-20261127' into 'main'
* fix(deps): keep Adea Voice aligned with App Framework
* Merge branch 'renovate/adea-ai-design-system' into 'main'
* fix(deps): update dependency @adea-ai/voice to v0.7.0
* Merge branch 'fix/restore-desktop-qualification-coverage' into 'main'
* fix(test): restore desktop qualification coverage
* Merge branch 'feat/renderer-storage-bridge' into 'main'
* feat(desktop): save the window's local storage for the renderer change
* Merge branch 'fix/nightly-20261127-adea-3' into 'main'
* fix: nightly repair of unit
* Merge branch 'fix/nightly-20261127-adea-3' into 'main'
* fix: nightly repair of the evidence check
* Merge branch 'test/package-channels-coverage' into 'main'
* test(release): cover the package-channel tap publisher and command line
* Merge branch 'fix/homebrew-tap-move' into 'main'
* fix(homebrew): publish the tap from its new misc subgroup location
* Merge branch 'fix/lead-canonical-authority-refusal' into 'main'
* fix(lead-turns): read a refused machine authority as a final refusal
* Merge branch 'fix/lead-child-jobs-remount-read' into 'main'
* fix(workspace-ui): keep a child jobs read whose block was remounted
* Merge branch 'fix/lead-child-jobs-hidden-poll' into 'main'
* fix(workspace-ui): keep reading a live lead's child jobs in a hidden window
* Merge branch 'fix/lead-turn-terminal-funding' into 'main'
* fix(workspace-ui): stop reading the payer of an ended lead turn
* Merge branch 'fix/lead-child-jobs-running' into 'main'
* fix(workspace-ui): read a lead's child jobs as soon as its progress shows a child
* Merge branch 'fix/pi-host-pin-10-1-11' into 'main'
* fix(desktop): pin Control Plane Pi host workspace 10.1.11
* Merge branch 'fix/pi-host-log-warn-lines' into 'main'
* fix(desktop): keep the Pi host's stdout warnings in pi-host.log
* Merge branch 'fix/pi-host-pin-10-1-10' into 'main'
* fix(desktop): pin Control Plane Pi host workspace 10.1.10
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'test/restore-native-browser-attachment-assertions' into 'main'
* fix(e2e): restore native browser annotation and attachment behavior
* Merge branch 'fix/desktop-wkwebview-head-order' into 'main'
* fix(desktop): keep the native preload's styles out of the hydrated head
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'chore/macos-zstd-test' into 'main'
* test(release): expect zstd from the Mac host in the macOS daily
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'feat/desktop-installers-290' into 'main'
* feat(release): stage the Daily and advance it only when every installer is there
* Merge branch 'perf/db-skip-type-discovery-292' into 'main'
* perf(db): skip postgres.js type discovery on per-request clients
* Merge branch 'feat/gitbutler-linux-flathub' into 'main'
* feat(desktop): install GitButler on Linux from Flathub
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'feat/package-channels-291' into 'main'
* feat(release): stage package-manager channels from the exact release manifest
* Merge branch 'test/m18-repo-gaps-2026-11-27' into 'main'
* test(evidence): cover reconnect drafts and migration links for M18
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix: nightly repair of unit, e2e 3/4
* Merge branch 'chore/selfhosted-macos-runner-2' into 'main'
* ci(circleci): run the macOS daily on the self-hosted Mac runner
* Merge branch 'chore/runner-readiness-diagnostic' into 'main'
* ci: run the Linux desktop jobs on cloud VMs again
* Merge branch 'chore/selfhosted-linux-runners' into 'main'
* ci: run the Linux lanes on the self-hosted runner
* Merge branch 'docs/effect-287-pins-met' into 'main'
* docs(effect): record the released contract pins for #287
* Merge branch 'fix/restore-dev-view-native-contracts' into 'main'
* fix(dev-view): restore native onboarding and browser contracts
* Merge branch 'renovate/bundled-runtimes' into 'main'
* chore(deps): update dependency adea-ai/ade/control-plane to v10.1.6
* Merge branch 'docs/skills-delta-review' into 'main'
* docs(skills): point the release evidence at the delta review on main
* Merge branch 'fix/nightly-20261127-adea-2' into 'main'
* fix: nightly repair of unit, e2e 1/4, e2e 3/4, e2e 4/4
* Merge branch 'renovate/adea-ai-design-system' into 'main'
* fix(deps): update dependency @adea-ai/ui to v0.162.10
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'feat/node-26' into 'main'
* build: move to Node 26.13.1
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix: nightly repair of db-proof-built-worker, integration 1/2, integration 2/2, sim-frame-host, sim-fra
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/bun-1-4-5-node-24-22-3' into 'main'
* fix(security): move Adea to Bun 1.4.5 and Node 24.22.3
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix: nightly repair of e2e 2/4, e2e 3/4
* Merge branch 'renovate/bundled-runtimes' into 'main'
* chore(deps): update dependency adea-ai/ade/control-plane to v10.1.5
* Merge branch 'renovate/ccusage' into 'main'
* fix(deps): update dependency ccusage to v20.0.51
* Merge branch 'feat/askpass-windows-notify' into 'main'
* feat(desktop): SSH password entry on Windows and a notification when Settings is closed
* Merge branch 'feat/direct-machine-turns' into 'main'
* feat(machines): run agent turns on a directly paired machine
* Merge branch 'test/observe-desktop-harness-picker' into 'main'
* test(e2e): diagnose missing first-run harness picker
* Merge branch 'test/browser-pane-native-fixtures' into 'main'
* test(e2e): align BrowserPane fixtures with protected behavior
* Merge branch 'fix/askpass-socket' into 'main'
* fix(machines): fit ssh's login socket, falling back to a short private directory
* Merge branch 'fix/db-invitation-unit-coverage' into 'main'
* test(db): cover invitation decisions and Sim revocations
* Merge branch 'feat/ssh-askpass' into 'main'
* feat(machines): ask SSH passwords and key passphrases in Adea
* Merge branch 'fix/nightly-20261126-adea-4' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'ci/revert-direct-view-snapshot-artifacts' into 'main'
* ci(e2e): restore the reviewed e2e artifact paths
* Merge branch 'fix/direct-machines-gcm-tag' into 'main'
* fix(desktop): require a full authentication tag for direct machine storage
* Merge branch 'fix/e2e-max-failures' into 'main'
* fix(ci): stop the e2e run once it is proved broken
* Merge branch 'fix/direct-pair-ui-revocation-followup' into 'main'
* feat(machines): pair directly and retain verified revocation semantics
* Merge branch 'fix/skills-review-followups-main' into 'main'
* fix(skills): apply the remaining skills manager review fixes
* Merge branch 'fix/onboarding-fleet-contracts' into 'main'
* fix(web): keep first-run onboarding safe during refresh
* Merge branch 'feat/browser-stream-speed' into 'main'
* feat(browser): fast, sharp stream, page popups, Chrome fallback and send to chat
* Merge branch 'ci/collect-direct-snapshot-diagnostics' into 'main'
* ci(e2e): retain bounded direct view snapshot diffs
* Merge branch 'test/sync-reviewed-native-workspace-snapshots' into 'main'
* test(web): sync five reviewed workspace snapshots
* Merge branch 'test/fleet-browser-contracts' into 'main'
* test(web): align fleet specs with current browser contracts
* Merge branch 'fix/ci-bounded-inbox-plans' into 'main'
* test(db): bound actual inbox fallback scans
* Merge branch 'fix/skills-preview-no-secondary-fetches' into 'main'
* fix(skills): fetch previews without submodules
* Merge branch 'fix/own-native-release-pin-receipt' into 'main'
* test: own the verified release pin receipt in Adea
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/native-release-pin-0606' into 'main'
* test: reconcile native Framework 0.60.6 pin fixture
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/preserve-release-refresh-holds' into 'main'
* fix(release): retain operator holds when refreshing release MRs
* Merge branch 'test/framework-0-60-3-pin-contract' into 'main'
* test(release): verify the framework 0.60.3 pin
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'test/framework-package-pin-contract' into 'main'
* test(release): verify the updated framework package pins
* Merge branch 'fix/nightly-20261126-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'renovate/adea-ai-design-system' into 'main'
* fix(deps): update adea-ai design system
* Merge branch 'fix/isolated-profile-startup-network-rebuild' into 'main'
* fix(privacy): keep isolated profiles off real sign-ins and start with no network
* Merge branch 'feat/desktop-voice-os-override' into 'main'
* test(desktop): let source-run shells pick the voice OS for e2e
* Merge branch 'fix/voice-cancel-queued-open' into 'main'
* fix(voice): track the pending operation explicitly while waiting
* fix(voice): cancel queued opening after stop or dispose
* Merge branch 'fix/fresh-auth-verification-delivery-count' into 'main'
* fix(ci): count new verification deliveries in fresh-account proof
* Merge branch 'fix/pin-pi-host-workspace-10-1-3' into 'main'
* fix(desktop): pin Control Plane Pi host workspace 10.1.3
* Merge branch 'feat/voice-conversation-mode-v2' into 'main'
* feat(conversation): add voice mode to the agent composer
* Merge branch 'fix/fresh-account-failure-phase' into 'main'
* fix(ci): report the redacted fresh-account fixture phase
* Merge branch 'fix/webkit-focus-and-hidden-panes' into 'main'
* fix(web): keep keyboard focus in rows and hide kept panes from AT in WebKit
* Merge branch 'fix/main-drift-pins-boundary' into 'main'
* fix(ci): repair pin, boundary, digest and ownership drift on main
* Merge branch 'feat/direct-pairing' into 'main'
* feat(cli): direct pairing with adea serve --listen and a one-time code
* Merge branch 'feat/tailnet-suggestions' into 'main'
* feat(machines): suggest Tailscale machines in Add machine
* Merge branch 'fix/desktop-handoff-open-on-press' into 'main'
* fix(web): open ADEA from the sign-in handoff only on a press
* Merge branch 'fix/lead-child-jobs-turn' into 'main'
* fix(workspace-ui): read a lead turn's child jobs again when the turn moves on
* Merge branch 'renovate/major-bundled-runtimes' into 'main'
* chore(deps): update the bundled Pi host to Control Plane workspace-v10.0.7
* Merge branch 'fix/skills-rollback-only-own-writes' into 'main'
* fix(skills): roll back only what the apply wrote
* Merge branch 'feat/polish-home-settings-resources' into 'main'
* feat(app): polish Home, settings, runtime resources and macOS permissions
* Merge branch 'docs/evidence-packaged-run-2026-11-25' into 'main'
* docs(evidence): record the 2026-11-25 packaged-candidate run in the #1225 map
* Merge branch 'fix/livecert-ui-state' into 'main'
* fix(agent): open lead turns in Dev, prepare unreviewed sends and show the spend limit
* Merge branch 'docs/skills-open-session-correction' into 'main'
* docs(skills): correct the already-open session result for #277
* Merge branch 'fix/worker-request-logs' into 'main'
* fix(privacy): keep no per-request invocation logs or traces for octy-web
* Merge branch 'renovate/adea-ai-design-system' into 'main'
* fix(deps): update adea-ai design system
* Merge branch 'fix/app-feedback-followups' into 'main'
* fix: app feedback follow-ups (Settings models, first session, Home switcher)
* Merge branch 'fix/claude-native-settings-trust-293' into 'main'
* fix(desktop): load Claude project MCP servers only where Claude trusts the folder
* Merge branch 'feat/machines-settings-list' into 'main'
* feat(settings): list SSH machines in Settings › Machines
* Merge branch 'fix/kanban-local-tasks-agent-runner' into 'main'
* fix(tasks): keep the signed-out board on this machine and let Octy run queued tasks
* Merge branch 'fix/skills-search-retry' into 'main'
* fix(skills): offer Try again when a skills search fails
* Merge branch 'fix/task-detail-icon-type' into 'main'
* fix(workspace-ui): type the task picker icons as LucideIcon
* Merge branch 'fix/skills-preview-offline' into 'main'
* fix(skills): report a preview as offline only when the network failed
* Merge branch 'fix/skills-real-target-paths' into 'main'
* fix(skills): resolve linked skill folders and match ownership by real path
* Merge branch 'fix/machines-controller-test-order' into 'main'
* test(machines): compare only the add flow's operations, not the last two
* Merge branch 'feat/sim-email-allowlist' into 'main'
* feat(web): open hosted Agent Sim by verified email without overriding operator revokes
* Merge branch 'fix/sign-in-verify-and-sim-email-allowlist' into 'main'
* fix(web): tidy the check-email sign-in view and send verification on sign-in
* Merge branch 'fix/nav-menu-icon-type' into 'main'
* fix(workspace-nav): type the row menu icons as LucideIcon
* Merge branch 'fix/privacy-no-telemetry' into 'main'
* fix(privacy): send no telemetry and guard every outbound host
* Merge branch 'docs/skills-open-session' into 'main'
* docs(skills): record the already-open session result for #277
* Merge branch 'fix/dev-blank-window' into 'main'
* fix(desktop): hydrate past the webview's own head nodes
* Merge branch 'fix/desktop-relocated-test-discovery' into 'main'
* fix(ci): recover relocated desktop test discovery
* Merge branch 'fix/app-feedback-2026-11-25' into 'main'
* fix: Adea app feedback round
* Merge branch 'feat/ssh-config-machines' into 'main'
* feat(machines): add SSH machines from your ~/.ssh/config
* Merge branch 'feat/plugins-skills-switch' into 'main'
* feat(plugins): Plugins / Skills switch with Discover and Installed
* Merge branch 'fix/linux-package-runtime-dependencies' into 'main'
* fix(release): declare Adea Linux package runtime dependencies
* Merge branch 'feat/10-e2e-source-receipt' into 'main'
* feat(ci): record what the e2e shards actually ran
* Merge branch 'fix/skills-pi-agent-dir' into 'main'
* fix(skills): honour PI_CODING_AGENT_DIR and record real harness runs
* Merge branch 'perf/292-relay-member-reads' into 'main'
* perf(web): cut duplicate reads on relay approvals and member rosters
* Merge branch 'fix/ignore-voice-helper-cache' into 'main'
* fix(release): unblock desktop releases and tag automation
* Merge branch 'fix/fleet-disposable-auth-proof' into 'main'
* test(ci): isolate auth proof fixtures and sync the verified Framework pin
* Merge branch 'fix/nightly-20261125-adea' into 'main'
* fix: nightly repair of the evidence check
* Merge branch 'fix/fleet-settings-and-exit-status' into 'main'
* test: settle Settings scroll and restore fixture exit status
* Merge branch 'fix/fleet-linux-visual-baselines' into 'main'
* test: refresh pinned Linux workspace baselines
* Merge branch 'fix/fleet-unit-regressions' into 'main'
* test: repair Adea fleet unit regressions
* Merge branch 'fix/nightly-20261125-adea' into 'main'
* fix(deps): use the latest @adea-ai packages
* Merge branch 'fix/integration-runner-yaml' into 'main'
* fix(ci): restore valid integration runner sizing
* Merge branch 'ci/size-heavy-lanes' into 'main'
* ci: give integration and e2e the memory they measured
* Merge branch 'ci/assign-ms-a2-runner-sizes' into 'main'
* ci: assign supported MS-A2 runner sizes
* Merge branch 'fix/283-refuse-dirty-lockfile' into 'main'
* fix(desktop): refuse a dirty lockfile instead of restoring it
* Merge branch 'ci/publish-pending-shared' into 'main'
* ci: publish pending shared packages from main
* Merge branch 'docs/audio-solid-2' into 'main'
* docs(audio): record the Solid 2 runtime target
* Merge branch 'chore/framework-0.55.0' into 'main'
* chore(release): move Adea to App Framework 0.55.0 and release tools 0.6.0
* Merge branch 'ci/select-bundled-ccusage-for-linux-runner' into 'main'
* ci: use the native bundled ccusage binary
* Merge branch 'fix/workspace-ui-abandoned-helper' into 'main'
* fix(workspace-ui): hoist abandoned connection result
* Merge branch 'fix/workspace-roster-inflight-hint' into 'main'
* fix(workspace-ui): coalesce pending sharing-hint reads
* Merge branch 'chore/hold-framework-pin' into 'main'
* chore(release): hold the desktop pin at 0.48.9 until the qualified publisher
* Merge branch 'chore/framework-0.49.1' into 'main'
* chore(release): bump the desktop app-framework pin to 0.49.1
* Merge branch 'fix/adea-web-unit-timeout' into 'main'
* fix(test): apply the timeout to Adea web unit tests
* Merge branch 'fix/adea-preserve-startup-deep-link' into 'main'
* fix(workspace): preserve a newer explicit conversation selection
* Merge branch 'fix/adea-workspace-archive-refresh' into 'main'
* fix(data): refresh workspace membership before clearing archived queries
* Merge branch 'fix/dev-view-chat-call-disclosure' into 'main'
* fix(dev-view): keep chat call disclosures open across snapshots
* Merge branch 'ci/fleet-backend-check' into 'main'
* ci(fleet): adopt the reviewed backend check template
* Merge branch 'feat/aur-package' into 'main'
* feat(release): install adea from the Adea pacman repository
* Merge branch 'fix/integration-api-client-prebuild' into 'main'
* fix(ci): build API client before integration package tests
* Merge branch 'fix/archive-event-query-scope' into 'main'
* fix(data): avoid refetching archived workspace scopes
* Merge branch 'deps/app-framework-release-tools' into 'main'
* fix(deps): bump app-framework to 0.48.10 and add its release tools
* Merge branch 'fix/restore-tanstack-security-pin' into 'main'
* fix(deps): restore the TanStack security pins dropped by the portable scripts change
* Merge branch 'portability/windows-package-scripts' into 'main'
* fix(ci): portable package scripts (Windows)
* Merge branch 'fix/local-folder-picker-enter' into 'main'
* fix(dev-view): align folder picker Enter with the highlighted action
* Merge branch 'fix/tanstack-start-security-rc11' into 'main'
* fix(security): update TanStack Start and restore its request-scope export
* Merge branch 'chore/format-skills-manager-evidence' into 'main'
* docs: format Skills Manager release evidence

## [0.143.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.142.0...v0.143.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* move to Solid 2, ui-sdk era ui, TanStack Router/Start 2 and Query 6

### Features

* **desktop:** pinned Voice helpers, shared dictation, read aloud and Voice settings ([a5b4160](https://gitlab.com/adea-ai/ade/adea/commit/a5b416084a5ead1c99d4b941f927b3ace163b208)), refs [#282](https://gitlab.com/adea-ai/ade/adea/issues/282)
* move to Solid 2, ui-sdk era ui, TanStack Router/Start 2 and Query 6 ([de994ed](https://gitlab.com/adea-ai/ade/adea/commit/de994ed7fa60ab669b88739e4917afebb973bb8f))
* **settings:** focus panes on hover, with a click-to-focus choice ([d93c888](https://gitlab.com/adea-ai/ade/adea/commit/d93c888e2f26b0d85d312619a956d46ae93151fc))
* **skills:** discover, search and preview skills across harnesses ([4e94b05](https://gitlab.com/adea-ai/ade/adea/commit/4e94b05611934c3beb43846f2fd08d24011de469)), refs [#274](https://gitlab.com/adea-ai/ade/adea/issues/274)
* **skills:** install, update, remove and adopt skills in Plugins › Skills ([fb26e8c](https://gitlab.com/adea-ai/ade/adea/commit/fb26e8c1050555681dc0bb1f53a6fe90323d478f)), refs [#276](https://gitlab.com/adea-ai/ade/adea/issues/276)


### Bug Fixes

* **deps:** use @adea-ai/ui 0.160.4 for the keyboard-opened mobile navigation focus ([5e6ae70](https://gitlab.com/adea-ai/ade/adea/commit/5e6ae701b0ce5eb863a268f8fc55a0a90fd30400))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([349108d](https://gitlab.com/adea-ai/ade/adea/commit/349108d2c390e6bc12d473c7883a96dfd2d57c1f))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([602da83](https://gitlab.com/adea-ai/ade/adea/commit/602da832afdfc3e9f7e9bcc804f3ea5d739210c4))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([c2bb740](https://gitlab.com/adea-ai/ade/adea/commit/c2bb7403ec0af13572db43805f53b9bf1d2747b1))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([42f6751](https://gitlab.com/adea-ai/ade/adea/commit/42f675149dd843889ea51e39583db0f46713e8b1))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([62da97a](https://gitlab.com/adea-ai/ade/adea/commit/62da97a19c31ae2c4fce62dde25c5304925e139f))
* **desktop:** fail closed when the Control Plane grants snapshot cannot be written ([d7daa63](https://gitlab.com/adea-ai/ade/adea/commit/d7daa63dcf39547e575f6834cd0b088d70aa1d06))
* **desktop:** give the Dev build its own adea-dev URL scheme ([73e0b2c](https://gitlab.com/adea-ai/ade/adea/commit/73e0b2cb55466e2ab17de3f951cc9d6b24c85f62)), refs [#268](https://gitlab.com/adea-ai/ade/adea/issues/268)
* **dev-view:** Ctrl+Alt+T focuses the primary pane when the harness reuses its terminal ([0c0b070](https://gitlab.com/adea-ai/ade/adea/commit/0c0b0705d03a4cd57aa24084d98e899c6e00d3bd))
* nightly repair of e2e 1/4, e2e 2/4, e2e 3/4, e2e 4/4 ([b09510a](https://gitlab.com/adea-ai/ade/adea/commit/b09510a0b48f53aa50446690f8bddddcc97bafee))
* nightly repair of e2e 1/4, e2e 2/4, e2e 3/4, e2e 4/4 ([b33a475](https://gitlab.com/adea-ai/ade/adea/commit/b33a475451ed597fb474ac52efb072cc2200cb83))
* nightly repair of e2e 2/4 ([2c16da4](https://gitlab.com/adea-ai/ade/adea/commit/2c16da40e107f5d225051427b1f27f079979c25e))
* nightly repair of e2e 2/4 ([ab7a96e](https://gitlab.com/adea-ai/ade/adea/commit/ab7a96ebdb92fbeb76f95389b1028299f6b57c61))
* nightly repair of e2e 2/4 ([e1b936e](https://gitlab.com/adea-ai/ade/adea/commit/e1b936e0c4a958d4a0cc77d29d23b5e8bba3c36d))
* nightly repair of e2e 2/4 ([d5c69d0](https://gitlab.com/adea-ai/ade/adea/commit/d5c69d008f6d3e78edc8be6f0776f9155555163b))
* nightly repair of e2e 2/4, e2e 4/4 ([8f9dc2f](https://gitlab.com/adea-ai/ade/adea/commit/8f9dc2f852b1504c0419334cc803bacdd4369d52))
* nightly repair of e2e 2/4, e2e 4/4 ([8c731b2](https://gitlab.com/adea-ai/ade/adea/commit/8c731b2162d586b7f8372c9b66f38f22e1ba2ae9))
* nightly repair of e2e 2/4, e2e 4/4 ([71de344](https://gitlab.com/adea-ai/ade/adea/commit/71de3448243cf6e2146e16ed985ce500832b8664))
* nightly repair of e2e 2/4, e2e 4/4 ([35f21e6](https://gitlab.com/adea-ai/ade/adea/commit/35f21e6c2cc655a90f2ba9916015526a617b306d))
* nightly repair of e2e 2/4, e2e 4/4 ([37e5f3e](https://gitlab.com/adea-ai/ade/adea/commit/37e5f3e85b3c8692c67d82e59f04891ee4e79ced))
* nightly repair of integration 1/2, unit, e2e 2/4, e2e 4/4 ([7d05559](https://gitlab.com/adea-ai/ade/adea/commit/7d055594a7ea4b9ea1fee1771eb5a96b1ea6db90))
* nightly repair of integration 1/2, unit, e2e 2/4, e2e 4/4 ([6fc4188](https://gitlab.com/adea-ai/ade/adea/commit/6fc41889e53c0f4a71ff905c219a6db8bdf7cd3b))
* nightly repair of integration 1/2, unit, e2e 2/4, e2e 4/4 ([7e4d55d](https://gitlab.com/adea-ai/ade/adea/commit/7e4d55d72f5de3d25611426e102efbeb4d37f1f4))
* nightly repair of integration 1/2, unit, e2e 2/4, e2e 4/4 ([a849153](https://gitlab.com/adea-ai/ade/adea/commit/a8491530ca355176809cbac6668ab8a9a609e582))
* nightly repair of integration 1/2, unit, e2e 2/4, e2e 4/4 ([518e949](https://gitlab.com/adea-ai/ade/adea/commit/518e949f2224f95ca9c9a7c7d6dad69b81e9444d))
* nightly repair of unit, e2e 2/4 ([043718f](https://gitlab.com/adea-ai/ade/adea/commit/043718f179a7af8cbd052c8fc47603b1e15ec570))
* nightly repair of unit, e2e 2/4 ([9b3ddae](https://gitlab.com/adea-ai/ade/adea/commit/9b3ddae4b5b19b7925edc87632830d9eaf06510d))
* nightly repair of unit, e2e 2/4 ([222176d](https://gitlab.com/adea-ai/ade/adea/commit/222176d090155e1c6ec6ebd0f615dde907566485))
* nightly repair of unit, e2e 2/4, e2e 3/4, e2e 4/4 ([68f8ac1](https://gitlab.com/adea-ai/ade/adea/commit/68f8ac1a76dcd5e3311aadbcd69c47c0965d90ff))
* remaining Solid 2 e2e regressions (Dev focus mode, rail announcer, sheet isolation) ([6b89cbb](https://gitlab.com/adea-ai/ade/adea/commit/6b89cbb36282623b1a16ed82d54090854641dc8b))
* Solid 2 e2e regressions from the nightly ([78d551e](https://gitlab.com/adea-ai/ade/adea/commit/78d551ead2b0c190db546967b029bc0d2e39be06))


### Reverts

* **ci:** drop the e2e test-results artifact the fleet pin does not allow ([68e8f10](https://gitlab.com/adea-ai/ade/adea/commit/68e8f108200d48325f773c3a8a0fb0466782362f))


### Documentation

* re-pin M18 evidence and describe the CircleCI release flow ([8b453e7](https://gitlab.com/adea-ai/ade/adea/commit/8b453e78b39d35b8d883720dcf7820a812583045))


### CI

* **e2e:** keep Playwright test-results as a job artifact ([5244b6b](https://gitlab.com/adea-ai/ade/adea/commit/5244b6bd5dd5893ba385b4e8d525ab15f94e8474))


### Maintenance

* **effect:** agent profile route, backend map and packed client check ([4dbdf4b](https://gitlab.com/adea-ai/ade/adea/commit/4dbdf4b5a95a8f939e2c374e3fcee8331be7f28f))
* **effect:** web wave 12, request database service and route moves ([51ea04d](https://gitlab.com/adea-ai/ade/adea/commit/51ea04d1291ccc23eff4f528950e8e968220b1f6))
* **web:** Effect wave 14 server services, persistence, APIs and contracts ([fe88e1c](https://gitlab.com/adea-ai/ade/adea/commit/fe88e1c68a56ec074c149e3a7ddf5ca0a2adef79))
* **web:** web server route families on the Effect request boundary ([ed98cb0](https://gitlab.com/adea-ai/ade/adea/commit/ed98cb01ad19192ea2100fdb2a558c9ac18ea5bf))

## [0.142.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.141.0...v0.142.0) (2026-11-20)


### Features

* **desktop:** install harnesses with their own installers; drop the managed Pi ([fbabcb2](https://gitlab.com/adea-ai/ade/adea/commit/fbabcb2c17d118f0e8f5bf7ba5dded9efd0fbf5d))
* **desktop:** run the installed Dev app from a worktree of main ([5038aaa](https://gitlab.com/adea-ai/ade/adea/commit/5038aaa1c3beb1fa1c924509128af1f924b0bb70))
* **dev-view:** sidebar, project picker, browser and menu feedback ([92bcfa2](https://gitlab.com/adea-ai/ade/adea/commit/92bcfa296071c4f87c22a77287f61572900ba2a9))
* **dev:** Zed-style browser toolbar, shared sidebar edge, sidebar feedback round 2 ([8d5e2d3](https://gitlab.com/adea-ai/ade/adea/commit/8d5e2d3359a9265c5dfbcaf014b14c75ce3feba0))
* polish Settings, Home and side sheets ([b51160c](https://gitlab.com/adea-ai/ade/adea/commit/b51160cd80ca0984f867184c227bcfb0f93dcab1))
* skills as cards that open in full; Agent view options menu with icons, Delete and right-click ([620edc6](https://gitlab.com/adea-ai/ade/adea/commit/620edc610ff93c19952f5b211cd5bc8748ce388f))
* **web:** Effect request runtime for the Worker server ([6e35905](https://gitlab.com/adea-ai/ade/adea/commit/6e3590532cf2b60fd0688a3b0561305c662b4b79))
* **web:** Settings stays in reach when no workspace could open ([ff30001](https://gitlab.com/adea-ai/ade/adea/commit/ff30001d814f792b8c19eb5584a838a6812cfa63))


### Bug Fixes

* conversation Delete offers Undo; one Threads toggle; e2e console-guard findings ([be8add5](https://gitlab.com/adea-ai/ade/adea/commit/be8add5cdd1d7b4a3803d3a4d52f2ff6d310c1fb))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([4cfab94](https://gitlab.com/adea-ai/ade/adea/commit/4cfab949f0412c0ab69613178346435ef757a8f3))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([d9c7a31](https://gitlab.com/adea-ai/ade/adea/commit/d9c7a31aa10b9850ea33fede43b9b732985013b0))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([4234099](https://gitlab.com/adea-ai/ade/adea/commit/423409950b7171cbb1ee53f875d98d86ef762120))
* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([6a14bbb](https://gitlab.com/adea-ai/ade/adea/commit/6a14bbbbba9784a9bd7e38479f2c796a2bafb23c))
* **desktop:** a supervision query's time bound holds when a descendant keeps its output open ([29a3a88](https://gitlab.com/adea-ai/ade/adea/commit/29a3a88cfa39cee9859983297ef27ee82adffb25))
* **desktop:** an orphaned shell no longer blocks the next launch ([ec5a2ff](https://gitlab.com/adea-ai/ade/adea/commit/ec5a2ff6d440b196990372b3a079a24dc0f258d9))
* **desktop:** catch a dependency that disagrees with its override pin ([1450582](https://gitlab.com/adea-ai/ade/adea/commit/14505821225cc05accebdf1bcdfb4437aba8d32f))
* **desktop:** fast-forward the main worktree, never reset it ([910ef49](https://gitlab.com/adea-ai/ade/adea/commit/910ef4915ad5568d5c04994c6b544637387a300c))
* **desktop:** keep lockfile edits and recover from refused sign-in callbacks ([a261b2b](https://gitlab.com/adea-ai/ade/adea/commit/a261b2b031a4fdcd38203825cc6b9a4bdda04d96))
* **desktop:** keep the managed worktree clean, so the Dock always launches ([09b8b73](https://gitlab.com/adea-ai/ade/adea/commit/09b8b7369f3604413230160c905a84267bdf2a30))
* **desktop:** one dependency marker per checkout ([c3af502](https://gitlab.com/adea-ai/ade/adea/commit/c3af502dd75ab11c09338d2e100f3934d4b208f0))
* **dev-view:** announce terminal link outcomes, show refused file listings, keep followed folders and late free sizes ([2dae70f](https://gitlab.com/adea-ai/ade/adea/commit/2dae70ffbcaa5575e124a696bb268a1c8a956df4))
* **dev-view:** say why a refused Browser read failed instead of blanking the pane ([baafece](https://gitlab.com/adea-ai/ade/adea/commit/baafece5587329d7e6128fb1bc484c599ce25685))
* **dev:** real-runtime flows cover worktrees on and off, and an old GitButler is never announced as in use ([2de0a36](https://gitlab.com/adea-ai/ade/adea/commit/2de0a369c7439373d12c5a696ac3332676a0949b))
* **dev:** the first-run harness picker waits for the GitButler offer ([6f0ee5a](https://gitlab.com/adea-ai/ade/adea/commit/6f0ee5a05f04d64590efa73e366c0ba0c7df0438))
* **dev:** the sidebar follows the Worktrees switch at once; GitButler mode covered on the real runtime ([b7febe1](https://gitlab.com/adea-ai/ade/adea/commit/b7febe1fa02ba59ee946c4f765abfda665c24613))
* **e2e:** click Add instead of pressing Enter in the project picker ([1c595cd](https://gitlab.com/adea-ai/ade/adea/commit/1c595cd9a069464798a7ea74c0b3d6578efc7518))
* **e2e:** prefer the GitButler consent card over a stale toast ([5fa954f](https://gitlab.com/adea-ai/ade/adea/commit/5fa954f48829cbf6847e6b2f150b5b0a41cb8a8c))
* **e2e:** skip the GitButler offer by keyboard ([8ca1442](https://gitlab.com/adea-ai/ade/adea/commit/8ca1442c52ee861b844b952fe99ac0a47b9dc884))
* harness updates, sign-in renew, steady loading states, Reasoning pill ([35c14ee](https://gitlab.com/adea-ai/ade/adea/commit/35c14ee303215d6601be98ba945926efab281a79))
* **harness:** prefer the user's own Pi and say why the Pi host is off ([0c69509](https://gitlab.com/adea-ai/ade/adea/commit/0c6950939c9e6884653b8a7a3d26e3a1159acd1f))
* nightly Adea test regressions (Nov 18) ([317b100](https://gitlab.com/adea-ai/ade/adea/commit/317b100e9fadf9d2a05fcf7242ceaa956ab19259))
* nightly repair of e2e 2/4, e2e 3/4, e2e 4/4 ([2a46532](https://gitlab.com/adea-ai/ade/adea/commit/2a465325057b18b8175a223ba1b9ba6743f9a387))
* nightly repair of e2e 3/4 ([f50431b](https://gitlab.com/adea-ai/ade/adea/commit/f50431bea2841affd890458f8651f7d00a5c8ec4))
* nightly repair of e2e 3/4 ([3f1e89c](https://gitlab.com/adea-ai/ade/adea/commit/3f1e89c034fe7e12ebed6f1b2f4ad732d81e5622))
* nightly repair of e2e 3/4 ([230c60c](https://gitlab.com/adea-ai/ade/adea/commit/230c60c9ce051a2e32fdf2d4ddc3824d9cb57606))
* nightly repair of integration 2/2, e2e 3/4 ([c99c6df](https://gitlab.com/adea-ai/ade/adea/commit/c99c6df1ca58594d704aa5c59057daf598a37643))
* nightly repair of unit, e2e 3/4 ([6f27da9](https://gitlab.com/adea-ai/ade/adea/commit/6f27da97029aa2c3a34a43c431da3116217e4c11))
* Reasoning beside the Agent model, harness update icon, Claude plan tier, instant usage periods ([e9bf02b](https://gitlab.com/adea-ai/ade/adea/commit/e9bf02b0a4435f46b359bdaccea3f09aa79ed882))
* **release:** publish Linux desktop and CLI on every release ([7283d82](https://gitlab.com/adea-ai/ade/adea/commit/7283d8256d9f5c55f13b8eec489681ba42e3477c))
* restore a green static lane (dev-runtime typecheck, knip findings) ([a270799](https://gitlab.com/adea-ai/ade/adea/commit/a270799c419d726faabb59196ae513561890f3c1))
* Solid leaks from conditional props read in Dev sidebar and composer handlers ([8e4de71](https://gitlab.com/adea-ai/ade/adea/commit/8e4de71733dc082f375695ce5ded69f98b3bcb2f))
* **web:** e2e lane runs every spec; tour findings in conversations, workspaces and Home ([c767033](https://gitlab.com/adea-ai/ade/adea/commit/c76703326c6efcf5e5f29724f1306526bef23cc1))
* **workspace-ui:** load the plugin catalog once and say when a prepared lead turn expired ([225bfc6](https://gitlab.com/adea-ai/ade/adea/commit/225bfc6d0c5c104da4be667efeb98c236248e22b))


### Reverts

* **e2e:** restore the GitButler offer helper ([1582c30](https://gitlab.com/adea-ai/ade/adea/commit/1582c30687d6c5569b0286011109e8aaed5c761e))


### Tests

* **desktop:** re-pin the acceptance entry to the current shell source ([49decf6](https://gitlab.com/adea-ai/ade/adea/commit/49decf626563480942352450c07931c2740241f8))
* **e2e:** declare the focused-field chord case only for the Dev view ([d3fa4a5](https://gitlab.com/adea-ai/ade/adea/commit/d3fa4a5e6c7b82badcca6d60e9023166d078b168))
* **e2e:** every spec runs in the e2e lane, and the app bugs they found are fixed ([e6b9e2f](https://gitlab.com/adea-ai/ade/adea/commit/e6b9e2f8c4c6e47026eb17e2ec78c2f376331239))
* **e2e:** refresh the Linux archive confirmation baseline ([60ee5d3](https://gitlab.com/adea-ai/ade/adea/commit/60ee5d34f0eff63545fc86bce22fbde4f5c3b1c2))

## [0.141.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.140.0...v0.141.0) (2026-11-18)


### ⚠ BREAKING CHANGES

* **dev-view:** terminal round 2, pane actions, prompt context chips, end agent, close warning
* default harness for ⌘⌥T, OpenCode and ACP models, Workspace default footer, key picker per provider
* Dev sidebar rework (Projects over Files, horizontal session tabs, Settings archived sessions)

### Features

* adopt the Apple-native dictation helper protocol ([b445e0b](https://gitlab.com/adea-ai/ade/adea/commit/b445e0bd912269502a777fe79cc20143e202c32a))
* default harness for ⌘⌥T, OpenCode and ACP models, Workspace default footer, key picker per provider ([efff79a](https://gitlab.com/adea-ai/ade/adea/commit/efff79afd22b0ae298bc46a977079f47a0dae60e))
* Dev sidebar rework (Projects over Files, horizontal session tabs, Settings archived sessions) ([233c478](https://gitlab.com/adea-ai/ade/adea/commit/233c47881889668fb324a1d9f0e4a6414e109185))
* **dev-view:** terminal round 2, pane actions, prompt context chips, end agent, close warning ([9be9f29](https://gitlab.com/adea-ai/ade/adea/commit/9be9f29e29c4d48ee0c1112706404f8682410b76)), refs [#123](https://gitlab.com/adea-ai/ade/adea/issues/123)
* keep the developer app pointed at the live workspace ([7fba5ab](https://gitlab.com/adea-ai/ade/adea/commit/7fba5ab2b1f9f68f276b27bfd9cf0c5527ad0c43))


### Bug Fixes

* **deps:** use the latest [@adea-ai](https://gitlab.com/adea-ai) packages ([b329097](https://gitlab.com/adea-ai/ade/adea/commit/b329097dfcc013549173feb008b987e2707d10ab))


### Documentation

* **agents:** send test writing to test-suite ([99a612f](https://gitlab.com/adea-ai/ade/adea/commit/99a612ffe49276026136da707d21d83f0cf14607))


### Tests

* **desktop:** re-pin the acceptance entry and list the Usage origins ([f5e1be0](https://gitlab.com/adea-ai/ade/adea/commit/f5e1be0208950fa7f605e2d628f7e99fe85877da))


### CI

* cache the release toolchain and skip Java in desktop releases ([43be7ac](https://gitlab.com/adea-ai/ade/adea/commit/43be7ac026ce2bd6e764d53bf2f4e185b99369f0))
* pin shared ci-templates to the current commit ([b18c3af](https://gitlab.com/adea-ai/ade/adea/commit/b18c3afd17a58faed38a18a6f4d411f984b22cfb))
* **release:** pin the release tooling to a ci-templates commit ([0f4b825](https://gitlab.com/adea-ai/ade/adea/commit/0f4b825da15019432ecd6eca1a781d71a00a5606))

## [0.140.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.139.0...v0.140.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **web:** Control Plane follow-ups (dead catalog hops, 429, publication refusals, installations list)

### Features

* **agent-view:** compact conversation header, searchable lead model picker, quiet dev chat ([fe53df3](https://gitlab.com/adea-ai/ade/adea/commit/fe53df324c6a9e93b2b76f74bf0b771ccd20f01b))
* **agent-view:** lead pickers wear the Dev chat provider marks and offer effort ([438b05d](https://gitlab.com/adea-ai/ade/adea/commit/438b05d0951e6f92c13b839add221ee01a5ff48f))
* **desktop:** ship real pinned managed Pi distributions ([b5d1acc](https://gitlab.com/adea-ai/ade/adea/commit/b5d1accfab9b89c0b7cae0582263f7cba964b22a))
* **dev-view:** editor tabs and panes, live Files tree, row menus, previews, git gutter ([882a4c7](https://gitlab.com/adea-ai/ade/adea/commit/882a4c70774e1a44c5c329ccf490e366d3316c9d))
* **dev-view:** optional tabs, each with its own split panes ([175a050](https://gitlab.com/adea-ai/ade/adea/commit/175a050d1f26618087501cd25a4b98ea7034963f))
* **dev-view:** terminal and browser feedback round ([a439c67](https://gitlab.com/adea-ai/ade/adea/commit/a439c67a564d5abc175b1219f8f3174b3ac4a703))
* Home usage left from subscriptions, Usage view chart and load fixes ([0f5d338](https://gitlab.com/adea-ai/ade/adea/commit/0f5d338b48fa1adc75fad4c2127fc2ca529e546e))
* **home:** glass widgets with status dots, rings and one-line rows ([721f392](https://gitlab.com/adea-ai/ade/adea/commit/721f392fc5496728419f53d3eb93e1fe9cf22817))
* list every harness with versions and updates, tabbed model selector, agent images ([0cec557](https://gitlab.com/adea-ai/ade/adea/commit/0cec5573664f8280e01d9be4685f593a7de0b2aa))
* polish row options, Skills, archived sessions and the Home picker ([5bb5f0d](https://gitlab.com/adea-ai/ade/adea/commit/5bb5f0df64433a2bfa4ab678374f8d145a613eb3))
* **settings:** tabbed Appearance panel, live Dock icon, editor icons and service tools ([3f753ca](https://gitlab.com/adea-ai/ade/adea/commit/3f753ca47912a0afc2022a7a77404c64d499cc4b))
* show app feedback as toasts and polish the workspace ([88f321f](https://gitlab.com/adea-ai/ade/adea/commit/88f321f151f9dae3becca5740ad35be3a46d7b9c))
* **source-control:** group by org/subgroup with provider logos, per-group show-more, all repos, MR wording, avatars, back link ([bd51eef](https://gitlab.com/adea-ai/ade/adea/commit/bd51eef0833cf5e859d0e3ce2d3dc727620fd8d5))
* **sync:** sync log compaction rollout steps 3-4 (rgp 1.18.0, contracts 5.1.0, sdk 4.2.0) ([4c4240e](https://gitlab.com/adea-ai/ade/adea/commit/4c4240ee6aaa88a84c86408ee524938a0687a465))
* **workspace-ui:** group a chat in place, choose the payer and project up front ([84b220e](https://gitlab.com/adea-ai/ade/adea/commit/84b220ed78467d786da64e6dbfeee516fd98d96d))


### Bug Fixes

* **ci:** remove manual merge request triggers ([8c81864](https://gitlab.com/adea-ai/ade/adea/commit/8c81864ced09ab035f5a28b57fb2c50e32cd40d8))
* **desktop:** a terminal stream is not reclaimed while its page listens ([23ed6dd](https://gitlab.com/adea-ai/ade/adea/commit/23ed6dd3f7d741e71ad8619388faf21218783f7a))
* **dev-view:** a queued terminal cleanup is dropped when the terminal has a pane again ([6fbe54b](https://gitlab.com/adea-ai/ade/adea/commit/6fbe54b9224124c22c4c1abb733fe3be92bd1953))
* **e2e:** split and responsive expectations for the Dev view and browser pane ([2707c35](https://gitlab.com/adea-ai/ade/adea/commit/2707c351ffbc31d42326edd0c25ef5cc07fe61a5))
* **release:** hold publication during fleet cutover ([d918718](https://gitlab.com/adea-ai/ade/adea/commit/d918718ca00ee1be51989a4d1019e006a23ee9b3))
* **styles:** pass the stylesheet boundary tests on main ([69caacc](https://gitlab.com/adea-ai/ade/adea/commit/69caacc1abf8f1ed9ba329079afedecf30a0ffb7))
* update tests for toasts and the ArchiveRestore dev shim ([#281](https://gitlab.com/adea-ai/ade/adea/issues/281)) ([b576ccf](https://gitlab.com/adea-ai/ade/adea/commit/b576ccf7032998e9fe3d3004c6e149532fb271bb))
* **web:** keep the toast hotkey out of the Dev package boundary ([959da03](https://gitlab.com/adea-ai/ade/adea/commit/959da03d1058a77d9213fce8b5f6de0fa38f44bd))
* **workspace-ui:** preserve ADEA payer label ([301e8f3](https://gitlab.com/adea-ai/ade/adea/commit/301e8f37e354481813f15204b47e13fdca918dd1))


### Performance

* adea round 3 (chat, runtime, architecture, shell, web, db, scale, build, sync) ([acd3f8f](https://gitlab.com/adea-ai/ade/adea/commit/acd3f8fc18cd86865f9aeaf586d32539529cad12))


### Tests

* **db:** make the lead-source expiry test independent of wall-clock speed ([7ed014e](https://gitlab.com/adea-ai/ade/adea/commit/7ed014e4263e1be64335411953c1045624c952a7))
* **desktop:** measure event-loop blocks by CPU time, not wall time alone ([aa0a278](https://gitlab.com/adea-ai/ade/adea/commit/aa0a2786d02322e7135c6cc25a4c256f8c4f7737))
* **e2e:** follow the one-list Source control pane in the shell spec ([48ef106](https://gitlab.com/adea-ai/ade/adea/commit/48ef1069a384f8b8ac3409df4a18419ce46b72e3))
* **integration:** run the PostgreSQL-backed auth and scoped-migration suites ([6169b54](https://gitlab.com/adea-ai/ade/adea/commit/6169b5451f4b6b68842c05732144674e6368de1b))
* measure synchronous performance bounds in CPU time ([6934a22](https://gitlab.com/adea-ai/ade/adea/commit/6934a2200c5365f6152dcbef4a5544356c0114e8))
* **workspace-ui:** expect the ADEA payer label !333 restored ([ab09e20](https://gitlab.com/adea-ai/ade/adea/commit/ab09e20cf4b18c474b8d299868171d613a3f0dc3))


### CI

* consolidate verification on the merge train ([e8c7f1d](https://gitlab.com/adea-ai/ade/adea/commit/e8c7f1dae900dd2ec48ccd958044c6f21f50d363))
* make Adea dispatchable for exact-SHA fleet qualification ([705310e](https://gitlab.com/adea-ai/ade/adea/commit/705310e3980f654757cd2654c500d8326929ef24))
* pause MR test suites and all CircleCI workflows ([35385c2](https://gitlab.com/adea-ai/ade/adea/commit/35385c2e1d8bf7fa114a112c59ba8b892c62b8af))
* **qualification:** fail a test job whose JUnit report is missing ([4001f69](https://gitlab.com/adea-ai/ade/adea/commit/4001f697b37bbfb0054ea89005a1697eae156e27))
* **release:** turn on the daily release after the nightly fleet run ([417a818](https://gitlab.com/adea-ai/ade/adea/commit/417a818e95b5dd15289f10242d66436a4deaf76f))


### Maintenance

* **web:** Control Plane follow-ups (dead catalog hops, 429, publication refusals, installations list) ([c70389e](https://gitlab.com/adea-ai/ade/adea/commit/c70389ec1511d20ea9bce000f6d1a583ca4b17dd))

## [0.139.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.138.1...v0.139.0) (2026-11-15)


### Features

* **dev-view:** inset rounded cards for the center panes ([2bf7abf](https://gitlab.com/adea-ai/ade/adea/commit/2bf7abfc61f34472a731f523c525c71aa844cfb3))

## [0.138.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.138.0...v0.138.1) (2026-11-15)


### Bug Fixes

* **dev-view:** ended terminal panes are refilled; closed panes end their terminal; new-terminal chords from a text field ([da8a8b4](https://gitlab.com/adea-ai/ade/adea/commit/da8a8b427b77ae412aaee70890d49a2733fc0c73))

## [0.138.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.137.1...v0.138.0) (2026-11-15)


### Features

* **dev-view:** narrower Files sidebar and a one-list Source control pane ([59b45cf](https://gitlab.com/adea-ai/ade/adea/commit/59b45cf38d0bdbf3e9baa1d67f1bc2069e3bcc91))

## [0.137.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.137.0...v0.137.1) (2026-11-15)


### Bug Fixes

* **desktop:** one shared event stream per page; fresh run when a harness terminal is gone; unique pane ids after restore ([333c1ea](https://gitlab.com/adea-ai/ade/adea/commit/333c1ea870aa69fcc5ff1e805d5ef2a743448b78))

## [0.137.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.136.0...v0.137.0) (2026-11-15)


### Features

* **home:** per-theme backgrounds with Koi garden, Seaside balcony and Moonlit harbor ([92b96ac](https://gitlab.com/adea-ai/ade/adea/commit/92b96ac1665a124435a7331c106637ff34f31690))


### Bug Fixes

* **dev-view:** bare Ctrl keys on a Mac are not Dev view chords ([d257250](https://gitlab.com/adea-ai/ade/adea/commit/d2572501bea5a4757252d47fdc7d22c346af1657))

## [0.136.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.135.2...v0.136.0) (2026-11-15)


### Features

* **dev-view:** terminal and pane shortcuts, one New terminal menu row ([0393622](https://gitlab.com/adea-ai/ade/adea/commit/0393622ac8dac865d16dc89361afeb3ed8ef444d))

## [0.135.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.135.1...v0.135.2) (2026-11-15)


### Bug Fixes

* **desktop:** bound idle relay approval polling ([c138df8](https://gitlab.com/adea-ai/ade/adea/commit/c138df8f59aea723f1b3b3178b2ebfc2e6112143))

## [0.135.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.135.0...v0.135.1) (2026-11-15)


### CI

* remove unnecessary MR job stage dependencies ([8460f4b](https://gitlab.com/adea-ai/ade/adea/commit/8460f4beb8a0fedfd831dc6edfb6b3ed7ed3c45f))

## [0.135.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.134.2...v0.135.0) (2026-11-15)


### Features

* one resizable sidebar, session and project menus, steady top bar ([420a546](https://gitlab.com/adea-ai/ade/adea/commit/420a546af15a2e530b22e300e4bdba2867f7dbf5))

## [0.134.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.134.1...v0.134.2) (2026-11-15)


### Bug Fixes

* bound installed skill reads and reject nonregular files ([5ed6ee4](https://gitlab.com/adea-ai/ade/adea/commit/5ed6ee44ab47dec4c31a414f90d9a41607510e23))

## [0.134.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.134.0...v0.134.1) (2026-11-15)


### Bug Fixes

* **ci:** build only pending npm packages ([a4ea1ec](https://gitlab.com/adea-ai/ade/adea/commit/a4ea1ecc90127a907e046067be99698293675d86))
* Home livelock, plugins catalog and skills without an account, browser lanes ([1e847a2](https://gitlab.com/adea-ai/ade/adea/commit/1e847a2b2244338ffc63e6031c33687fd8a9e3c4))


### CI

* move full Adea suites off the merge request path ([efa89c4](https://gitlab.com/adea-ai/ade/adea/commit/efa89c47a24795607d366e2dfc32c735f98b0c78))

## [0.134.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.133.0...v0.134.0) (2026-11-15)


### Features

* **dev:** complete workspace follower wiring on Framework 0.43 ([6737451](https://gitlab.com/adea-ai/ade/adea/commit/67374515c1efc53d0faecc265b0c9a9f08ecf366))


### Maintenance

* **deps:** adopt app-framework 0.44.0 ([b51cf4e](https://gitlab.com/adea-ai/ade/adea/commit/b51cf4eedb06107061ebe1357e72fd90a8c2ad80))

## [0.133.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.132.0...v0.133.0) (2026-11-15)


### Features

* **ui:** one line per row in menus, pickers and settings lists ([2338b18](https://gitlab.com/adea-ai/ade/adea/commit/2338b183a2cb77d10df2c9def9ae59cbd73c6347))

## [0.132.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.131.0...v0.132.0) (2026-11-14)


### Features

* **workspace-ui:** agent cards, request rows and notices on Card, Item and Alert ([fa25e1e](https://gitlab.com/adea-ai/ade/adea/commit/fa25e1ed6d7902e410c1941ad358b6bf4b5f8ed2))

## [0.131.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.130.0...v0.131.0) (2026-11-14)


### Features

* composable view layouts, transparent Octy, GitLab project source ([8f58f84](https://gitlab.com/adea-ai/ade/adea/commit/8f58f84358ba2c28975b2b88c438b6774708d4fd))
* **dev-view:** colour code in the roles VS Code themes use ([cdfc03c](https://gitlab.com/adea-ai/ade/adea/commit/cdfc03c9b4d960723adcd5d116eb6cc6a31812d8))
* **dev-view:** composer pills, icon turn actions and Copy in dev chat and agent view ([7133816](https://gitlab.com/adea-ai/ade/adea/commit/7133816c6c847ee944fc1a083dc7bcc3c366c8fe))
* **workspace-ui:** each agent in Threads is its own chat, with a reply box ([ef4c4b4](https://gitlab.com/adea-ai/ade/adea/commit/ef4c4b4be1752346c474ace2e9d000cdf40a1d9b))


### Bug Fixes

* **deps:** move to app-framework 0.43.0 ([33a4631](https://gitlab.com/adea-ai/ade/adea/commit/33a46312c5c2ef15f3b92d125005849423334ce5))
* **release:** install zstd on the macOS release runner ([9f2d082](https://gitlab.com/adea-ai/ade/adea/commit/9f2d08218bda29183531fbc8684847aa729bdba6))
* **release:** pass the renderer to the Linux installer qualification ([6c7f263](https://gitlab.com/adea-ai/ade/adea/commit/6c7f2630503cbcfab2278f59ab027cdf38903d3b))


### Tests

* **release:** guard macOS zstd provisioning across steps ([3c841a5](https://gitlab.com/adea-ai/ade/adea/commit/3c841a50ec4da264ebfe0a73372a7c8d8775e838))

## [0.130.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.129.1...v0.130.0) (2026-11-14)


### Features

* **rail:** show the profile photo on the account menu while signed in ([84e577b](https://gitlab.com/adea-ai/ade/adea/commit/84e577b7d7517d9fb1860af92c17b061511aee21))


### Bug Fixes

* **deps:** update dependencies to latest and @adea-ai/ui 0.157.0 ([ad9a2e1](https://gitlab.com/adea-ai/ade/adea/commit/ad9a2e195a23540ee6904c0807e13ba3aef4e40b))
* **release:** give the macOS daily a cmake for the CEF helper build ([11490c1](https://gitlab.com/adea-ai/ade/adea/commit/11490c102fbc167c0d28215241141c011249443d))
* **ui:** write ADEA in capitals wherever the app names itself ([44acf94](https://gitlab.com/adea-ai/ade/adea/commit/44acf94b2883addf53022fdc8af1d15f813d0d58))


### Performance

* **sync:** index retained object history during pulls ([8ea7ed6](https://gitlab.com/adea-ai/ade/adea/commit/8ea7ed69df59611ca8ccad65f7c7738d48930bae))

## [0.129.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.129.0...v0.129.1) (2026-11-14)


### Bug Fixes

* **terminal:** unit boundaries after !241 (op count, token-only CSS, acceptance digest) ([bd71b08](https://gitlab.com/adea-ai/ade/adea/commit/bd71b084822963385d16affd93f644a08f94c379))

## [0.129.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.128.0...v0.129.0) (2026-11-14)


### Features

* **cli:** adea run, and the workspace content keys on a non-primary machine ([#258](https://gitlab.com/adea-ai/ade/adea/issues/258), [#266](https://gitlab.com/adea-ai/ade/adea/issues/266)) ([3523976](https://gitlab.com/adea-ai/ade/adea/commit/3523976d09e16923f51a3b8c8618bc3d20d356eb))
* **terminal:** login shell, shell wrapper, command blocks and bottom toolbar ([0b6138b](https://gitlab.com/adea-ai/ade/adea/commit/0b6138b0ea42b235442dbd427557eed71562289e))


### Bug Fixes

* **home:** keep app shell mounted when workspace reads fail; sidebar resize and format fix ([0547c68](https://gitlab.com/adea-ai/ade/adea/commit/0547c68b8ff6b26a4e6b4f93c21c157891b91d6d))

## [0.128.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.127.1...v0.128.0) (2026-11-14)


### Features

* **dev-view:** file and folder icons colored by type ([05a6615](https://gitlab.com/adea-ai/ade/adea/commit/05a6615f40d1b0b75fdf7262a1113f86c890a665))
* **dev-view:** fit splits to the center width, narrower sidebars, compact workspace switcher ([c4cc478](https://gitlab.com/adea-ai/ade/adea/commit/c4cc47818f74131d0ff5ae079d46ee20943b547c))


### Bug Fixes

* close M18 repo-side evidence gaps ([#11](https://gitlab.com/adea-ai/ade/adea/issues/11)) ([cd725c3](https://gitlab.com/adea-ai/ade/adea/commit/cd725c35b99fd147746dfb2afc3396ecabe61e9c))


### Documentation

* move prose docs to adea.dev/docs and keep only the records checks read ([e11611f](https://gitlab.com/adea-ai/ade/adea/commit/e11611ff2c0e35e29dcbe79ea749df5d1df91169))


### Maintenance

* **main:** release 0.127.1 ([d076234](https://gitlab.com/adea-ai/ade/adea/commit/d076234eff1ed9b553602d745d69d60c5776e94b))

## [0.127.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.127.0...v0.127.1) (2026-11-14)


### Bug Fixes

* **release:** publish the macOS daily (aws CLI from AWS's package) and accept npm's duplicate-publish 409 ([a84febf](https://gitlab.com/adea-ai/ade/adea/commit/a84febfb6404fea729b2e8f2778c6cd4b8f304a0))


### Tests

* **e2e:** fix the browser specs the direct merges broke on main ([d844519](https://gitlab.com/adea-ai/ade/adea/commit/d8445190b23d1782aa03c65255cde782b5e35c02))


### Maintenance

* **deps:** bump @adea-ai/ui to 0.154.0 ([9350674](https://gitlab.com/adea-ai/ade/adea/commit/9350674454ced3e06b68aa2a85871378d2e4b486))

## [0.127.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.126.0...v0.127.0) (2026-11-14)


### Features

* **home:** Home view with looping WebP backgrounds ([58ea4e0](https://gitlab.com/adea-ai/ade/adea/commit/58ea4e07fa59190d1eabf7cdc5714fb9a3fb0aae))


### Bug Fixes

* **ui:** canvas drift sweep: accent folder icons, Usage and project settings spacing, App Library copy ([6dbf67c](https://gitlab.com/adea-ai/ade/adea/commit/6dbf67ccbc188baf59e843014502b77661ab027b))


### CI

* Postgres through the Dependency Proxy, and run the cache qualification only when its inputs change ([9924e54](https://gitlab.com/adea-ai/ade/adea/commit/9924e54fdd39e286c52f688c1d4c03ae6a49a296))
* run the database proofs only when a change can reach them ([426b30f](https://gitlab.com/adea-ai/ade/adea/commit/426b30f3a8d9d467eaa35313bc7935687d3c0d7b))

## [0.126.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.125.0...v0.126.0) (2026-11-14)


### Features

* **dev-view:** color code in the editor from the code theme ([ab018a8](https://gitlab.com/adea-ai/ade/adea/commit/ab018a8987fc0c0570d944e4015b2e0d45eb9b75))
* **kbd:** shadcn Kbd caps for every shortcut, one cap per key ([b508f0f](https://gitlab.com/adea-ai/ade/adea/commit/b508f0f479851bc63882a843fbad0c0950d0f13a))
* **settings:** Providers and Machines tabs, provider marks, one Agent models table ([6afed09](https://gitlab.com/adea-ai/ade/adea/commit/6afed09bf5450ad416c8a80f2e15caaefc7e7e50))


### Bug Fixes

* **desktop:** pin the relay primary as a 32-byte digest so the keychain can hold it ([014e8dc](https://gitlab.com/adea-ai/ade/adea/commit/014e8dc732e037d9ca2a5d4e5368426b3132e288))


### Performance

* adea audit rounds 1-2 (view switching, Dev View, data layer, desktop services and boot, flaky tests) ([1c69134](https://gitlab.com/adea-ai/ade/adea/commit/1c691349003e866abd1fb5a5125696dad3d67dbc))
* **e2e:** run the browser suite against one shared build instead of a dev server per shard ([af602aa](https://gitlab.com/adea-ai/ade/adea/commit/af602aa36a2899bb4faed8a573729b740ed95742))


### Tests

* stop two timing flakes failing train cars (visible-interval, stabilizeNavTree) ([24cd284](https://gitlab.com/adea-ai/ade/adea/commit/24cd2842f01e7979f24af84a4cf26b0b7ffc73eb))


### CI

* **integration:** use the template CI image; the pinned 2026.11.5-6 tag is gone ([032f147](https://gitlab.com/adea-ai/ade/adea/commit/032f147376f86c4b327377b804411b0dd582fb88))
* **release:** move the CircleCI macOS release job to Xcode 26.6.0 ([34e7238](https://gitlab.com/adea-ai/ade/adea/commit/34e723875278a24a8ba4c8d6d16eb68e734aaff1))


### Maintenance

* **deps:** app-framework 0.39.4, and use its installer-archive retirement ([cc33fed](https://gitlab.com/adea-ai/ade/adea/commit/cc33fed8caf6c43a7a2ac8634c72f4e694b22c8a))

## [0.125.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.124.1...v0.125.0) (2026-11-13)


### Features

* **desktop:** Adea (Dev) on the framework developer app; daily and stable only ([451ee97](https://gitlab.com/adea-ai/ade/adea/commit/451ee972e719bbd5f638a9362a586666fc9d3692))
* **settings:** profile photo and optional username under Account ([e6b17d5](https://gitlab.com/adea-ai/ade/adea/commit/e6b17d57215c5185d5b979166e06d13d98e11346))
* **web:** octy.ink is Octy (Today, Approvals, Chat, Team, Me), signed in on every page ([69fbb7c](https://gitlab.com/adea-ai/ade/adea/commit/69fbb7c84d173382d374c485b1f81123a20ca17c))
* **workspace-ui:** sync the Agent view to the App design canvas ([325631d](https://gitlab.com/adea-ai/ade/adea/commit/325631d60b5fcb5bc736cb0b26863d4eeff179a4))


### Bug Fixes

* **deps:** upgrade better-auth, undici and open past open advisories ([18a1d10](https://gitlab.com/adea-ai/ade/adea/commit/18a1d10d71993a73263ce09ff5e0d7d60f594929))
* **desktop:** local guest Agent view without the cloud; isolated cert runs (spend override, data-dir Herdr session) ([69cb165](https://gitlab.com/adea-ai/ade/adea/commit/69cb165c3e676a86020bf14488ce1a79081e89f0))
* **desktop:** pin pi-host workspace-v9.6.1 ([5c0228b](https://gitlab.com/adea-ai/ade/adea/commit/5c0228b3fbef5d2886c34aa241eb53a048ecb5a6))
* **dev:** new sessions start at once, browser and chat panes stop hanging, resources sheet stays open ([c60af27](https://gitlab.com/adea-ai/ade/adea/commit/c60af274a1180982360126dd97ee06270d771d73))
* **test:** stop browser pane fits racing presets, steady four train flakes ([7df1dec](https://gitlab.com/adea-ai/ade/adea/commit/7df1dec0109d921d8c9d74362bc6ab8e09d214ea))
* **web:** keep every page route in the boot chunk so pages hydrate ([bf7e229](https://gitlab.com/adea-ai/ade/adea/commit/bf7e22930f9d2920d880d31e36105d7f9af2b65c))
* **workspace-ui:** Threads follow the lead, Setup required after revoke, shared child jobs, Open in Dev ([e99fc08](https://gitlab.com/adea-ai/ade/adea/commit/e99fc0856e0cfcae29da2ab3979fa3db7b41f092))


### Performance

* **desktop:** open the window earlier and stop polling while hidden ([55d81f6](https://gitlab.com/adea-ai/ade/adea/commit/55d81f6f71bad42a958a36c0a959a31c23fa4bcf))


### Tests

* stop load flakes failing train cars ([8a3ba71](https://gitlab.com/adea-ai/ade/adea/commit/8a3ba71c42d0a18d13854ad271a62126a0dd9260))


### CI

* **release:** move desktop builds and releases to CircleCI ([433e3e9](https://gitlab.com/adea-ai/ade/adea/commit/433e3e969b063b2561d9ac12be478a5338083d97))
* run the Cloudflare preview guard only when its inputs change ([2f0619c](https://gitlab.com/adea-ai/ade/adea/commit/2f0619cf47ebf53673765a6439eb3e7dbfdd2d6a))


### Maintenance

* **deps:** bump @adea-ai/ui to 0.152.2 for the faster Tailwind source walk ([c69e712](https://gitlab.com/adea-ai/ade/adea/commit/c69e7124fa914fe4a03b91495b6a4058d28f9497))

## [0.124.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.124.0...v0.124.1) (2026-11-12)


### Maintenance

* adopt framework 0.35.0 types, release-version, desktop-build, feed parser, update adapter and createMediaQuery ([d976ffb](https://gitlab.com/adea-ai/ade/adea/commit/d976ffb38f17a43d391633175094d802b07f2c08))

## [0.124.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.123.0...v0.124.0) (2026-11-12)


### Features

* **dev-view:** launch harness terminals, free right sidebar, live browser page ([5f896d1](https://gitlab.com/adea-ai/ade/adea/commit/5f896d1770ab418e51da048fbcea84bb9c0d2d76))


### Bug Fixes

* **desktop:** protect, confirm and drain local Pi host ownership; pin pi-host 9.3.0 ([ecbabf0](https://gitlab.com/adea-ai/ade/adea/commit/ecbabf087cc45814b5691ada1083912171700cb2))

## [0.123.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.122.1...v0.123.0) (2026-11-12)


### Features

* **desktop:** Adea (Dev) live desktop; stop per-push dev releases ([12ebb70](https://gitlab.com/adea-ai/ade/adea/commit/12ebb701db020601adabaf3d0111f06c462ef7b7))
* **projects:** custom project colours ([527369f](https://gitlab.com/adea-ai/ade/adea/commit/527369f98c697f117007e4db125975aeccf62704))


### Bug Fixes

* **desktop:** isolate a named profile's Herdr Core session and keychain items ([1c8d854](https://gitlab.com/adea-ai/ade/adea/commit/1c8d8549e7f7eb088fc216b0d04c84e376d975e7))
* **dev-view:** T3 project picker follow-ups (session empty state, delete, picker jump) ([5f9b825](https://gitlab.com/adea-ai/ade/adea/commit/5f9b825dbd14ba726097e858cd75782db075b052))
* re-pin stranding, truthful harness capabilities, isolated Claude settings, hand-off target on dispatch ([e7b9736](https://gitlab.com/adea-ai/ade/adea/commit/e7b97365fcc9e3a8973aa2ce1d72d7420185f06c))
* **release:** promote stable only after the linux-x64 daily has run ([fe3bed5](https://gitlab.com/adea-ai/ade/adea/commit/fe3bed525f6d098ed5fa65f7e414d445124c4e9f))
* **release:** run the linux-x64 daily's vp tasks untracked ([427616a](https://gitlab.com/adea-ai/ade/adea/commit/427616afcf6e9ce31f350a49d45ac533bd07f7b2))
* **scripts:** verify an untagged local dev release by the feed's source commit ([5929c91](https://gitlab.com/adea-ai/ade/adea/commit/5929c9184acd9d5ca4d522daf25d16c71eb150f3))
* three E2E flakes from the train (files-tree reveal bug, cold dev-server loads) ([c3252e9](https://gitlab.com/adea-ai/ade/adea/commit/c3252e955dea0b4f612abcf8e6a9424b22e1c331))
* **ui:** cut excess copy in handoff, attachments, sign-in, sidebar and terminal ([f1b2e6a](https://gitlab.com/adea-ai/ade/adea/commit/f1b2e6a582f8c0f67076c85fbfb0bca7eb06d6b7))


### Documentation

* **cli:** install from the adea.dev release feed in the VPS guide ([7f4f301](https://gitlab.com/adea-ai/ade/adea/commit/7f4f301535179fb5e96b56c337b4691f2d1408df))
* M18 evidence triage, desktop rollout guidance, Agent view a11y and coverage status ([2ba5081](https://gitlab.com/adea-ai/ade/adea/commit/2ba5081ae2a4e23568f8fc0c32e7a1757c7a4daf))


### Tests

* **desktop:** hold the clone to the noise floor when the byte copy is too fast to compare ([dcdb57a](https://gitlab.com/adea-ai/ade/adea/commit/dcdb57ab6ce488b000827813faf7adf40d730050))
* **e2e:** record traces on the first retry in CI, not for every test ([32b227a](https://gitlab.com/adea-ai/ade/adea/commit/32b227affa8cccd169b79534a14aa19c2b0dc9e4))


### CI

* give the E2E shards their own Vite Task cache; save caches on failure too ([fc2bb2d](https://gitlab.com/adea-ai/ade/adea/commit/fc2bb2d203ea4734430b70a4d0bc57ae4ef6ebbc))
* run each unit suite once, run the .mjs script tests, drop dead GitHub workflows ([5282194](https://gitlab.com/adea-ai/ade/adea/commit/5282194460c84a60422547551eddaf0025549ab1))
* run the E2E shards only when something the web app loads changed ([93f871d](https://gitlab.com/adea-ai/ade/adea/commit/93f871d58cf0fa9c248a45b436719461ddfd9106))

## [0.122.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.122.0...v0.122.1) (2026-11-12)


### Bug Fixes

* **workspace-ui:** clear the sent draft and stop false permission errors on reconnect; unblock the CoW timing test ([6cc76a0](https://gitlab.com/adea-ai/ade/adea/commit/6cc76a09cdb17593089b39b62cb9043310ca3216))

## [0.122.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.121.0...v0.122.0) (2026-11-12)


### Features

* **dev-view:** chat covers the terminal and New Thread follows T3 Code ([ad5d3b6](https://gitlab.com/adea-ai/ade/adea/commit/ad5d3b68c2384f606f7293f9f62b3daaa85bef9c))


### CI

* carry the Vite Task cache between jobs; run preview guard and sim-frame-host once ([950ad16](https://gitlab.com/adea-ai/ade/adea/commit/950ad16f73d659864565ae5b4340434668885e2c))

## [0.121.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.120.1...v0.121.0) (2026-11-12)


### Features

* **desktop:** keep the Local Control Plane project grants snapshot ([#250](https://gitlab.com/adea-ai/ade/adea/issues/250)) ([48ab719](https://gitlab.com/adea-ai/ade/adea/commit/48ab719a7ecbcf78fbe02eca3f39ef272f124571))
* **dev-view:** replace the new-project dialogs with T3 Code's project picker ([11e1c4c](https://gitlab.com/adea-ai/ade/adea/commit/11e1c4c1d97be9bb241c1341343d3e4625ebbfc3))
* **projects:** workspace icon dropdown and shared accent picker in project settings ([5e75648](https://gitlab.com/adea-ai/ade/adea/commit/5e756486688f30010e83c351c2f76efa880f6847))


### Bug Fixes

* **auth:** surface failed verification and reset email delivery ([ab10607](https://gitlab.com/adea-ai/ade/adea/commit/ab106071899d0d678647f873e39ab42b926d8972))
* **cli:** headless VPS polish (workspace names, personal default, slow-start message) ([9443e26](https://gitlab.com/adea-ai/ade/adea/commit/9443e26d1fade3618aa4b277c921ef900a614e21))
* **desktop:** changing a device-local workspace's icon no longer strands the window ([15db866](https://gitlab.com/adea-ai/ade/adea/commit/15db8666bbb4cb7012d7886d6aea587f3a539f52))
* **desktop:** find harness CLIs inside apps and on remote machines ([0c1ade3](https://gitlab.com/adea-ai/ade/adea/commit/0c1ade38c46e360865094c7e84491f36b22fc15f))
* **dev-runtime:** kill git's helpers with it, so a failed clone leaves nothing behind ([e7493c1](https://gitlab.com/adea-ai/ade/adea/commit/e7493c1f1540308c47b12e5755903dc37f1bb905))
* **release:** unblock the linux-x64 daily and stable promotion ([fb4548b](https://gitlab.com/adea-ai/ade/adea/commit/fb4548bc45cdc4c95ec66eb98cbb7f528bc158b0))


### Performance

* **e2e:** build a shard's app harnesses in one compile; run the listener probe in the main run ([5fc3035](https://gitlab.com/adea-ai/ade/adea/commit/5fc30355163126e094a1df212734353d27efdfc2))


### Tests

* **desktop:** fast load-sensitive unit suites; retry unit only on runner faults ([91956f7](https://gitlab.com/adea-ai/ade/adea/commit/91956f77af1f8a181fc0e036400c4076068f19d2))
* **perf:** run the cache-reuse qualification cases concurrently ([2f2849f](https://gitlab.com/adea-ai/ade/adea/commit/2f2849f155421b4f3073c3ac48e214e52e152853))


### CI

* run the Database Proof lanes in GitLab merge requests ([a8c584f](https://gitlab.com/adea-ai/ade/adea/commit/a8c584f455f637ddb2a312fc362ff3bdaa060759))


### Maintenance

* share RuntimeNode and marketplace route helpers; one app-icon colourway list ([5810d5e](https://gitlab.com/adea-ai/ade/adea/commit/5810d5e8c8d48f3ce35a4065371e2cb461a6115d))

## [0.120.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.120.0...v0.120.1) (2026-11-11)


### Bug Fixes

* **desktop:** detect every installed agent harness ([291d2d7](https://gitlab.com/adea-ai/ade/adea/commit/291d2d7f046169ae41b42ced25c3399dfb4771ae))
* **desktop:** repin the acceptance entry to the current shell source (main is red) ([afcfa7e](https://gitlab.com/adea-ai/ade/adea/commit/afcfa7e54c2837bb21d13162953050cdc335e951))
* **web:** make the Control Plane hop work on Workers ([0fa84ad](https://gitlab.com/adea-ai/ade/adea/commit/0fa84ad534e9510fa91622c31d7f3dd1f8643fec))


### Performance

* **desktop:** stop the attachment quota path re-reading payloads and the outbox ([4b5eb34](https://gitlab.com/adea-ai/ade/adea/commit/4b5eb34f95de520802fe7b56f910568cfae31962))

## [0.120.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.119.0...v0.120.0) (2026-11-11)


### Features

* **gitbutler:** polish after !53, session-branch fixes, Usage opt-out and worktree folder fixes ([306ae02](https://gitlab.com/adea-ai/ade/adea/commit/306ae02835c191e6c16d99a83d27ca70c30630a6))

## [0.119.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.13...v0.119.0) (2026-11-11)


### Features

* **desktop:** drive the workspace's other machines from the signed-in app ([bb74338](https://gitlab.com/adea-ai/ade/adea/commit/bb74338a64f3d0fd6a6078cd5253df6a21279817))

## [0.118.13](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.12...v0.118.13) (2026-11-11)


### Bug Fixes

* **e2e:** web server and app harnesses start reliably on a loaded runner ([7b6eb92](https://gitlab.com/adea-ai/ade/adea/commit/7b6eb92fe3fc13f208b2b7b3e475996286b1526d))

## [0.118.12](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.11...v0.118.12) (2026-11-11)


### Bug Fixes

* **desktop:** stop Cmd+, freezing the app ([bdee98f](https://gitlab.com/adea-ai/ade/adea/commit/bdee98f2dc7767e833a11119dc8bdcbf43717f69))

## [0.118.11](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.10...v0.118.11) (2026-11-11)


### Bug Fixes

* review-sweep follow-ups for merged MRs (2026-11-10) ([e841bca](https://gitlab.com/adea-ai/ade/adea/commit/e841bca9ad2d9008cb56ba5bfa51aed1e4482079))

## [0.118.10](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.9...v0.118.10) (2026-11-11)


### Documentation

* **perf:** record the Virtual view scene after agent-sim !17 ([47e2201](https://gitlab.com/adea-ai/ade/adea/commit/47e220187063f5f3d05746127fde07e367b27286))

## [0.118.9](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.8...v0.118.9) (2026-11-11)


### CI

* qualify the linux-x64 desktop installer in the release tag pipeline ([5d6e50e](https://gitlab.com/adea-ai/ade/adea/commit/5d6e50e654885c62169ca8807905cd2e8a3eee66))

## [0.118.8](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.7...v0.118.8) (2026-11-10)


### Bug Fixes

* **dev:** run Pi over ACP through pi-acp; refuse launches that never start ([#256](https://gitlab.com/adea-ai/ade/adea/issues/256)) ([21c6c36](https://gitlab.com/adea-ai/ade/adea/commit/21c6c36a67e1e672cf4e01b1e055c5e4ce152ba1))

## [0.118.7](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.6...v0.118.7) (2026-11-10)


### Bug Fixes

* **cli:** let adea serve take a free Pi host port ([dec882e](https://gitlab.com/adea-ai/ade/adea/commit/dec882e361459d4ee148d1378fbc42fa7e1b6123))

## [0.118.6](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.5...v0.118.6) (2026-11-10)


### Tests

* **e2e:** load dev-server harnesses from a per-worker bundled build ([6e1886d](https://gitlab.com/adea-ai/ade/adea/commit/6e1886dc7e884359e2fa8d7307312d547cdd3c29))

## [0.118.5](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.4...v0.118.5) (2026-11-10)


### Bug Fixes

* **chat:** let the Start agent panel read the harnesses again ([3141bb4](https://gitlab.com/adea-ai/ade/adea/commit/3141bb4806ecffdff97289256af31ab3330eb9fb))
* **sim-bridge:** carry a save revision so the host refuses older character saves ([e3ba075](https://gitlab.com/adea-ai/ade/adea/commit/e3ba075003d06dea5d6a4dc12e424b0ab51767d5))


### Tests

* **groups,spatial:** close-out evidence for group conversations and scene performance ([7219be6](https://gitlab.com/adea-ai/ade/adea/commit/7219be65e50e9e9454e8ba3b9a638a1e9776e8ff))
* share duplicated test fixtures; pin onboarding free of Cortana ([d62b53b](https://gitlab.com/adea-ai/ade/adea/commit/d62b53b412ff44dd9267de3ef2f6e94ae0451bbc))


### CI

* build the linux-x64 desktop daily in an x86-64 container ([9996e1f](https://gitlab.com/adea-ai/ade/adea/commit/9996e1f6bb9ff528f22471e5004ec96f172482c9))


### Maintenance

* split oversized db, api-client and provider registrar modules (move-only) ([31fd4c0](https://gitlab.com/adea-ai/ade/adea/commit/31fd4c00782dc85f0451f0537aaba19b58ae694f))

## [0.118.4](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.3...v0.118.4) (2026-11-10)


### Bug Fixes

* **dev:** offer a signed-in Pi and show harness turn errors ([d08c424](https://gitlab.com/adea-ai/ade/adea/commit/d08c424de7b8ba5c6dce796df381d9e536d80814))
* **dev:** start agents in Chat sessions that have none ([9f624ea](https://gitlab.com/adea-ai/ade/adea/commit/9f624ea48a55bb1db4aa1817fe1c663bdb66f043))
* **relay:** hold live commands behind the keyring hand-over and keep command ids unique ([f5339e2](https://gitlab.com/adea-ai/ade/adea/commit/f5339e2cadf49f7b322e4d25e999d8bcc9951aaa))


### Tests

* **e2e:** serve module-only harnesses from one build and rebalance shards on GitLab timings ([935ea45](https://gitlab.com/adea-ai/ade/adea/commit/935ea45ed0f8a9d289ebfb12eb1d93b512eb216b))


### CI

* run integration, E2E, Sim host and preview guard in GitLab MRs ([1853faa](https://gitlab.com/adea-ai/ade/adea/commit/1853faa7168edfa2382929cfe6260a2423a9814c))


### Maintenance

* **desktop:** adopt framework helpers and drop the orphaned installer harness ([56ff344](https://gitlab.com/adea-ai/ade/adea/commit/56ff3442ed9e2722173cedb02109109dd2b2f70f))

## [0.118.3](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.2...v0.118.3) (2026-11-10)


### Bug Fixes

* **usage:** keep the Usage view working when a report fails or the period changes ([ede4d42](https://gitlab.com/adea-ai/ade/adea/commit/ede4d42276ab814105cf0043f076b19421950d28))

## [0.118.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.1...v0.118.2) (2026-11-10)


### Maintenance

* **deps:** update @adea-ai/app-framework to 0.32.0 and @adea-ai/ui to 0.151.13 ([ebbf6eb](https://gitlab.com/adea-ai/ade/adea/commit/ebbf6ebf636ef16485a06a4c93497f84079f147d))

## [0.118.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.118.0...v0.118.1) (2026-11-10)


### Tests

* **device-sync:** stop the plaintext canary check matching random hex ([4837e40](https://gitlab.com/adea-ai/ade/adea/commit/4837e40cce69eba21c47feb847b1255a47c72eb6))

## [0.118.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.117.0...v0.118.0) (2026-11-10)


### Features

* Usage app (ccusage) and GitButler integration ([4af91ec](https://gitlab.com/adea-ai/ade/adea/commit/4af91ec65f5f6d7558d1bdc4ca6fcbe0831d5055))

## [0.117.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.5...v0.117.0) (2026-11-10)

0.117.0 was released twice. The `v0.117.0` tag and its GitLab release are the first one
([8cb54c6](https://gitlab.com/adea-ai/ade/adea/commit/8cb54c6db)); a later release reused the
version for the CLI sync change. Both sets of changes are listed here. The first one's
performance fix is listed under 0.116.1.


### Features

* **agent-view:** record context usage for provider-qualified launch models ([d5cc6fc](https://gitlab.com/adea-ai/ade/adea/commit/d5cc6fc0ef2fd4df6b4ed26fee3b5f6d121dfe84))
* **agent-view:** show files the harness changed and nest Claude subagent calls ([19ead82](https://gitlab.com/adea-ai/ade/adea/commit/19ead823642d9ebfa7c0426dd0857fe234115620))
* **cli:** keep a folder in encrypted sync from a headless machine ([58a6415](https://gitlab.com/adea-ai/ade/adea/commit/58a641519e4bde100b7629af1a01126067a8a8d8))


### Bug Fixes

* **circleci:** stop pack cleanly when there is nothing to publish ([06d44ee](https://gitlab.com/adea-ai/ade/adea/commit/06d44ee829e00d15b77f4386707ffcfb4db8bbdb))

## [0.116.5](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.4...v0.116.5) (2026-11-10)


### CI

* publish desktop releases from GitLab release tag pipelines ([12201e4](https://gitlab.com/adea-ai/ade/adea/commit/12201e46823278e0f13edfe3a180ff940f3a3da1))

## [0.116.4](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.3...v0.116.4) (2026-11-10)


### Performance

* **workspace:** index synced projections and transcript backfill ([867bac6](https://gitlab.com/adea-ai/ade/adea/commit/867bac6e0e65d547170695adfbe3a7687aebd439))

## [0.116.3](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.2...v0.116.3) (2026-11-10)


### Documentation

* require design canvas sync for UI changes ([0efb715](https://gitlab.com/adea-ai/ade/adea/commit/0efb7154de1d7279719dd67e6f67bcd76097d5d4))


### CI

* CircleCI release tooling follows ci-templates v1 ([b50bcd5](https://gitlab.com/adea-ai/ade/adea/commit/b50bcd53097bb5eaaf986201988d0532ff004bfd))
* **circleci:** publish only the newest release and never move npm latest backwards ([a2829db](https://gitlab.com/adea-ai/ade/adea/commit/a2829db971471c709174ddca3516d140c58aa83e))

## [0.116.2](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.1...v0.116.2) (2026-11-10)


### Maintenance

* **main:** release 0.116.1 ([5b11793](https://gitlab.com/adea-ai/ade/adea/commit/5b117939128c4fc09e11e0ec2f7014fed8011740))

## [0.116.1](https://gitlab.com/adea-ai/ade/adea/compare/v0.116.0...v0.116.1) (2026-11-10)


### Performance

* **dev-view:** stop re-redacting the whole delta streak on every streamed delta ([8078e04](https://gitlab.com/adea-ai/ade/adea/commit/8078e04320402ea547740af0e3688f65fcf8341d))

## [0.116.0](https://gitlab.com/adea-ai/ade/adea/compare/v0.115.0...v0.116.0) (2026-11-10)


### Features

* **agent-view:** explicit offline, stale and unauthorized states in Synced ([#1936](https://gitlab.com/adea-ai/ade/adea/issues/1936)) ([b8ee961](https://gitlab.com/adea-ai/ade/adea/commit/b8ee961db76f5f2c641a6509a04f00df7e5f315d))
* **agent-view:** label synced sessions as Octy's or a harness's ([#1956](https://gitlab.com/adea-ai/ade/adea/issues/1956)) ([e2c7201](https://gitlab.com/adea-ai/ade/adea/commit/e2c72019a5b9616dddea886576262ff415b1ed8b))
* **agent-view:** say when an open conversation is reconnecting ([#1943](https://gitlab.com/adea-ai/ade/adea/issues/1943)) ([6e51960](https://gitlab.com/adea-ai/ade/adea/commit/6e51960630760594e9a0ece7cd4b71367ea28d21)), refs [#1383](https://gitlab.com/adea-ai/ade/adea/issues/1383)
* **agent-view:** send attachments with messages and offer harness commands ([755d30b](https://gitlab.com/adea-ai/ade/adea/commit/755d30bf0c81e0ef414bacf31d555e333fa39a3e))
* **chat:** show Claude Code replies in the chat ([d358cee](https://gitlab.com/adea-ai/ade/adea/commit/d358ceec630ab07074fa2ccba0ca067e6fb8ecd6))
* **chat:** show harness replies in the chat through ACP ([7d9de08](https://gitlab.com/adea-ai/ade/adea/commit/7d9de085b125fdf924e576c0ad3d8de856295550))
* **cortana-add-on:** agents propose memories; the lane reaches the Pi host without a restart ([6ea70eb](https://gitlab.com/adea-ai/ade/adea/commit/6ea70eb85020cf8ee788dcb417450cf27caaf8da))
* **cortana-add-on:** update the installed add-on in place ([#1978](https://gitlab.com/adea-ai/ade/adea/issues/1978)) ([53b34d9](https://gitlab.com/adea-ai/ade/adea/commit/53b34d9419065aa9c824849308a47917c61c1dbf))
* **cortana:** map a workspace to a Cortana project and activate the add-on ([#1934](https://gitlab.com/adea-ai/ade/adea/issues/1934)) ([9cad380](https://gitlab.com/adea-ai/ade/adea/commit/9cad3808b2fc4fd39f0eee8086b822d6880bf78b))
* **desktop:** choose how much of the native menu is installed, for bisecting the Cmd+, freeze on a Mac ([bd9563d](https://gitlab.com/adea-ai/ade/adea/commit/bd9563df28aadfe0e2a2aca39f0a31f99d0b0eed))
* **desktop:** composer dictation recognized on this Mac, with no audio leaving the device ([ea39cd4](https://gitlab.com/adea-ai/ade/adea/commit/ea39cd4736eb2a6758f45e12754543d510a5af04))
* **desktop:** Default editor setting and an Open in &lt;editor&gt; item on worktrees ([b969d69](https://gitlab.com/adea-ai/ade/adea/commit/b969d690c4e104c826b81cfc301678053e829096))
* **desktop:** delete the account from Settings › Account ([#1963](https://gitlab.com/adea-ai/ade/adea/issues/1963)) ([9768e34](https://gitlab.com/adea-ai/ade/adea/commit/9768e3411a989e52e748e52b6aad9cb8168c95d0))
* **desktop:** deliver a local child's conclusion and cover the child flow end to end ([8a1b1a4](https://gitlab.com/adea-ai/ade/adea/commit/8a1b1a4bdf1958fad85183fe4ff27b21358d3edf))
* **desktop:** Linux vault keys live in the Secret Service, with no file or plaintext fallback ([69ba508](https://gitlab.com/adea-ai/ade/adea/commit/69ba508391bb527b080769c571f5b0cabf3aceb8))
* **desktop:** Open at login in Account & app, as a per-user LaunchAgent ([76e0f0d](https://gitlab.com/adea-ai/ade/adea/commit/76e0f0d1c4e39e62ebbb61f7ad09e29b7b8a1fee))
* **desktop:** resolve launch decisions on this machine without a session ([5ec5b4a](https://gitlab.com/adea-ai/ade/adea/commit/5ec5b4a643c45314bbf0122bafed60bb7c6529f1))
* **dev-view:** accept CP decision contract v1.2 denial codes ([#1951](https://gitlab.com/adea-ai/ade/adea/issues/1951)) ([9b9b0c0](https://gitlab.com/adea-ai/ade/adea/commit/9b9b0c09bc5a4dfbecba67a14f893f853a64149c))
* **dev-view:** show worktree previews and select-all in Junk & leftovers ([d6ee143](https://gitlab.com/adea-ai/ade/adea/commit/d6ee1435b900a8df3488c0bd3863769c9731a4dc))
* **files:** Open externally on Files rows, with per-file-type openers in Settings ([c4410cf](https://gitlab.com/adea-ai/ade/adea/commit/c4410cf8e2c03e5ca452bb75bbbfed6067a4a7a0))
* **groups:** manage group dialog shows join dates, shares earlier messages, revokes access ([#1960](https://gitlab.com/adea-ai/ade/adea/issues/1960)) ([9024a5e](https://gitlab.com/adea-ai/ade/adea/commit/9024a5e69da48de3fb7d0b59c79f4447579ad231))
* **groups:** serve group standing, revoke, share and foreign-Agent candidate routes ([#1941](https://gitlab.com/adea-ai/ade/adea/issues/1941)) ([33fb9a1](https://gitlab.com/adea-ai/ade/adea/commit/33fb9a1e5bc689d273a013b64dfa2770c941842b))
* **notifications:** native notifications for finished, approval, input and errors, with per-event switches and a sound setting ([3a2e535](https://gitlab.com/adea-ai/ade/adea/commit/3a2e5359391ccc0ac3d9041c6e2904e967a2e9b2))
* **portable:** format v2 carries artifact metadata and offline body state ([#1952](https://gitlab.com/adea-ai/ade/adea/issues/1952)) ([22a2dca](https://gitlab.com/adea-ai/ade/adea/commit/22a2dcaaf6748a695b119d8c16e29d1fb72b624f))
* **resources:** find worktrees and junk anywhere on the machine ([f8a5b76](https://gitlab.com/adea-ai/ade/adea/commit/f8a5b76a89bd8f84b153007f8772d02c2211a696))
* **resources:** offer stale dependency and build folders, and let owners add search folders ([bc6d491](https://gitlab.com/adea-ai/ade/adea/commit/bc6d4911d5d9a98188ea4de32aa74071a6b1c0f0))
* **settings:** add a provider with Sign in or an API key ([#1970](https://gitlab.com/adea-ai/ade/adea/issues/1970)) ([a805e76](https://gitlab.com/adea-ai/ade/adea/commit/a805e76741ac8c936d2ca2b22075c451dc7bd340))
* **settings:** Keyboard shortcuts page from one shortcut registry; collapsible per-machine details ([6c35840](https://gitlab.com/adea-ai/ade/adea/commit/6c35840e9f23c5b0fedbb4f77c08e3ee0b3f5cc4))
* **settings:** structured cards on every tab; harness accounts with icons, order and default ([9fda133](https://gitlab.com/adea-ai/ade/adea/commit/9fda133f8506f308c831b806fbbeea5529ce3932))
* **virtual:** draw the workspace map in Agent view's order and names (M26) ([#1937](https://gitlab.com/adea-ai/ade/adea/issues/1937)) ([8a9ddd0](https://gitlab.com/adea-ai/ade/adea/commit/8a9ddd08f978f163a8ae390b060242fabee388f9))


### Bug Fixes

* **agents:** say plainly what the Agents page and the lead status mean ([a0715d1](https://gitlab.com/adea-ai/ade/adea/commit/a0715d151ac2cc37ba1b33efc6aad619e182ad81))
* **chat:** send chat messages through the follow-up queue ([8f156f0](https://gitlab.com/adea-ai/ade/adea/commit/8f156f05773d05c316022c03a529e8ab1d5bff28))
* **chat:** start a conversation on an installed harness when Pi cannot run ([29d25c7](https://gitlab.com/adea-ai/ade/adea/commit/29d25c73914ec79b21e16b33dd53ab9110962692))
* **chat:** stop showing "Working" while the harness waits for the next message ([ccb6ad0](https://gitlab.com/adea-ai/ade/adea/commit/ccb6ad0112ce92577be2ea1ba80b5f5a0111a5a7))
* **ci:** avoid unnecessary PR lanes without weakening proof gates ([#1909](https://gitlab.com/adea-ai/ade/adea/issues/1909)) ([44ecd47](https://gitlab.com/adea-ai/ade/adea/commit/44ecd47c51687fef5593a744d7e4282f446d940d))
* **ci:** pass the test timeout to cached test tasks and keep desktop test data in the job temp folder ([148a44a](https://gitlab.com/adea-ai/ade/adea/commit/148a44a1b2c0f93840897033f91f7e782b5fdc0f))
* **cortana-add-on:** fail closed on update stop and journal failures ([#1979](https://gitlab.com/adea-ai/ade/adea/issues/1979)) ([11c7c68](https://gitlab.com/adea-ai/ade/adea/commit/11c7c68ff594e5e3ef43d2fd7520f912e1fa2f13))
* **desktop,web:** consolidated desktop admission, Pi, menu and workspace identity fixes ([#1926](https://gitlab.com/adea-ai/ade/adea/issues/1926)) ([4b35c56](https://gitlab.com/adea-ai/ade/adea/commit/4b35c562c1c48db0df8a0e12032edda2ae08da29))
* **desktop:** build the key-host request base from LOCAL_PATH_BASE ([b5caae9](https://gitlab.com/adea-ai/ade/adea/commit/b5caae912a3c5a57a3f1b781bac48a7b1facedf0))
* **desktop:** build the local owner decisions request base from LOCAL_PATH_BASE ([c435b34](https://gitlab.com/adea-ai/ade/adea/commit/c435b3429e24e3ae4965521174cc37c0c1e4bd81))
* **desktop:** build the login item's plist DTD identifier from parts ([976c54f](https://gitlab.com/adea-ai/ade/adea/commit/976c54f951d7bd09a6617047db7685ee8b90baf9))
* **desktop:** count cookie caps in UTF-8 bytes ([#1921](https://gitlab.com/adea-ai/ade/adea/issues/1921)) ([de2fa1f](https://gitlab.com/adea-ai/ade/adea/commit/de2fa1fceef0d36526523ee7846809f7d88cf23d))
* **desktop:** dictation commands are called through invoke(...) so the IPC boundary scan sees them ([3b3f80e](https://gitlab.com/adea-ai/ade/adea/commit/3b3f80e1aa48eec0c1b70b349c7dff296b23be89))
* **desktop:** guard the Delete account check (review of [#1963](https://gitlab.com/adea-ai/ade/adea/issues/1963)) ([#1965](https://gitlab.com/adea-ai/ade/adea/issues/1965)) ([64fb15f](https://gitlab.com/adea-ai/ade/adea/commit/64fb15f6ee8fee023b6531320c4b641d62186dc2))
* **desktop:** hand an older Herdr Core's terminals to the pinned one after an update ([a5d12dd](https://gitlab.com/adea-ai/ade/adea/commit/a5d12dd70f228e2a99495b4c2a0f0711eacf4dae)), refs [#37](https://gitlab.com/adea-ai/ade/adea/issues/37)
* **desktop:** list organization and collaborator repositories under From GitHub ([64146a6](https://gitlab.com/adea-ai/ade/adea/commit/64146a6420ac7147241506a795344d00396ddc3c))
* **desktop:** New conversation works signed out, and Cortana keeps a log ([#1964](https://gitlab.com/adea-ai/ade/adea/issues/1964)) ([e9229a3](https://gitlab.com/adea-ai/ade/adea/commit/e9229a39d9be687d6bf99c8128b85f47462d50c7))
* **desktop:** one Pi host per store; it never outlives the shell ([#1962](https://gitlab.com/adea-ai/ade/adea/issues/1962)) ([35d4a3e](https://gitlab.com/adea-ai/ade/adea/commit/35d4a3eae2b4ce533af8da3feb2bb55ec611a3cd))
* **desktop:** preserve Git recovery state for trashed worktrees ([#1911](https://gitlab.com/adea-ai/ade/adea/issues/1911)) ([33e8c5d](https://gitlab.com/adea-ai/ade/adea/commit/33e8c5da485811b9076ca783f307ec0c247a527f))
* **desktop:** re-pin the acceptance entry to the menu-roles shell source ([be8f474](https://gitlab.com/adea-ai/ade/adea/commit/be8f4740f71835f84c103bd54f87de36c1386b9f))
* **desktop:** re-pin the acceptance entry to the open-at-login shell source ([6df72a3](https://gitlab.com/adea-ai/ade/adea/commit/6df72a34d713f8c993d7dda49dad6e252bfa7c1d))
* **desktop:** re-pin the acceptance entry to the shortcut-freeze shell source ([94c172b](https://gitlab.com/adea-ai/ade/adea/commit/94c172b8cd751f8e65cfe1be1ea858ffb68dfefa))
* **desktop:** read the signed-in session from the Keychain in every identity consumer ([#1957](https://gitlab.com/adea-ai/ade/adea/issues/1957)) ([8b7d1d4](https://gitlab.com/adea-ai/ade/adea/commit/8b7d1d4393d7c81307894c1aa870b4227f7bf317))
* **desktop:** share screencast frame size limit ([#1923](https://gitlab.com/adea-ai/ade/adea/issues/1923)) ([2f8eae1](https://gitlab.com/adea-ai/ade/adea/commit/2f8eae107e24c5310e4212de18f2977561dea8f0))
* **desktop:** stop a Pi host left behind by an earlier run ([da57fa3](https://gitlab.com/adea-ai/ade/adea/commit/da57fa3731c6df424e100c1fa7d8f9a06521de61))
* **desktop:** stop installing the Settings… menu item whose key equivalent froze the Mac app ([e9a3b0b](https://gitlab.com/adea-ai/ade/adea/commit/e9a3b0b5d43d25e02877bca8e876d234f6f883b3))
* **desktop:** stop Pi hosts that older builds left on the store ([#1961](https://gitlab.com/adea-ai/ade/adea/issues/1961)) ([#1973](https://gitlab.com/adea-ai/ade/adea/issues/1973)) ([bd2b561](https://gitlab.com/adea-ai/ade/adea/commit/bd2b561da99d430efe2607d9c76e900e3e385308))
* **desktop:** write the Settings… accelerator as the bare key and answer the menu click after it returns ([063066e](https://gitlab.com/adea-ai/ade/adea/commit/063066e521debb0cdc30d6d20ab930e8df3fccd2))
* **dev-view:** keep dialogs inside the window and test flows at Mac window sizes ([3ed1d4b](https://gitlab.com/adea-ai/ade/adea/commit/3ed1d4b2c5147a50e92ebdc31e0c4387fbc27180))
* **dev-view:** one no-project placeholder, aligned simulator rows, padded Machines section ([35a9c7c](https://gitlab.com/adea-ai/ade/adea/commit/35a9c7ca67496cd512fbfa7fd91b7ca66d9b9744))
* **dev-view:** open the right utility pane at 336px and keep the centre panes 640px wide ([7f16a47](https://gitlab.com/adea-ai/ade/adea/commit/7f16a47b5e51ad755bd6db7ad23a901c73479a17))
* **dev:** explain why Add project and the project list are unavailable before the runtime runs ([1ba3f29](https://gitlab.com/adea-ai/ade/adea/commit/1ba3f291a58d998a12ec4e02848459b114cca11f))
* **dev:** keep the Browser address field and Devices hints readable in a narrow pane ([b6035b1](https://gitlab.com/adea-ai/ade/adea/commit/b6035b123d4edc02d878ca49e40262aa8f9fc318))
* **dev:** let the Agents pane scroll so the Add machine form and activity are reachable ([460523f](https://gitlab.com/adea-ai/ade/adea/commit/460523f462814c4bf58426d6a467b1ddb563ecfe))
* **dev:** offer to authorize the folder above a repository when a session cannot make its worktree ([0e4d1b6](https://gitlab.com/adea-ai/ade/adea/commit/0e4d1b6283b0c4742d303d4c2298cd51ddbcbc5e))
* **dev:** plain Source control without GitHub, no .git in Files, Agents notes padded ([0a0956c](https://gitlab.com/adea-ai/ade/adea/commit/0a0956cc8fb74c0001b1f376da34268f75f6e433))
* **dev:** say a handoff action may have applied when its answer is lost ([#1177](https://gitlab.com/adea-ai/ade/adea/issues/1177)) ([#1948](https://gitlab.com/adea-ai/ade/adea/issues/1948)) ([041e4ef](https://gitlab.com/adea-ai/ade/adea/commit/041e4efade0aa203b76880d5992ba1de5c8b8b72))
* **dev:** say in plain words when the runtime is not running, and name Agent in the App Library ([bfbc919](https://gitlab.com/adea-ai/ade/adea/commit/bfbc9198fa0eb0d3e260c0cf3cba285bc573acb2))
* **events:** bound workspace SSE frames ([#1914](https://gitlab.com/adea-ai/ade/adea/issues/1914)) ([efcd88f](https://gitlab.com/adea-ai/ade/adea/commit/efcd88f61b8f66696ed39912df905bdf01b477c8))
* **evidence:** run the Control Plane gate row by its TypeScript runner name ([#1944](https://gitlab.com/adea-ai/ade/adea/issues/1944)) ([6875559](https://gitlab.com/adea-ai/ade/adea/commit/687555910b928679fff92df44fc18907ed4e1007))
* fence desktop preference saves and recover uncertain outcomes ([#1930](https://gitlab.com/adea-ai/ade/adea/issues/1930)) ([8fff4bd](https://gitlab.com/adea-ai/ade/adea/commit/8fff4bd3ecc3db585461229ffd8b8312290f1284))
* **groups:** refuse addressing an Agent without runtime authority before any claim ([#1955](https://gitlab.com/adea-ai/ade/adea/issues/1955)) ([be1a4d0](https://gitlab.com/adea-ai/ade/adea/commit/be1a4d043c077c80e0ccfa7320a0783fa333fdf2))
* **help:** list only the keyboard shortcuts the open view handles ([5c9ce34](https://gitlab.com/adea-ai/ade/adea/commit/5c9ce346bfff0535ad0f3a03fdf100e88483fd2a))
* **lead:** Octy profile v2 pin, keep Pi host stderr, stop stranding a lead turn ([#1976](https://gitlab.com/adea-ai/ade/adea/issues/1976)) ([c39afbd](https://gitlab.com/adea-ai/ade/adea/commit/c39afbd912409c510b2a44ca5a3f9023be2ff074))
* **pi:** show spent vs set-aside in the spend banner; pin pi-host workspace-v9.2.1 ([467e8ac](https://gitlab.com/adea-ai/ade/adea/commit/467e8ac1172dcc45af4c7703c8e151153ce33078))
* **plugins:** keep the Plugins dialog clear of the window edge ([063f578](https://gitlab.com/adea-ai/ade/adea/commit/063f5782833bca589be583fb0d581131b9ad9eed))
* **relay:** answer a lost machine reply with 502 and let a session resend the same envelope ([#1958](https://gitlab.com/adea-ai/ade/adea/issues/1958)) ([7512e10](https://gitlab.com/adea-ai/ade/adea/commit/7512e107678807474b352b3f7e93e6678606ab4c))
* **relay:** deliver queued commands after the keyring, once and in order ([#1938](https://gitlab.com/adea-ai/ade/adea/issues/1938)) ([20eb438](https://gitlab.com/adea-ai/ade/adea/commit/20eb43888a1f2a9edd300f5a7593868e5249b93d))
* **release:** pin pi-host 9.0.0 and require it for live-run builds ([#1966](https://gitlab.com/adea-ai/ade/adea/issues/1966)) ([b3bedd3](https://gitlab.com/adea-ai/ade/adea/commit/b3bedd388bcd3363e0d6984741704035309aee6e))
* **release:** refuse stock CEF helpers in the desktop release gate ([#1834](https://gitlab.com/adea-ai/ade/adea/issues/1834)) ([#1945](https://gitlab.com/adea-ai/ade/adea/issues/1945)) ([3fb4f29](https://gitlab.com/adea-ai/ade/adea/commit/3fb4f299a293288aefd1e4e4179f421dfd0c3a49))
* **security:** resolve first-pipeline findings ([f3cf9be](https://gitlab.com/adea-ai/ade/adea/commit/f3cf9be75a0f9a94c0db2631f757ccef8c9e3dcc))
* **settings:** Agent profiles row shows the agent's state, not the raw profile version id ([40c4c47](https://gitlab.com/adea-ai/ade/adea/commit/40c4c4770271f4f5b24db865fb45977bbf6921b8))
* **settings:** let the lead audience and placement values wrap inside their rows ([0807613](https://gitlab.com/adea-ai/ade/adea/commit/08076133a88e542c07107ca3287bee8ffc2e3e3f))
* **settings:** offer Open System Settings only on macOS; stop telling desktop users to install Adea Desktop for dictation ([f2eafea](https://gitlab.com/adea-ai/ade/adea/commit/f2eafea3413a9f8a2a59a650efefd20dd18b54d6))
* **settings:** one Appearance home, app icon in Account, tidy workspace accent and themes dialog ([4b97f6d](https://gitlab.com/adea-ai/ade/adea/commit/4b97f6d605ab390d23d6bd9851e4cd336841b0d3))
* **settings:** replace milestone and internal jargon in Settings copy ([053b1c9](https://gitlab.com/adea-ai/ade/adea/commit/053b1c97a0f4bc07ce00743abcea73add2f253a3))
* **settings:** show the agent's name and a plain version in Agent profiles, not the raw profile id ([b71ceca](https://gitlab.com/adea-ai/ade/adea/commit/b71ceca64a38144f8b280360556cbfd82c8fbb55))
* **web:** repair the bundle-budget Dev View marker and re-baseline totals ([#1927](https://gitlab.com/adea-ai/ade/adea/issues/1927)) ([5f518e7](https://gitlab.com/adea-ai/ade/adea/commit/5f518e7fe19f4b9ebb0a50f0112e10e558e0b985))
* **workspace-ui:** keep Threads on a dropped read and close its overlay with Escape ([#1942](https://gitlab.com/adea-ai/ade/adea/issues/1942)) ([08daf13](https://gitlab.com/adea-ai/ade/adea/commit/08daf1367b25ad3d75b08600548b66915a6a7b9b))
* **workspace:** keep device-local Home off hosted event streams ([#1913](https://gitlab.com/adea-ai/ade/adea/issues/1913)) ([72f242b](https://gitlab.com/adea-ai/ade/adea/commit/72f242b19ba043ede7a41f7a651da8559b39bc37))
* **workspace:** search Enter opens the result for what was typed, and hints use the platform modifier ([01cc220](https://gitlab.com/adea-ai/ade/adea/commit/01cc220dda3e6e405d0260c65275d63c061256c5))
* **workspace:** share portable export size limit ([#1922](https://gitlab.com/adea-ai/ade/adea/issues/1922)) ([383e763](https://gitlab.com/adea-ai/ade/adea/commit/383e7639cac0a9cb6d407449c9328b7fe117b618))


### Performance

* **resources:** keep Junk & leftovers responsive on a large home ([611d95e](https://gitlab.com/adea-ai/ade/adea/commit/611d95ef8f869102bc7f8c48f54a8f7cca754644))
* **web:** let the client drop the server-only Dev operation registry ([#1977](https://gitlab.com/adea-ai/ade/adea/issues/1977)) ([7a26334](https://gitlab.com/adea-ai/ade/adea/commit/7a263344deebe59fbf20c21a4543cff6ef962457))


### Documentation

* **agents:** use GitButler and stop creating worktrees ([ada71d7](https://gitlab.com/adea-ai/ade/adea/commit/ada71d76fc6936286b489d5aa67bb51263e13dca))
* **evidence:** re-pin the M18 evidence map on GitLab main ([c96d402](https://gitlab.com/adea-ai/ade/adea/commit/c96d402ce1fc8a0e9451690e6d88545c47e09c69))
* **evidence:** receipt the DB-backed M18 suites and verify eight more ids ([8372878](https://gitlab.com/adea-ai/ade/adea/commit/837287870ad0c18581186753ad1e75710415930d))
* run live rows on OpenCode Go and drop the openai-only claims ([9ceff3a](https://gitlab.com/adea-ai/ade/adea/commit/9ceff3a83c312ab1fe87e6fb03e9013cbc6d1c2f))


### Tests

* a zstd shim for hosts with no zstd binary, so tar --zstd release-archive tests run everywhere ([6d07aaf](https://gitlab.com/adea-ai/ade/adea/commit/6d07aafb5718f0e76097fd940d9e6a7595ad709a))
* **appearance:** move the pointer off the Dark card before Escape closes the panel ([c4dd35d](https://gitlab.com/adea-ai/ade/adea/commit/c4dd35d8e7de2bd8d539fe0db0d407da7dae48ef))
* **cache:** keep shared-cache fixtures in a private temp folder ([9da3d91](https://gitlab.com/adea-ai/ade/adea/commit/9da3d91e2e60b8a69e8405cf531a354477f55497))
* **chat-view:** expect the decision contract the composer sends, 1.1 ([6bdb56e](https://gitlab.com/adea-ai/ade/adea/commit/6bdb56e340dcbd61d7179072332c1f77ba2a2d86))
* cover the zstd shim's PATH setup on hosts that have zstd ([36beca2](https://gitlab.com/adea-ai/ade/adea/commit/36beca2d21460e2aacd703026acc6acc7081bf11))
* **desktop:** follow Appearance to its single home in the desktop boundary check ([b00431f](https://gitlab.com/adea-ai/ade/adea/commit/b00431fea2cd84f33193c7dc319de4b346d2b62b))
* **desktop:** isolate janitor fixture git ignores ([#1917](https://gitlab.com/adea-ai/ade/adea/issues/1917)) ([982549c](https://gitlab.com/adea-ai/ade/adea/commit/982549c2a06ba0891cd64297360b8d83b34aadc7))
* **desktop:** match the deferred workspace-bound terminal launch ([#1928](https://gitlab.com/adea-ai/ade/adea/issues/1928)) ([#1933](https://gitlab.com/adea-ai/ade/adea/issues/1933)) ([728e801](https://gitlab.com/adea-ai/ade/adea/commit/728e80116b1dc60d7834af19aad6b0c77fa2962f))
* **desktop:** re-pin the acceptance entry to the new shell source ([0b01a64](https://gitlab.com/adea-ai/ade/adea/commit/0b01a64765a4fa4451e3d1ce2d4d90353713008c))
* **desktop:** wait for the resumed frame instead of a fixed pause ([f53bac6](https://gitlab.com/adea-ai/ade/adea/commit/f53bac6b6ed80d0e21e1181344dd9f75acb174dd))
* **dev-view:** measure the 200% text top bar after the rail settles ([#1959](https://gitlab.com/adea-ai/ade/adea/issues/1959)) ([ca1a107](https://gitlab.com/adea-ai/ade/adea/commit/ca1a107dbd3c76e3e26734e09d03b2ad68fd1cec))
* **e2e:** bring the no-account Agent view lane back to the current Settings, and say how to build its Pi host ([96d78fb](https://gitlab.com/adea-ai/ade/adea/commit/96d78fb78e218ee914e00ac7d1e6d546463ee435))
* **e2e:** follow the plainer lead placement copy in the blocked-lead check ([53b4294](https://gitlab.com/adea-ai/ade/adea/commit/53b4294181c060ae7673de1d2f0c23f9fa7f41d9))
* **e2e:** give the settings harness's Appearance section the product's icon ([807403f](https://gitlab.com/adea-ai/ade/adea/commit/807403ff4a6dfd602f612c66ac1ab9e1c7409909))
* **e2e:** let the navigation presentation harness see the default-editor read at mount ([6694cb6](https://gitlab.com/adea-ai/ade/adea/commit/6694cb67b72be6c7854feae5d785b6da7396c12d))
* **e2e:** make the keyboard walk check complete instead of counting stops ([3bf782f](https://gitlab.com/adea-ai/ade/adea/commit/3bf782fe5ba4b523364199b91645d5712627183a))
* **e2e:** mount the harness chat shortcut after the shell ([#1969](https://gitlab.com/adea-ai/ade/adea/issues/1969)) ([3af17f4](https://gitlab.com/adea-ai/ade/adea/commit/3af17f4d951531714949c2cc9592b71bd0f8fa17))
* **e2e:** refresh the linux appearance popover baselines for the sun and moon theme rows ([42b227e](https://gitlab.com/adea-ai/ade/adea/commit/42b227e1f0fe7ad9997c94487826ab4df7b327de))
* **e2e:** refresh the linux chat view baselines to the current typeface ([fdc3a6e](https://gitlab.com/adea-ai/ade/adea/commit/fdc3a6eb8d7c22eb9ded9bf2761a2e989d56955a))
* **e2e:** resolve the app modules from the checkout, not one machine's path ([20de11a](https://gitlab.com/adea-ai/ade/adea/commit/20de11aad413dce0a269761a48539a72788d6dcc))
* **e2e:** run the real desktop runtime in flow tests, and fix what it showed ([473d3b1](https://gitlab.com/adea-ai/ade/adea/commit/473d3b1bb02b31f6936e8eeb6f204dab43ff5cb0))
* **e2e:** serve the lead setup harness's model reads from a machine client ([094afd7](https://gitlab.com/adea-ai/ade/adea/commit/094afd7a3d93ee18bce8955ef5325e5dc58a4a18))
* **e2e:** sweep every Settings page at 768px and both Mac windows against the real runtime ([480504c](https://gitlab.com/adea-ai/ade/adea/commit/480504c23742c99fb2bcf3e67903432a60406ff4))
* **e2e:** terminal toolbar, two panes, message box and reload against the real runtime ([9ea0ce6](https://gitlab.com/adea-ai/ade/adea/commit/9ea0ce6fd5cd95afd0966d79c590d13d403845d6))
* **e2e:** wait for the Threads machine picker before the empty workspace screenshot ([bc7399f](https://gitlab.com/adea-ai/ade/adea/commit/bc7399f237a967a56d1018fc7ca06862b9b1d556))
* **e2e:** walk menus, popovers and first-run screens at Mac window sizes ([872da39](https://gitlab.com/adea-ai/ade/adea/commit/872da3960dec28b0edead0795f242e0087f1d76a))
* fix a signal race and give tests 30 seconds on CI ([a575167](https://gitlab.com/adea-ai/ade/adea/commit/a575167581baaa788312384bf7abe14ea1a6dbd4))
* **relay:** reproducible desktop-to-remote runtime journey harness ([#475](https://gitlab.com/adea-ai/ade/adea/issues/475)) ([#1949](https://gitlab.com/adea-ai/ade/adea/issues/1949)) ([77a8437](https://gitlab.com/adea-ai/ade/adea/commit/77a84375ef3d7a6939c25c6fbedc70316a9ed0cc))
* **release:** pin the 96-hour soak and all-platform discovery ([#1657](https://gitlab.com/adea-ai/ade/adea/issues/1657)) ([#1946](https://gitlab.com/adea-ai/ade/adea/issues/1946)) ([418d528](https://gitlab.com/adea-ai/ade/adea/commit/418d528b64950f2f533769d4c81c5216aa2cef7c))
* set the CI test timeout with --timeout, not only the preload ([0d61d5d](https://gitlab.com/adea-ai/ade/adea/commit/0d61d5d80bb6f57db0ec6d8ad0d76f3a076f1dc8))
* **spatial:** qualify list and map consistency and lifecycle ([#27](https://gitlab.com/adea-ai/ade/adea/issues/27)) ([#1947](https://gitlab.com/adea-ai/ade/adea/issues/1947)) ([c42249f](https://gitlab.com/adea-ai/ade/adea/commit/c42249fb6230a651e9d79d8060a9c9183454b94b))
* **sync:** pin content-key recovery gaps and model the recovery protocol ([#1935](https://gitlab.com/adea-ai/ade/adea/issues/1935)) ([93914c5](https://gitlab.com/adea-ai/ade/adea/commit/93914c557015627b01df296fbc6501c40d308f4c))
* **types:** cover the harness launch options in the unit coverage lane ([633fda8](https://gitlab.com/adea-ai/ade/adea/commit/633fda89807d8b0b8b79332397edc57959ab563a))
* **vps:** prove no provider key reaches Adea, and say when serve is local only ([#1940](https://gitlab.com/adea-ai/ade/adea/issues/1940)) ([36d8c57](https://gitlab.com/adea-ai/ade/adea/commit/36d8c579d1a8725074a863c7e4c70c28adc19933))


### CI

* **circleci:** release with release-please and publish to npm from CircleCI ([aa21513](https://gitlab.com/adea-ai/ade/adea/commit/aa215139641dd22b090ee0257552a13b019bdd87))
* **circleci:** retry unpublished releases and use release tooling circleci-4 ([68c2b3c](https://gitlab.com/adea-ai/ade/adea/commit/68c2b3c23c97a306bbc72304acc8f1143ed869e9))
* follow ci-templates v1 ([5b46591](https://gitlab.com/adea-ai/ade/adea/commit/5b46591b65568322ae58e7a9b4b298f40caa1410))
* use ci-templates 1.5.0 ([ef5711c](https://gitlab.com/adea-ai/ade/adea/commit/ef5711cce38ebf166c066362441a73bd36ba07ab))
* use the shared GitLab CI templates ([56c49fa](https://gitlab.com/adea-ai/ade/adea/commit/56c49fafb127b45a7d496c268d90b6d1a97ccbad))
* use the v1 templates ([9e1bd57](https://gitlab.com/adea-ai/ade/adea/commit/9e1bd57b1baf505a1007011fbc2be8dd5991bbd3))


### Maintenance

* add GitLab templates and use the shared Renovate preset ([2aa2737](https://gitlab.com/adea-ai/ade/adea/commit/2aa27379d0d3d93219f68f8226e923b3e19a24a0))
* carry final GitHub main commits onto GitLab ([0007b40](https://gitlab.com/adea-ai/ade/adea/commit/0007b40341ea3d434eef3425307d16124511fb67))
* **deps:** cascade Nov 8 releases ([311e26e](https://gitlab.com/adea-ai/ade/adea/commit/311e26ed2990c1cc18e0fc77ab634d921779bc2e))
* **deps:** update @adea-ai/app-framework to 0.28.2 ([6f3c847](https://gitlab.com/adea-ai/ade/adea/commit/6f3c8473bdcac5b21174490175ba47f733e0ec3d))
* **deps:** update @adea-ai/app-framework to 0.28.3 ([55eb331](https://gitlab.com/adea-ai/ade/adea/commit/55eb331b02a3cf143cce5f5129027fb3f906fc87))
* **desktop:** keep dictation's internals unexported so knip stays clean ([0687a87](https://gitlab.com/adea-ai/ade/adea/commit/0687a877e3714bfd43748826fefc446221c54b10))
* **desktop:** keep shell-exit helpers module-private (knip) ([4689d08](https://gitlab.com/adea-ai/ade/adea/commit/4689d087615ce8bc571a70e9c218695fb6ab80d9))
* **desktop:** pin app-framework 0.27.0 and inspect staged installers locally ([#1968](https://gitlab.com/adea-ai/ade/adea/issues/1968)) ([6610cfe](https://gitlab.com/adea-ai/ade/adea/commit/6610cfee3c44a4e62d6b65fa85faf1be36466ed5))
* **desktop:** share notification preference projection ([#1924](https://gitlab.com/adea-ai/ade/adea/issues/1924)) ([6fa6ab4](https://gitlab.com/adea-ai/ade/adea/commit/6fa6ab4a025ce9d9445c14e36eab847939d470b5))
* **desktop:** use shared macOS menu builder ([#1916](https://gitlab.com/adea-ai/ade/adea/issues/1916)) ([c1bff7e](https://gitlab.com/adea-ai/ade/adea/commit/c1bff7e591f9a0ca8165cdc40633edfe42ddf72b))
* **release:** map pre-GitLab dev sources (dev.1-3) for app-framework 0.28.3 ([bdb8817](https://gitlab.com/adea-ai/ade/adea/commit/bdb8817ecb647bc395f58f37cbcabc077ef51777))
* share update channel type ([#1925](https://gitlab.com/adea-ai/ade/adea/issues/1925)) ([343fe61](https://gitlab.com/adea-ai/ade/adea/commit/343fe61c1529d43615b02629d373787dac432a54))
* **web:** delete the stale scene editor save route ([#1931](https://gitlab.com/adea-ai/ade/adea/issues/1931)) ([9b27bde](https://gitlab.com/adea-ai/ade/adea/commit/9b27bde3d96d8c8c8fe0d75278e28e84d9355ddb))
* **web:** share desktop update snapshot type ([#1915](https://gitlab.com/adea-ai/ade/adea/issues/1915)) ([e099a19](https://gitlab.com/adea-ai/ade/adea/commit/e099a19ecaacec4c3aa1dc8a3413cdf56a6b713f))
* **web:** share UUID input validation ([#1929](https://gitlab.com/adea-ai/ade/adea/issues/1929)) ([ea27896](https://gitlab.com/adea-ai/ade/adea/commit/ea27896b9f72b11cd6880ae9c17764af501f9192))

## 0.115.0

* Update shared UI to 0.150.0 and app-framework to 0.25.1 with compatible build-tool dependencies.

* test(e2e): regenerate linux conventional-workspace baselines after the visual fixes
* fix(web): open Settings when no workspace is reachable
* test(desktop): re-pin the acceptance shell source after the standard macOS application menu
* fix(desktop): install the standard macOS application menu
* feat(settings): show the app icon choices as one row of selectable icons
* feat(app-library): draw Cortana like the other apps; use shared custom-accent controls
* feat(dev-view): one standard empty view; tidy top bar and right sidebar
* fix(settings): pin the workspace box, add a custom accent, drop generic section lines

## 0.114.1

* fix(desktop): open the device-local Home when the cloud is unreachable
* fix(desktop): keep local features working with no account or cloud
* Accept the re-signed Herdr Core in the packaged macOS app
* test(web): regenerate darwin visual baselines for conventional-workspace and chat-view (#1894)
* fix(mobile): keep Android dependency paths portable after sync (#1893)
* Pin the desktop manifest test to runtime-gateway-protocol 1.17.0
* Raise the minimum device version to 0.113.0, the first build on contract 4

## 0.114.0

* test(desktop): isolate SSH fixtures and stabilize update coverage (#1890)
* fix(desktop): distinguish access interception from workspace outages (#1888)
* feat(web): add independent hosted document availability switch (#1889)

## 0.113.0 (2026-11-02)

### Breaking changes

* **spatial:** remove the legacy engine manifest helpers and types from the root export: `agentSimEngineManifestUrl`, `isLocalDevHost`, `isOfficialAgentSimWebOrigin`, `parseAgentSimEngineManifest`, `OFFICIAL_AGENT_SIM_WEB_HOSTS`, `AgentSimEngineManifest` and `AgentSimEngineSurface`. Hosted Agent Sim integrations use the frame bridge through `@adea-ai/spatial/sim-bridge`; consumers of the removed APIs must migrate before upgrading.
* **spatial:** add the bounded workspace scene snapshot/diff channel, acknowledgements, refusals and performance messages for the hosted frame.

### Changes since 0.112.0

* fix(desktop): retain the Windows Cortana executable suffix (#1881)
* feat: prepare release versions locally (#1885)
* chore(deps): move app-framework to 0.25.0
* Format the AI Elements coverage matrix
* Measure the location pane as its own bundle route and ratchet what is left
* build(db): add a root db:verify script so release-local.sh web-db can run it
* Record the closing Agent view evidence for #1383: matrix refresh, screenshots, budgets
* Keep the provider usage text private to the provider command
* Add adea provider: put a Pi provider key on a headless machine
* feat(desktop): verify the files that ship beside Core, not only its binary
* refactor(types): remove the terminal checkpoint and history-delete operations Core replaced
* feat(desktop): hand a stored provider key to a Windows harness over a user-only named pipe
* test(desktop): type the stored zip as an ArrayBuffer-backed array so it is a valid Response body
* test(desktop): use pkill, which the repo's knip config lists, to stop an sshd test machine's Cores
* build(desktop): require Core's console host files in the Windows release payload; retire sidecar wording in live docs
* test(desktop): stop the Cores a test installed on its sshd machine when the machine stops
* fix(desktop): unpack the Windows Core archive on hosts whose tar cannot read zip
* feat(dev-view): Files and Source Control follow the selected machine folder
* feat(dev-view): browse an approved machine folder's files and git changes from its location pane
* test(desktop): run the real-Core and sshd fixtures on macOS and cover the known hosts fallback
* feat(dev-view): list approved machine folders as locations in the sidebar and open their terminals
* chore: unexport locationSessionId
* feat(desktop): give an approved root a location session and report what a terminal's program says about itself
* test(web): keep the settled reading position, not the number written
* test(web): regenerate the -linux workspace visual baselines
* feat(workspace-ui): carry the Cost, Balanced or Latency preference into Dev launch
* fix(workspace-ui): show each model's price and speed under its picker
* feat(workspace-ui): order Customize's model pickers by Cost, Balanced or Latency
* fix(web): let the browser bundle the device-sync wire schemas
* feat(desktop): read Synced items on the desktop through the shell
* feat(workspace-ui): add the Synced section to Agent view
* feat(api-client): read the encrypted sync log into a synced library for Agent view
* feat(workspace-ui): give the lead composer an Auto and Customize Mode
* feat(workspace-ui): order Agent view conversations by last activity and say an admitted turn waits for its machine
* feat(db): carry last activity on the conversation read state
* feat(desktop): launch known harnesses in remote terminals under approved roots
* feat(dev-view): add the Machines section to the Agents pane
* feat(desktop): reach remote files, git and terminals only under person-approved machine roots
* fix(desktop): retry a transient scope refusal and report a host that could not compose
* fix(cli): run a headless machine's Pi host as a vps and stop serving once the minimum version or a revocation reaches it
* test(desktop): finish the ACP update-seam test on the Core migration
* fix(web): a view that rendered before the shell scope settled no longer stays on "runtime unavailable"
* test(desktop): pin the Pi seam on a real Core: key canary on every observable surface, identity and prompt once across reconnects
* fix(desktop): seal unsigned macOS app bundles (#1884)
* test: align the packaged-proof count and the typed-unavailable allowlist with Core terminals
* feat(desktop): reach ssh machines through Herdr Core with person-approved host keys
* feat(desktop): finish the Herdr Core terminal migration with real-Core tests, packaged smoke, soak and OSC 7501 run status
* feat(desktop): run terminals on Herdr Core, remove the PTY sidecar
* refactor(api-client): drop managed_cloud from the runtime connection type
* fix(web): point the mount chunk at the framework's appearance modules
* test: cover one member-scoped conversation list for 1:1 and group, with unread and non-member denial
* docs: record Resolve & launch and its Model Selector binding in the AI Elements matrix
* fix(desktop): pin the decision route's contract version, objective bound and id shapes
* test(db): run the dev-DB reset hint test in the integration lane
* feat(db): tell a dev database that applied the earlier 0073 to 0076 to reset
* feat(web): send the composer's Mode as decisionMode in the lead intent evidence
* fix(desktop): install the Electrobun CEF bridges only in the main frame
* feat(virtual): connect the workspace machine from Virtual view itself
* test(desktop): port the native acceptance patch to Electrobun 2.0.5
* feat(db): delete artifacts stored on a removed remote host in 0076
* feat(db): delete remote host rows in 0076 instead of refusing
* feat(db): delete content replica rows in 0075 instead of refusing
* feat(db): delete plaintext chat bodies in 0073 instead of refusing
* test(web): scope the execution-path guard to the API in home-readiness-real
* test(web): open the Permissions tab from the keyboard in the permissions e2e
* fix(web): pre-bundle the Dev terminal's xterm packages in the dev server
* fix(web): pre-bundle the lazily discovered client dependencies in the dev server
* chore: pin published @adea-ai/ui 0.149.7 integrity in bun.lock
* chore(deps): adopt UI 0.149.7 with distinct update-dialog close names
* fix(desktop): declare subscribeUpdates on the ACP lane type
* chore(desktop): drop the unused ACP update type
* chore(desktop): keep the ACP producer's types module-private
* feat(desktop): record ACP tool calls and usage in the runtime event log from the harness's own updates
* feat(dev): resolve and launch a new session from the Dev composer
* fix(web): pre-bundle the lazily discovered client dependencies in the dev server
* refactor(db): keep the journal tag lookup in its own module so the unit lane covers it
* test(desktop): re-pin the acceptance shell source after the Pi spend, enrollment and update-required wiring
* feat(desktop): ask the main machine to approve a new device and show the code
* feat(desktop): refuse to pair a device older than 0.112.0 and tell its person to update
* feat(desktop): tell the person when Pi spend reaches the alert line
* feat(db): stop db:verify at a journal tag with DATABASE_MIGRATION_TARGET
* refactor: finish dropping the remote host and cloud location vocabulary
* test(desktop): re-pin the acceptance shell source after local launch decisions
* feat(virtual): connect the workspace machine from Virtual view itself
* feat(workspace-ui): open a lead's child job in Dev from Threads
* ci(release): qualify the packaged CLI's sessions command from a clean home
* test(web): scope the execution-path guard to the API in home-readiness-real
* test(web): open the Permissions tab from the keyboard in the permissions e2e
* feat(desktop): resolve launch decisions on this machine's Control Plane
* perf(app-library): load the Cortana add-on card lazily to keep the route under its byte budget
* test(desktop): port the native acceptance patch to Electrobun 2.0.5
* fix(addons): report interrupted release downloads (#1883)
* fix(desktop): terminate children when identity observation throws (#1882)
* perf(desktop): bound Cortana artifact hashing memory (#1880)
* fix(sim): acknowledge only the bounded transmitted scene (#1879)
* fix(sim): split scene snapshots by their encoded byte budget (#1878)
* feat(desktop): trust the published Cortana add-on release key in the desktop gate
* test: register spread device sync commands and drive the draft guard with EVENT_DRAFT and the timeline
* chore(desktop): pin pi-host workspace-v7.1.0
* feat(app-library): trust the published Cortana add-on release key
* test(desktop): give the device sync harness a writable home
* chore(deps): adopt the published Control Plane packages (sdk 3.1.0, contracts 3.1.0, runtime-sdk 1.24.0)
* feat(desktop): install the Cortana add-on from the App Library
* feat(desktop): name the machine and hand the Pi host its Cortana token on stdin
* feat(desktop): install, supervise and remove the Cortana add-on from the desktop host
* feat(desktop): read Pi lead and child sessions in Dev from the Pi host
* test(certification): drive the gate runner's command line from its tests
* docs(certification): add the workspace scene benchmark to the live rows, drop the retired replica test
* feat(dev-view): consume decision-resolution v1.1 and resolve session starts on the Control API
* docs(certification): record the offline rehearsal of the final gate lane
* test(certification): refuse a test row that ran no test
* test(certification): one evidence map and offline lane for the final adea gates
* test(web): find appearance row triggers by label now that names carry the choice
* feat(web): open Octy's lead and child sessions in Dev as a read-only view
* fix(ci): sync draft guard permissions and readiness checks
* build(deps): update app-framework to 0.24.1
* test(e2e): one RuntimeSession across Agent view and Dev view
* style(docs): format the content-replica prune doc edits
* feat(app-library): trust the Cortana add-on release key and pin its contract versions
* feat(workspace-ui): review Cortana memory proposals in Threads while the add-on is active
* feat(app-library): record Cortana as an opt-in App Library add-on and add its Adea-side contract
* feat(sim): forward the workspace scene channel to the hosted engine
* chore(deps): lock the published Control Plane 7.0.2 packages (rgp 1.16.1, sdk 3.0.1)
* refactor(db)!: drop remote_host, the cloud location and the exchange credentials with guarded migration 0076
* refactor(db)!: remove the legacy content-replica substrate
* chore(device-sync): keep settings helpers module-private
* chore(device-sync): pin the 7.0.2 Control Plane packages and use the api-client package
* feat(desktop): ask the primary device to approve a new machine for sync
* feat: add the Device sync settings panel
* feat(desktop): sync a folder across devices end to end encrypted
* feat(api-client): add the encrypted device-sync client
* feat(web): add signed encrypted device-sync routes
* test(dev-view): judge terminal liveness on a test-owned clock and wait on conditions
* test(web): read the opt-in fixture's outcome from JUnit, not console titles
* test(desktop): seed the publication-witness pages in one durable write
* test(evidence): serve the wrong-root identity check from this repository, not the network
* test(desktop): drop the checks on the retired Windows shortcut workflow
* feat(virtual): message Octy from the map, style the selected area, and feed the scene to Agent Sim
* test(virtual): prove Virtual and Agent view stay in sync and set the scene budget
* feat(virtual): draw Agent view's workspace as a spatial map in Virtual view
* feat(workspace-ui): decide a lead's governed effect from the Lead thread in Threads
* docs(evidence): credit the late-key row fix for the empty-body flake
* docs(evidence): note the machine picker and the fixed empty-body flake
* feat(workspace-ui): choose the machine that runs Octy from Threads, and say when it is offline
* docs(evidence): record Agent view qualification for #1383 and #1824
* fix(workspace-ui): load the relay session only when Threads reads it, and open Workspace connections
* test(e2e): cover Threads with real lead turns, a failed read and an empty conversation
* feat(workspace-ui): say in Threads when this browser waits on the main machine for history
* test(e2e): run the Home and lead readiness journeys in CI, and automate before-key and revoke no-fallback
* chore(ci): retire completed Windows shortcut task workflow
* chore(toolchain): pair Code Foundry 1.53.11 with cache contracts
* fix(renovate): advance first-party dependency range floors
* test(scripts): cover the inherited native lease checks and their refusals
* feat(relay): the workspace owner approves or denies a lead's governed effect from web or mobile
* fix(relay): bound only the queue wait with the relay intent lifetime
* feat(relay): queue a lead turn for an offline machine; keep queued answers across a reload
* fix(workspace-ui): say which machine a turn is bound to on a machine mismatch
* docs: name Node 24.22.2 as the pinned runtime
* chore(deps): bump Node 24.22.2, Java 21.0.13 and vite-plus 1.4.0
* refactor(db)!: stop exporting and restoring execution attempts
* fix(api-client): keep the relay encryption key sealed in browser storage
* test(desktop): re-pin the acceptance shell source after the relay approval queue
* style(workspace-ui): format thread-panel.tsx with oxfmt 0.75
* test(relay): carry the request kind through the approval queue and commands
* refactor(relay): keep the approval queue and commands generic over request kinds
* Answer members' relay session requests in the app instead of a native box
* test(types): measure the device lead profile pin in the coverage lane
* feat(desktop): pin pi-host workspace-v7.0.2 and load it from adea.dev releases
* refactor!: select only the member's machines and drop the remote host probe
* refactor!: remove the self-hosted server pane and remote host registration
* feat(cli): revoke an approved relay session with adea sessions revoke
* test(desktop): reland native acceptance credential isolation (#1664)
* fix(workspace-ui): show a sealed body that opens after its row rendered
* feat(relay): choose the machine that runs Octy; offline queue and presence
* chore(deps): hold toolchain pins and remap the Lucide music icons
* style: apply oxfmt 0.75 formatting
* chore(deps): update @adea-ai/contracts and @adea-ai/sdk to 3.0.0
* chore(deps): update external non-major dependencies
* chore(deps): adopt UI 0.149.5 with the Lucide and Solid cascade
* chore(ci): retire completed native registrar qualification lane (#1877)
* fix(workspace-ui): open sealed history as soon as the relay is approved
* Revert #1664 and its knip follow-up: acceptance pins break on current main
* chore(lint): keep the native acceptance guards exported for the generated entry
* test(db): hold the sealed body fixture contract in the unit lane
* fix(auth): update Better Auth dependency (#1681)
* perf(ci): run the Start host lane as one required job
* fix(sim): run the allowlist operator against workspace sources
* test(cli): read adea update releases from the R2 feed
* chore: pin Bun references to 1.4.4 (#1876)
* test(db): bind each export test seal to its own message and one workspace
* fix(cli): give adea update's release trust the R2 feed and the 2026b key
* fix(ui): size the approval count badge with the published --text-2xs step
* build(deps): pin app-framework 0.24.0 from c8c0113
* test(db): seal the paged conversation's bodies
* Merge Pi Durable octy stack (cc14ac98) keeping its shas
* docs(evidence): refresh the M18 evidence map for today's Pi work
* chore: retire obsolete CI and operations scaffolding (#1848)
* chore(dev-view): keep chat terminal style types and a fixture constant module-private
* chore(cli): stop exporting update constants and the manifest check that only update.ts uses
* feat(pi): say when this machine can't run the lead's profile
* test(web): prove authorized export and end-to-end residency (M18.02.2)
* feat: migrate placeholder leads to the device Octy pin and prune the placeholder
* feat: pin the workspace lead to the built-in device Octy profile
* feat(conversations): load a conversation's newest messages first and page older history
* chore(lint): run knip in the lint step and clear what it finds
* feat(install): install releases from adea.dev instead of GitHub Releases
* docs(cli): guide running Octy headless on a VPS, and pin that enrollment sends no secret
* feat(cli): add adea update through the signed release policy
* feat(relay): announce a content key rotation once its wraps are kept
* feat(relay): approve another of the member's machines into the keyring
* feat: stream Pi lead-turn events to Agent view and gate the desktop on pi-host readiness (#1853)
* test(e2e): scroll to the approval in the 320px chat canvas before checking it
* perf(ci): run E2E in four duration-balanced shards (#1874)
* feat(sim): point production at the Agent Sim frame and add the allowlist workflow (#1855)
* Pin the device Pi host to workspace-v7.0.0 (#1862)
* ci: move to Code Foundry 1.53.10 (#1863)
* chore(deps): update @adea-ai/app-framework to 0.23.1 (#1861)
* feat(cli): run the Pi host on the Bun a packaged adea ships (#1860)
* feat: stream Pi lead-turn events to Agent view and gate the desktop on pi-host readiness (#1853)
* feat(release): publish, qualify and install the adea CLI artifact (#1841)
* feat(content): refuse plaintext chat bodies on the server (#1858)
* chore(deps): update app framework to 0.23.0 (#1857)
* refactor!: drop the Cloudflare harness from model execution targets (#1856)
* fix(marketplace): follow the Control Plane installation cursor in catalog reads (#1847)
* ci: update Code Foundry to 1.53.9 (#1852)
* feat(content): seal every chat body and search on the reader's device (#1821)
* chore!: remove the stale Neon endpoint guard (#1850)
* feat(sim): serve the frame Worker's authority over a Service Binding (#1851)
* feat(web): Agent view, Threads sidebar and Dev session Terminal/Chat flip (#1815)
* chore(deps): update app framework to 0.22.1 (#1849)
* feat(cli): build the adea CLI artifact for the host platform (#1836)
* refactor!: keep provider keys on the machine and remove the hosted lead-management and key vault paths (#1838)
* refactor(sim): prune the legacy in-process Agent Sim loader and pack guard (#1833)
* ci: update Code Foundry to 1.53.7 (#1846)
* refactor!: remove the job-outbound path and drop its dead tables (#1845)
* feat(cli): add adea service install and uninstall (#1835)
* feat(app-core): map the Agent view model to a Virtual view scene graph (#1842)
* chore(renovate): prioritise vulnerability fixes and stop workflow-file updates (#1843)
* chore: clean up stale runtime fixtures and build documentation (#1827)
* refactor!: remove the unused Postgres task-submission and command relay (#1839)
* feat(cli): add the headless adea CLI with serve, status, login and workspace pairing (#1832)
* ci: update Code Foundry to 1.53.6 (#1837)
* docs(decisions): record remote execution reuse under local-first Pi (#1568) (#1828)
* perf(ci): rebalance E2E shards from 13 recent hosted runs (#1830)
* fix(desktop): build the Windows extractor for a baseline CPU (#1826)
* feat(desktop)!: run pi-host 6.1.0 with only the relay and this machine's key (#1822)
* docs: prune unreferenced historical acceptance reports (#1820)
* fix(ci): derive qualification cache identity from toolchain manifests (#1819)
* refactor(relay)!: remove the hosted lead paths; read a channel's recent lead turns (#1818)
* feat(desktop): version dev and daily releases from Release Please (#1817)
* feat(content): seal Octy's prompt, answer and child conclusions end to end (#1814)
* feat(relay): drive every lead call and child job on the main machine (#1813)
* chore: remove dead exports, unused dependencies and an orphaned barrel (#1812)
* feat(relay): attested lead turns, machine model connections and session content keys (#1811)
* feat(relay): let a browser or phone drive a lead turn on its machine (#1806)
* feat(relay): let the primary device approve browser and phone sessions (#1805)
* feat(relay): give the device Pi host its relay keys and sign the first sender keyring (#1804)
* fix(deploy): align Wrangler with declarative Durable Object exports (#1803)
* chore(deps): update app-framework to 0.21.9 (#1799)
* chore(auth): prepare production Worker credential cutover (#1802)
* feat(desktop): pin the device Pi host to workspace-v2.0.0 (#1801)
* feat(relay): carry sealed end-to-end envelopes and the sender keyring to the machine (#1798)
* fix(renovate): isolate workflow updates from package batches (#1797)

## [0.112.0](https://github.com/adea-ai/adea/compare/v0.111.0...v0.112.0) (2026-10-30)


### Features

* **desktop:** keep Pi provider keys and model connections on this machine ([#1787](https://github.com/adea-ai/adea/issues/1787)) ([051b9ab](https://github.com/adea-ai/adea/commit/051b9ab1729efaa478413b8f07b32920567689ac))
* **desktop:** pin the device Pi host to workspace-v1.134.0 ([#1791](https://github.com/adea-ai/adea/issues/1791)) ([618ed90](https://github.com/adea-ai/adea/commit/618ed90f9d09a60078b95189af26cdb809a95247))
* **desktop:** run this machine's own durable Pi agent ([#1784](https://github.com/adea-ai/adea/issues/1784)) ([d68cf7d](https://github.com/adea-ai/adea/commit/d68cf7dd20539cff542eb3431bc205648e29f711))
* **desktop:** stage the pinned device Pi host into the app ([#1786](https://github.com/adea-ai/adea/issues/1786)) ([96bd6e3](https://github.com/adea-ai/adea/commit/96bd6e3406e67465a6a0f61bdf98071e3929e2df))
* **pi:** relay lead calls to the user's own machine ([#1783](https://github.com/adea-ai/adea/issues/1783)) ([da26828](https://github.com/adea-ai/adea/commit/da26828eb618a1a819133cdac2f34f57ea2beb2b))
* **pi:** trust a paired machine's Pi host by its signing key ([#1781](https://github.com/adea-ai/adea/issues/1781)) ([13f7dc6](https://github.com/adea-ai/adea/commit/13f7dc6c55133dd75cb34b0b425876f6a4ad47b8))
* **sim:** allow the exact packaged desktop parent origin ([#1777](https://github.com/adea-ai/adea/issues/1777)) ([1cdffb6](https://github.com/adea-ai/adea/commit/1cdffb66f17829a78926ded140bd4662764d40a3))
* **web:** add isolated Sim rehearsal app Worker mode ([#1778](https://github.com/adea-ai/adea/issues/1778)) ([5f8426d](https://github.com/adea-ai/adea/commit/5f8426d6823521d1fd49bb248761f32abf42d88f))
* **web:** cancel one lead child job from the lead surface ([#1794](https://github.com/adea-ai/adea/issues/1794)) ([282d632](https://github.com/adea-ai/adea/commit/282d632a30bbe55bdf93be1f90769e46dda5cd2c))


### Bug Fixes

* align hosted Sim rehearsal database topology ([#1772](https://github.com/adea-ai/adea/issues/1772)) ([27932d1](https://github.com/adea-ai/adea/commit/27932d1b0a872ea7bbdff43e3845b0e21a3ff525))
* **deps:** update dependency postgres to v4 ([#1745](https://github.com/adea-ai/adea/issues/1745)) ([efca752](https://github.com/adea-ai/adea/commit/efca75200e3529aa99a025eeefa7569f301a2137))
* **release:** grant the framework assets workflow actions: write ([#1775](https://github.com/adea-ai/adea/issues/1775)) ([646b7f9](https://github.com/adea-ai/adea/commit/646b7f997f158844bd4658ccebb6d8cdf2a04cfe))
* **sim:** verify rehearsal database roles and fixture bytes ([#1779](https://github.com/adea-ai/adea/issues/1779)) ([51b02f4](https://github.com/adea-ai/adea/commit/51b02f4ce63be36fb3a51d55224200f15ca67e65))
* **web:** bind isolated preview auth and Sim origins ([#1776](https://github.com/adea-ai/adea/issues/1776)) ([c487cea](https://github.com/adea-ai/adea/commit/c487cea44e801f6133f31b65f8d3eb3a8c7fa46e))
* **web:** send no credential to the hosted Pi Control Plane ([#1789](https://github.com/adea-ai/adea/issues/1789)) ([79715c2](https://github.com/adea-ai/adea/commit/79715c23288800af25f39d10ddc1cc9f119d0de2))


### Tests

* **workspace-ui:** prove a blocked lead never blocks a direct session ([#1792](https://github.com/adea-ai/adea/issues/1792)) ([0bc3155](https://github.com/adea-ai/adea/commit/0bc3155bc92f8f8be63e250c25df919da56c1640))


### CI

* **visual:** shard the workspace pixel suite across three containers ([#1780](https://github.com/adea-ai/adea/issues/1780)) ([d2f870a](https://github.com/adea-ai/adea/commit/d2f870aa94fd16817145a577950348c9d3898acc))
* **web:** build the Start host once and overlap the disconnect fixture ([#1793](https://github.com/adea-ai/adea/issues/1793)) ([a201eee](https://github.com/adea-ai/adea/commit/a201eee9feb1af319a2a2e3aae186ba016633d1c))


### Maintenance

* **deps:** update app-framework to 0.21.2 ([#1774](https://github.com/adea-ai/adea/issues/1774)) ([07c1776](https://github.com/adea-ai/adea/commit/07c1776c29149409328f4f3526e98f7563df71ff))
* **desktop:** use framework loopback and proof checks in the channel authority ([#1788](https://github.com/adea-ai/adea/issues/1788)) ([a8f2b71](https://github.com/adea-ai/adea/commit/a8f2b71cc7d17cf6c72dacff251588da2e92e1d3))
* prune retired settings links and Tauri-era leftovers ([#1795](https://github.com/adea-ai/adea/issues/1795)) ([d9e1cef](https://github.com/adea-ai/adea/commit/d9e1cef63366cc6635c9780dd9b62343ac9ec6f7))
* **web:** use ui's shared Tailwind source plugin ([#1785](https://github.com/adea-ai/adea/issues/1785)) ([85c42c4](https://github.com/adea-ai/adea/commit/85c42c4efe83bbeaf140400afb6570bcfe662090))

## [0.111.0](https://github.com/adea-ai/adea/compare/v0.110.0...v0.111.0) (2026-10-30)


### Features

* **db:** select retention periods for general release ([#1221](https://github.com/adea-ai/adea/issues/1221)) ([#1766](https://github.com/adea-ai/adea/issues/1766)) ([30291e6](https://github.com/adea-ai/adea/commit/30291e620bd1ec34aaaa2afeeb4a2745c6489e16))
* **web:** current execution scope reader for the hosted Control Plane ([#1768](https://github.com/adea-ai/adea/issues/1768)) ([12eac9f](https://github.com/adea-ai/adea/commit/12eac9f7eddfebd376e3bd641fa1205ec51a43ed))
* **web:** route Pi Durable surfaces to CONTROL_PLANE_PI_ORIGIN ([#1771](https://github.com/adea-ai/adea/issues/1771)) ([2e88b71](https://github.com/adea-ai/adea/commit/2e88b71bf82272d763308ae84ab16cc0885fe910))


### Bug Fixes

* bound streamed desktop control request bodies ([#1749](https://github.com/adea-ai/adea/issues/1749)) ([ec08220](https://github.com/adea-ai/adea/commit/ec0822094ea8907e415adc446a882540894d8151))
* cancel aborted node request body reads ([#1748](https://github.com/adea-ai/adea/issues/1748)) ([91f9344](https://github.com/adea-ai/adea/commit/91f934494e6e53cd0a39e690e90b2bda35894b7c))
* **ci:** forward validated variables to Cloudflare preview build ([#1765](https://github.com/adea-ai/adea/issues/1765)) ([8306ceb](https://github.com/adea-ai/adea/commit/8306ceb9edbed7937fb35cf53537946d2fb22856))
* enforce native content scope and revision boundaries ([#1753](https://github.com/adea-ai/adea/issues/1753)) ([6833be2](https://github.com/adea-ai/adea/commit/6833be25d6050b5455bdcf1175c5f093849b7cdb))
* guard review policy on draft pull requests ([#1755](https://github.com/adea-ai/adea/issues/1755)) ([4d38594](https://github.com/adea-ai/adea/commit/4d385947bca218776737cf79eb452faa7cd05725))
* preserve mixed and empty runtime import selections ([#1750](https://github.com/adea-ai/adea/issues/1750)) ([e64862a](https://github.com/adea-ai/adea/commit/e64862a83cfbd766b07298ba6cba3f66dab4aa39))
* refuse interrupted replica uploads before storage ([#1751](https://github.com/adea-ai/adea/issues/1751)) ([66a16e0](https://github.com/adea-ai/adea/commit/66a16e037217f723ff92d454e1aeae64c9ca2430))
* refuse unsafe native content key rotation ([#1754](https://github.com/adea-ai/adea/issues/1754)) ([c66c1ce](https://github.com/adea-ai/adea/commit/c66c1ce08ad5c9c877c3cff2dca68e6ee27bdb88))
* validate replay frames before updating stream cursors ([#1746](https://github.com/adea-ai/adea/issues/1746)) ([e7f9f4f](https://github.com/adea-ai/adea/commit/e7f9f4ff6aa0e1e65822af40469a912037af7f81))
* **web:** handle interrupted portable imports ([#1752](https://github.com/adea-ai/adea/issues/1752)) ([5ee984c](https://github.com/adea-ai/adea/commit/5ee984c5c03187b423141524d4e6b44b121ef230))
* **workspaces:** fence invitation acceptance against archive ([#1742](https://github.com/adea-ai/adea/issues/1742)) ([7e5ffef](https://github.com/adea-ai/adea/commit/7e5ffefc803c634eb929888d1f1c068ad5654b23))


### Documentation

* update production factory proof toolchain ([#1756](https://github.com/adea-ai/adea/issues/1756)) ([093d497](https://github.com/adea-ai/adea/commit/093d497a144df5bb79d00c647f7a9eac1a4c9a59))


### Tests

* cover restored layouts and native update offers ([#1747](https://github.com/adea-ai/adea/issues/1747)) ([05f4431](https://github.com/adea-ai/adea/commit/05f443105b0b032984799bf95c40dad17532620e))
* **db:** prove persona, saved messages and direct sessions work while lead setup is blocked (CP [#931](https://github.com/adea-ai/adea/issues/931)) ([#1767](https://github.com/adea-ai/adea/issues/1767)) ([da73f67](https://github.com/adea-ai/adea/commit/da73f6727b29f3e3add7d631b75fe9a92e0e0396))


### CI

* **release:** run the shared framework release schedule on app-framework 0.20.0 ([#1763](https://github.com/adea-ai/adea/issues/1763)) ([3daeb26](https://github.com/adea-ai/adea/commit/3daeb26fae10050e7829fc3b79fcf3f59a8ee0c2))


### Maintenance

* **deps:** keep the app-framework pins on one release ([#1762](https://github.com/adea-ai/adea/issues/1762)) ([c99523d](https://github.com/adea-ai/adea/commit/c99523df94b813e2a294f40b25a4a3b315f34f79))
* **deps:** pin the framework to v0.17.1 ([#1760](https://github.com/adea-ai/adea/issues/1760)) ([e1f1986](https://github.com/adea-ai/adea/commit/e1f198610bc60a1d40ead0eb17bda8a20939a546))
* **desktop:** pin app-framework v0.16.4 and qualify upgrades ([#1757](https://github.com/adea-ai/adea/issues/1757)) ([8a8ca3a](https://github.com/adea-ai/adea/commit/8a8ca3a2c075ecffd99d635ba35b2ff04491499f))
* **desktop:** pin app-framework v0.16.6 ([#1758](https://github.com/adea-ai/adea/issues/1758)) ([d6dbc34](https://github.com/adea-ai/adea/commit/d6dbc34838faa38ffdf4a543df375267665df6b8))
* **desktop:** use shared window options ([#1705](https://github.com/adea-ai/adea/issues/1705)) ([776dd4d](https://github.com/adea-ai/adea/commit/776dd4dfddf1fb23f00198dc5043089f5b6804f0))
* migrate classic compiler API consumers ([#1744](https://github.com/adea-ai/adea/issues/1744)) ([9ca0946](https://github.com/adea-ai/adea/commit/9ca09461626f65a2d8e4bb6749a1a04c7d35073a))
* remove parked Dependabot configuration ([#1759](https://github.com/adea-ai/adea/issues/1759)) ([d0f2e6b](https://github.com/adea-ai/adea/commit/d0f2e6bfaa6ce0735a395f9bfa617bcdddb210a5))
* **test:** use the shared Solid test transform from ui 0.148.0 ([#1770](https://github.com/adea-ai/adea/issues/1770)) ([dadc037](https://github.com/adea-ai/adea/commit/dadc03754b2582e75b70f441d7db78c1edec3089))
* update bun type definitions ([#1741](https://github.com/adea-ai/adea/issues/1741)) ([88086a6](https://github.com/adea-ai/adea/commit/88086a60f570af9e138a3b9e786339cf24749ef8))
* use the framework updater, toolchain identity and release steps ([#1769](https://github.com/adea-ai/adea/issues/1769)) ([d0e2598](https://github.com/adea-ai/adea/commit/d0e259811fca483aae223718fc10ba978b627679))
* **web:** render the workspace frame with the framework ApplicationShell ([#1761](https://github.com/adea-ai/adea/issues/1761)) ([8454d5f](https://github.com/adea-ai/adea/commit/8454d5f781519fbbb389d2f0beba1712f25ba98e))

## [0.110.0](https://github.com/adea-ai/adea/compare/v0.109.0...v0.110.0) (2026-10-29)


### Features

* **desktop:** move updates and releases onto the shared app framework ([#1734](https://github.com/adea-ai/adea/issues/1734)) ([aa3c5c2](https://github.com/adea-ai/adea/commit/aa3c5c274f24bae16ffe8f11470df5a2d2f2e4e7))


### Bug Fixes

* **ci:** scan main release commits with CodeQL ([#1726](https://github.com/adea-ai/adea/issues/1726)) ([2a0a007](https://github.com/adea-ai/adea/commit/2a0a007c893c8707e8e3d3be3b2bbcf85d29bb10))
* **ci:** sync release workspace lock versions ([#1723](https://github.com/adea-ai/adea/issues/1723)) ([731ca31](https://github.com/adea-ai/adea/commit/731ca31e7f603cabb1e7b0cc76f8a84e63f4e628))
* **desktop:** make CEF the packaged default renderer ([#1735](https://github.com/adea-ai/adea/issues/1735)) ([51af6ea](https://github.com/adea-ai/adea/commit/51af6eaa7b006be057b76502ad76e16ad1d7104d))
* handle large release API responses ([#1728](https://github.com/adea-ai/adea/issues/1728)) ([c2baad4](https://github.com/adea-ai/adea/commit/c2baad4b106ac19c1adbd4673bd2e12d092f6000))
* serialize artifact retrieval with revocation ([#1739](https://github.com/adea-ai/adea/issues/1739)) ([8ffc5dd](https://github.com/adea-ai/adea/commit/8ffc5dd57a8683bf10d212ea9c3d6f7f40f6654b))


### Tests

* order management effect snapshots deterministically ([#1724](https://github.com/adea-ai/adea/issues/1724)) ([0ce9c6f](https://github.com/adea-ai/adea/commit/0ce9c6f4475f236b1cda77241de65e08006d5160))


### CI

* time Windows installer preparation phases ([#1718](https://github.com/adea-ai/adea/issues/1718)) ([2f7db4c](https://github.com/adea-ai/adea/commit/2f7db4cc8f4456ff7e471d9f1393ab256431702e))


### Maintenance

* **ci:** pin Code Foundry 1.51.1 and preserve Adea release policy ([#1738](https://github.com/adea-ai/adea/issues/1738)) ([6c7b594](https://github.com/adea-ai/adea/commit/6c7b594279d1aa7f5ecf6435012e1fe490104160))
* **deps:** pin app-framework v0.15.2 ([#1736](https://github.com/adea-ai/adea/issues/1736)) ([d53ca15](https://github.com/adea-ai/adea/commit/d53ca152e72001a0c93117ef212e28541679f6c5))
* **deps:** pin app-framework v0.15.4 ([#1737](https://github.com/adea-ai/adea/issues/1737)) ([762c5ac](https://github.com/adea-ai/adea/commit/762c5aca2000cd298b257c54b8b71a3bdbd71eb6))
* **desktop:** serve the client through the shared framework ([#1729](https://github.com/adea-ai/adea/issues/1729)) ([7c4466c](https://github.com/adea-ai/adea/commit/7c4466c5d6ace911df74e84456eb6be2c65ac0e8))
* **desktop:** use the shared framework's update version ordering ([#1730](https://github.com/adea-ai/adea/issues/1730)) ([a19772a](https://github.com/adea-ai/adea/commit/a19772a5ab4ebb2b95cac1bff3ed6db168ef0c5d))
* sync Code Foundry and preserve release qualification ([#1725](https://github.com/adea-ai/adea/issues/1725)) ([f904d27](https://github.com/adea-ai/adea/commit/f904d2791a1f6d01eec9ed512b9a40295c45e85e))
* **web:** adopt the framework's settings, account menu, about and update views ([#1732](https://github.com/adea-ai/adea/issues/1732)) ([c2237fe](https://github.com/adea-ai/adea/commit/c2237fef9c68dc0167eb2db1452a553272e9793f))
* **web:** use the framework's shared Help Center ([#1731](https://github.com/adea-ai/adea/issues/1731)) ([ab88d0a](https://github.com/adea-ai/adea/commit/ab88d0a24cb0107601fb5e4ca0b34efc518c2ea5))

## [0.109.0](https://github.com/adea-ai/adea/compare/v0.108.0...v0.109.0) (2026-10-28)


### Features

* **release:** add terminal installers for adea.dev ([#1719](https://github.com/adea-ai/adea/issues/1719)) ([3ac0b77](https://github.com/adea-ai/adea/commit/3ac0b77afa5fb21a992514b6161813ddf7c44fc6))


### Bug Fixes

* **ci:** bound paired Hutch resolver for Linux preflight ([#1717](https://github.com/adea-ai/adea/issues/1717)) ([4268dff](https://github.com/adea-ai/adea/commit/4268dff8c6399cd8b5c08e6a7f4e598059769889))
* prevent unauthorized artifact evidence probes ([5e81fcc](https://github.com/adea-ai/adea/commit/5e81fcc98416ff51230b9430b1c262625ced0468))


### CI

* qualify Windows extractor changes in release lane ([#1720](https://github.com/adea-ai/adea/issues/1720)) ([3eae75b](https://github.com/adea-ai/adea/commit/3eae75bc31400935675ff3ce6be7621e554168bf))

## [0.108.0](https://github.com/adea-ai/adea/compare/v0.107.0...v0.108.0) (2026-10-28)


### Features

* compose hosted sim app launch authority ([#1678](https://github.com/adea-ai/adea/issues/1678)) ([2ba2113](https://github.com/adea-ai/adea/commit/2ba21137d1c4ee44879fe65b3afe975c5bbac347))
* **desktop:** retain read-only remote child sessions ([#1706](https://github.com/adea-ai/adea/issues/1706)) ([5be5d1e](https://github.com/adea-ai/adea/commit/5be5d1e97c03cf49ce5bf68958d50ead41fc9c16))
* **dev-view:** show file tree folders in the accent colour ([#1702](https://github.com/adea-ai/adea/issues/1702)) ([955154e](https://github.com/adea-ai/adea/commit/955154eaaa6f227b8fc2db1258d3641edc3d9990))
* **groups:** retain explicit addressed requests ([#1685](https://github.com/adea-ai/adea/issues/1685)) ([79dce50](https://github.com/adea-ai/adea/commit/79dce5070b2a5902075d40be4942e1e60f54c7db))
* prepare isolated hosted sim worker ([#1677](https://github.com/adea-ai/adea/issues/1677)) ([43088ba](https://github.com/adea-ai/adea/commit/43088ba2873128e2a08d9fc4022338ddcc147d02))


### Bug Fixes

* **auth:** update Better Auth dependency ([#1681](https://github.com/adea-ai/adea/issues/1681)) ([c3aafd5](https://github.com/adea-ai/adea/commit/c3aafd5264332bbe6c46848269ffcd0f7058afaf))
* bound Windows Electrobun shortcut creation ([#1700](https://github.com/adea-ai/adea/issues/1700)) ([0145065](https://github.com/adea-ai/adea/commit/0145065b1e9ef371310045cf9ac7324a00178e1e))
* **chat:** bound inconsistent child observation pages ([#1674](https://github.com/adea-ai/adea/issues/1674)) ([fdba767](https://github.com/adea-ai/adea/commit/fdba7673adabf01d767cbd18a04912c29538e028))
* **ci:** resolve visual lane diffs in shallow checkouts ([#1713](https://github.com/adea-ai/adea/issues/1713)) ([e3cdd81](https://github.com/adea-ai/adea/commit/e3cdd81853d54f1bc2791f746511cb5e1475fdbc))
* **data:** isolate model readiness caches by client ([#1683](https://github.com/adea-ai/adea/issues/1683)) ([38d44d1](https://github.com/adea-ai/adea/commit/38d44d1a549d470803a5c693f65dde7e3c3ffbfd))
* **desktop:** keep the canonical Darwin vault backend ([#1703](https://github.com/adea-ai/adea/issues/1703)) ([6155d18](https://github.com/adea-ai/adea/commit/6155d18941acbb14d9099bc2a33a50ee9683a068))
* **evidence:** reject malformed JUnit receipts ([#1684](https://github.com/adea-ai/adea/issues/1684)) ([915f07d](https://github.com/adea-ai/adea/commit/915f07de31c2d8f493487f5773eea09eb85a7afc))
* **evidence:** validate JUnit suite counters ([#1697](https://github.com/adea-ai/adea/issues/1697)) ([946d045](https://github.com/adea-ai/adea/commit/946d045d369fb4b155cc44ec9fabb485efe793b5))
* **groups:** preserve addressed-turn replay ordering ([#1682](https://github.com/adea-ai/adea/issues/1682)) ([7a55b47](https://github.com/adea-ai/adea/commit/7a55b475f9388748042baf46a2837f85b7a89e5c))
* **installer:** reap Windows worker after native renderer proof ([#1708](https://github.com/adea-ai/adea/issues/1708)) ([bfb8b32](https://github.com/adea-ai/adea/commit/bfb8b327857eff7ca3f59e33331bf5dfe10e77a2))
* **updater:** guard channels before release-policy restoration ([#1660](https://github.com/adea-ai/adea/issues/1660)) ([8e027a7](https://github.com/adea-ai/adea/commit/8e027a79f3c81aedfd65e32dafc55ad1555c1766))
* **updates:** label pre-release channel Daily ([#1711](https://github.com/adea-ai/adea/issues/1711)) ([f40bd88](https://github.com/adea-ai/adea/commit/f40bd88bcacc2cbf94bb6a4dc9a383437f3d0054))
* **workspace:** adopt verified tooltip lifecycle fix ([#1707](https://github.com/adea-ai/adea/issues/1707)) ([56121e1](https://github.com/adea-ai/adea/commit/56121e14370733a04dfd4283331b06f765fd0a89))


### Performance

* **ci:** rebalance E2E shards from hosted timings ([#1709](https://github.com/adea-ai/adea/issues/1709)) ([1353c2e](https://github.com/adea-ai/adea/commit/1353c2e66894298ca9b6f1ce7cd0a6e1cda7fd54))


### Tests

* **auth:** require lifecycle assertions in Worker receipt ([#1676](https://github.com/adea-ai/adea/issues/1676)) ([3402a94](https://github.com/adea-ai/adea/commit/3402a94b8932ec20ac13c75546e1ba104d534c59))
* classify rejected renderer probe headers ([#1692](https://github.com/adea-ai/adea/issues/1692)) ([0753988](https://github.com/adea-ai/adea/commit/0753988bbceb9a558c0300197128fcf2a4b54414))
* count completed Windows installer shortcuts ([#1689](https://github.com/adea-ai/adea/issues/1689)) ([0a6565f](https://github.com/adea-ai/adea/commit/0a6565f0a43e9523e955bc1240ba275f1809efea))
* **db:** confine populated migration rehearsal target ([#1675](https://github.com/adea-ai/adea/issues/1675)) ([0076ecf](https://github.com/adea-ai/adea/commit/0076ecf66e8a800083260e636c731471014d6860))
* **db:** cover stale task export final proof ([#1680](https://github.com/adea-ai/adea/issues/1680)) ([02f9475](https://github.com/adea-ai/adea/commit/02f9475dcd5a57b1171f729b8e18e76d64276444))
* **desktop:** allow quota boundary test headroom ([#1699](https://github.com/adea-ai/adea/issues/1699)) ([ad41f23](https://github.com/adea-ai/adea/commit/ad41f2380c8f1beaa8262b1fdd98c8a4d14582a3))
* **desktop:** isolate native registrar event qualification ([#1658](https://github.com/adea-ai/adea/issues/1658)) ([00c0ce7](https://github.com/adea-ai/adea/commit/00c0ce7b51321fa043ec3c79de02b211406458f4))
* observe stalled installer child without logging paths ([#1694](https://github.com/adea-ai/adea/issues/1694)) ([843f44d](https://github.com/adea-ai/adea/commit/843f44decf207c18d24004e17cac83748766d86a))
* **sim:** qualify delayed saves and bounded launch diagnostics ([#1704](https://github.com/adea-ai/adea/issues/1704)) ([1738110](https://github.com/adea-ai/adea/commit/173811093ee50f9fedb5b21d91df58d5ebecfc0b))
* **sim:** validate Wrangler deployment config ([#1698](https://github.com/adea-ai/adea/issues/1698)) ([5fc9d56](https://github.com/adea-ai/adea/commit/5fc9d5679ec50c1deb9966a335d5006c0fb454b9))


### CI

* overlap coverage with independent unit tests ([#1690](https://github.com/adea-ai/adea/issues/1690)) ([5491da4](https://github.com/adea-ai/adea/commit/5491da4813ebd1ebdb68158ce010de77d02b31f5))
* qualify isolated integration shards ([#1695](https://github.com/adea-ai/adea/issues/1695)) ([669b759](https://github.com/adea-ai/adea/commit/669b759e2fd0a407c962e0dcaa0772513cb0cb37))
* run release installers in parallel ([#1693](https://github.com/adea-ai/adea/issues/1693)) ([c11e17b](https://github.com/adea-ai/adea/commit/c11e17bc7e52e6bac842d0c4aa7478701b81ae62))
* use pinned browser environment for e2e ([#1688](https://github.com/adea-ai/adea/issues/1688)) ([d05937e](https://github.com/adea-ai/adea/commit/d05937e6fd2fd577dfffb0ff2209ff71110a71c7))

## [0.107.0](https://github.com/adea-ai/adea/compare/v0.106.0...v0.107.0) (2026-10-27)


### Features

* **auth:** add optional Resend email transport ([#1667](https://github.com/adea-ai/adea/issues/1667)) ([6a7d360](https://github.com/adea-ai/adea/commit/6a7d360cfdf38b05fd1a8336ddca013698f1f35e))
* **db:** add provenance-gated migration snapshot bundles ([#1673](https://github.com/adea-ai/adea/issues/1673)) ([65ebfc7](https://github.com/adea-ai/adea/commit/65ebfc7b67ae509dd31218962f7657bbfdd158ee))


### Bug Fixes

* **auth:** classify Resend delivery failures safely ([#1671](https://github.com/adea-ai/adea/issues/1671)) ([a5ec941](https://github.com/adea-ai/adea/commit/a5ec941f78c6bbdfa8aede486fef4faf2656933b))
* **auth:** retain Resend settings across deployments ([#1668](https://github.com/adea-ai/adea/issues/1668)) ([ed8c2a0](https://github.com/adea-ai/adea/commit/ed8c2a0f85cba2c1e30a7ef8261da3586b4f14fa))
* **auth:** use supported worker redirect mode ([#1672](https://github.com/adea-ai/adea/issues/1672)) ([9820eed](https://github.com/adea-ai/adea/commit/9820eedcd57d04835cb2483062b67ad414ce6f78))
* **sim:** withhold flattened model assets ([#1665](https://github.com/adea-ai/adea/issues/1665)) ([5e7ced1](https://github.com/adea-ai/adea/commit/5e7ced1544717326b716d0b20e775fb4c2db4200))


### Documentation

* **evidence:** map [#1225](https://github.com/adea-ai/adea/issues/1225) requirements and A01-A40 to release evidence ([#1670](https://github.com/adea-ai/adea/issues/1670)) ([15f6621](https://github.com/adea-ai/adea/commit/15f6621bc1b1a7a1b3e81d8b52ed3289aae76fac))


### Tests

* **db:** exercise management handler durable claims ([#1669](https://github.com/adea-ai/adea/issues/1669)) ([6192250](https://github.com/adea-ai/adea/commit/61922500d3d2fb469a019fdea2490d49619c2f0f))
* **sim:** qualify procedural fixture and prefix reads ([#1666](https://github.com/adea-ai/adea/issues/1666)) ([2d735cd](https://github.com/adea-ai/adea/commit/2d735cd49b62726ef914f192b71570a5db12741b))

## [0.106.0](https://github.com/adea-ai/adea/compare/v0.105.0...v0.106.0) (2026-10-26)


### Features

* **desktop:** launch as guest with optional account sign-in ([af67af3](https://github.com/adea-ai/adea/commit/af67af3a8c3f5d9c1275b1287bb00166b0f5724b))
* **pi:** pair message provenance with canonical product evidence ([#1651](https://github.com/adea-ai/adea/issues/1651)) ([b74e1a3](https://github.com/adea-ai/adea/commit/b74e1a39659767e140624223284b09dc7a7e15bc))


### Bug Fixes

* **desktop:** forward native acceptance partitions with pinned SDK ([#1656](https://github.com/adea-ai/adea/issues/1656)) ([8207640](https://github.com/adea-ai/adea/commit/820764035dbb4121eca2f2f0ec4276c36820116e))


### Performance

* **desktop:** derive attachment authentication subkey per operation ([#1661](https://github.com/adea-ai/adea/issues/1661)) ([3126a70](https://github.com/adea-ai/adea/commit/3126a70c09581c7a86e1d6ccea66f1bac4aef037))

## [0.105.0](https://github.com/adea-ai/adea/compare/v0.104.0...v0.105.0) (2026-10-26)


### Features

* **pi:** attest canonical lead message input provenance ([#1649](https://github.com/adea-ai/adea/issues/1649)) ([e3a2fe5](https://github.com/adea-ai/adea/commit/e3a2fe59075333b585470bb39a4185561898c0dc))
* **web:** consume verified Pi child historical references ([#1640](https://github.com/adea-ai/adea/issues/1640)) ([e5e5b03](https://github.com/adea-ai/adea/commit/e5e5b0340602fce99c56ebb1191835abd7385fd6))


### Bug Fixes

* **auth:** add safe verification email resend control ([#1647](https://github.com/adea-ai/adea/issues/1647)) ([230722b](https://github.com/adea-ai/adea/commit/230722b6e12a2b40d3f48f57ddf88c5f73679939))
* **auth:** clarify verification next step ([#1645](https://github.com/adea-ai/adea/issues/1645)) ([3fe649e](https://github.com/adea-ai/adea/commit/3fe649e68f1dad006a2152a91ea7f023e2303bba))
* **auth:** log bounded email delivery failure codes ([#1646](https://github.com/adea-ai/adea/issues/1646)) ([703b3e0](https://github.com/adea-ai/adea/commit/703b3e02c6d4967ba0cb2dd0a9207cac376c8730))
* **deps:** update dependency @adea-ai/ui to v0.146.10 ([#1653](https://github.com/adea-ai/adea/issues/1653)) ([8062698](https://github.com/adea-ai/adea/commit/80626984ae0112fd881212530bbb228cc89d2660))
* **desktop:** canonicalize watcher fixture roots ([#1643](https://github.com/adea-ai/adea/issues/1643)) ([3fc6bfc](https://github.com/adea-ai/adea/commit/3fc6bfc09a3d7750e44e0abc3a5f9274bd2f51e6))
* **pi:** reject fenced source authority projections ([#1652](https://github.com/adea-ai/adea/issues/1652)) ([4273041](https://github.com/adea-ai/adea/commit/4273041475ffc8c9f6d884e784fedcea890357ab))
* **web:** replace the old HQ favicon with the theme-following Octy icon ([#1636](https://github.com/adea-ai/adea/issues/1636)) ([d40fb44](https://github.com/adea-ai/adea/commit/d40fb447a708fed84d03ea50a2cb12e2257aff3e))


### Documentation

* **acceptance:** reconcile installed evidence with merged PR head ([#1648](https://github.com/adea-ai/adea/issues/1648)) ([46cf5a6](https://github.com/adea-ai/adea/commit/46cf5a663974c8c7cdf8b18b56e44ce15c18e9ff))
* **acceptance:** record current Railway lifecycle gates ([#1644](https://github.com/adea-ai/adea/issues/1644)) ([fbed548](https://github.com/adea-ai/adea/commit/fbed548047b19cc63a11ebae9a99ee1d032097cc))
* **groups:** qualify canonical grant acceptance for [#1178](https://github.com/adea-ai/adea/issues/1178) ([#1650](https://github.com/adea-ai/adea/issues/1650)) ([683f16c](https://github.com/adea-ai/adea/commit/683f16cb805374720b0c81a9024be3d5f327db43))


### Tests

* **desktop:** prove native watcher readiness and target events ([#1654](https://github.com/adea-ai/adea/issues/1654)) ([48e53a9](https://github.com/adea-ai/adea/commit/48e53a94e7c3f88bd6703dff41b698ed23cdaa21))
* **e2e:** refresh reviewed Darwin visual baselines ([#1641](https://github.com/adea-ai/adea/issues/1641)) ([b67d072](https://github.com/adea-ai/adea/commit/b67d072c73615c3b075b9b44b8c973b98dc72ff2))
* **evidence:** bound exact-base CLI fixture ([#1655](https://github.com/adea-ai/adea/issues/1655)) ([5a57cd6](https://github.com/adea-ai/adea/commit/5a57cd6b4f728694bcadbc9a9717e68a787979af))
* **pi:** qualify joined same-owner historical reader ([#1642](https://github.com/adea-ai/adea/issues/1642)) ([0454158](https://github.com/adea-ai/adea/commit/0454158191cc26be727fc475aad5d77213752fd8))

## [0.104.0](https://github.com/adea-ai/adea/compare/v0.103.0...v0.104.0) (2026-10-25)


### Features

* **evidence:** add exact-candidate certification qualification ([#1550](https://github.com/adea-ai/adea/issues/1550)) ([6ae374d](https://github.com/adea-ai/adea/commit/6ae374de95c2ca3b76e8ca8e6c776d365ffb6924))
* **lead:** add optional child runtime target reads ([#1630](https://github.com/adea-ai/adea/issues/1630)) ([e5a1d62](https://github.com/adea-ai/adea/commit/e5a1d62e49bbb572575529f7fdfe1de6ea73ac8b))
* **pi:** qualify forward SDK journeys on owned database leases ([#1633](https://github.com/adea-ai/adea/issues/1633)) ([3ad7026](https://github.com/adea-ai/adea/commit/3ad7026adca9e4313cb5e1e76db5b368bbfb8660))
* **web:** rename the product Worker to octy-web and keep legacy desktop builds working ([#1616](https://github.com/adea-ai/adea/issues/1616)) ([35d4d8a](https://github.com/adea-ai/adea/commit/35d4d8a9bd9fde1f158659970c55549219289b94))


### Bug Fixes

* **deps:** update adea-ai design system ([#1609](https://github.com/adea-ai/adea/issues/1609)) ([46bde53](https://github.com/adea-ai/adea/commit/46bde53cbe5e6492a2a2d1883601a159fc0b6fda))
* **deps:** update dependency @adea-ai/ui to v0.146.8 ([#1625](https://github.com/adea-ai/adea/issues/1625)) ([eca2b73](https://github.com/adea-ai/adea/commit/eca2b73836161c6373cd8ca19d4940547feec44f))
* harden notification titles and refresh legacy fixture dependency ([#1623](https://github.com/adea-ai/adea/issues/1623)) ([56a28b6](https://github.com/adea-ai/adea/commit/56a28b6583ea11e1af1e121e6dcf5bac9f39c919))
* **release:** size the DMG filesystem from logical payload bytes ([#1626](https://github.com/adea-ai/adea/issues/1626)) ([6763ccf](https://github.com/adea-ai/adea/commit/6763ccf29ec0176537ef79b1daadc30309792155))
* **scripts:** normalize direct reuse lease paths ([#1627](https://github.com/adea-ai/adea/issues/1627)) ([2bc8cf4](https://github.com/adea-ai/adea/commit/2bc8cf4ef8ad24bd0922c4c2e3290b05f0e2a672))
* **ui:** preserve desktop workspace selector at enlarged text ([#1634](https://github.com/adea-ai/adea/issues/1634)) ([906606e](https://github.com/adea-ai/adea/commit/906606e53d33f62f7d3fd7bb07143df5114bd2dc))
* **web:** declare the live octy.ink Custom Domain so the strict production deploy can proceed ([#1617](https://github.com/adea-ai/adea/issues/1617)) ([a4dce16](https://github.com/adea-ai/adea/commit/a4dce16f667106f20bc02bf34a8b6fefda646117))
* **web:** keep mobile toolbar controls inside viewport ([#1631](https://github.com/adea-ai/adea/issues/1631)) ([f2f7836](https://github.com/adea-ai/adea/commit/f2f7836f35b47b89a8f25f42a031ac26dee0e18c))
* **web:** keep sign-in submit values and release pending on failure ([#1622](https://github.com/adea-ai/adea/issues/1622)) ([24c7c84](https://github.com/adea-ai/adea/commit/24c7c8486251cf08eaaf908b5a1fb0f8d6507ebd))
* **web:** pin cf 1.0.0-beta.20 and deploy on ubuntu-24.04 so the strict deploy passes ([#1619](https://github.com/adea-ai/adea/issues/1619)) ([16d1ed0](https://github.com/adea-ai/adea/commit/16d1ed0394ca96510ee4df77cb8a4f765e30b682))
* **web:** reconcile octy-web strict deploy (Preview URLs setting, cf 1.0.0-beta.14 route normalization) ([#1618](https://github.com/adea-ai/adea/issues/1618)) ([2f3bfcd](https://github.com/adea-ai/adea/commit/2f3bfcdea202b135ad94dea535e4a9f646567f51))
* **web:** reflow toolbar controls with enlarged text ([#1632](https://github.com/adea-ai/adea/issues/1632)) ([6609813](https://github.com/adea-ai/adea/commit/66098138d8de2e633690a923d48a7f937538d04e))


### Documentation

* **evidence:** hosted cross-run cache reuse, leak scan and consumer inventory ([#1565](https://github.com/adea-ai/adea/issues/1565)) ([#1620](https://github.com/adea-ai/adea/issues/1620)) ([e8100d3](https://github.com/adea-ai/adea/commit/e8100d32d22a5eb9fa8af7a77402f6c3af797348))
* **product:** clarify Adea and Octy positioning ([#1628](https://github.com/adea-ai/adea/issues/1628)) ([e00e5b4](https://github.com/adea-ai/adea/commit/e00e5b41342623f973dea41e4813e5a49b2994e4))
* remove the retired Agent HQ name from visible text, comments and docs ([#1615](https://github.com/adea-ai/adea/issues/1615)) ([148a4cd](https://github.com/adea-ai/adea/commit/148a4cd607e4544b0d89c6f35a1943377d158f99))


### Tests

* **cache:** qualify hosted prefix-restore keys and add an R2 binding adapter ([#1614](https://github.com/adea-ai/adea/issues/1614)) ([7af7696](https://github.com/adea-ai/adea/commit/7af76969e7c93e326b7fee03acf91c76e65dea48))
* **export:** preserve concurrent grant revocation lock ordering proof ([#1624](https://github.com/adea-ai/adea/issues/1624)) ([8742976](https://github.com/adea-ai/adea/commit/87429762ce9363e5b3fa2b05c2b40172c477e94d))
* **web:** pin the first-install boot warm against optional-view requests ([#1629](https://github.com/adea-ai/adea/issues/1629)) ([f79c0b4](https://github.com/adea-ai/adea/commit/f79c0b4f5173cd462125cf73ce0ceb15994e287f))
* **web:** settle workspace entry idle warm ([#536](https://github.com/adea-ai/adea/issues/536)) ([#1637](https://github.com/adea-ai/adea/issues/1637)) ([5a2c3be](https://github.com/adea-ai/adea/commit/5a2c3be28c97f15d57d8c592fb530f80272ac6b0))

## [0.103.0](https://github.com/adea-ai/adea/compare/v0.102.0...v0.103.0) (2026-10-24)


### Features

* **chat:** chat reuse evidence and optional ChatView onJobCancel passthrough ([#1173](https://github.com/adea-ai/adea/issues/1173)) ([#1612](https://github.com/adea-ai/adea/issues/1612)) ([30295cc](https://github.com/adea-ai/adea/commit/30295ccf79460b9f3cf4953b898499fe967ee5d6))
* **db:** add the hosted Agent Sim workspace allowlist table and store ([#1604](https://github.com/adea-ai/adea/issues/1604)) ([4f5659a](https://github.com/adea-ai/adea/commit/4f5659a7c5e9f4f84cb3c2c156a2c4b25f888d13))
* **desktop:** add the Adea app icons and a Dock icon picker ([#1603](https://github.com/adea-ai/adea/issues/1603)) ([05022ac](https://github.com/adea-ai/adea/commit/05022ac3eabeee70e9eb528a9b343196032e8da0))
* **dev-view:** cancel one observed child job from its own control ([#1173](https://github.com/adea-ai/adea/issues/1173)) ([#1611](https://github.com/adea-ai/adea/issues/1611)) ([0b97559](https://github.com/adea-ai/adea/commit/0b975591011bd8fa5515447584c650f02661cc65))
* **pi:** show retained child outcomes in mounted chat ([#1518](https://github.com/adea-ai/adea/issues/1518)) ([3a5db99](https://github.com/adea-ai/adea/commit/3a5db991b9c5a67126b830293412c028cb944357))
* **web:** add the hosted Sim R2 adapter and Worker composition ([#1606](https://github.com/adea-ai/adea/issues/1606)) ([cd7a063](https://github.com/adea-ai/adea/commit/cd7a06307c2528745cb3803acd4e1ce1d4a869d0))


### Bug Fixes

* **auth:** pin built-worker acceptance to local Docker ([#1605](https://github.com/adea-ai/adea/issues/1605)) ([1854ee1](https://github.com/adea-ai/adea/commit/1854ee161b7b690e63abcc4e77dd48ed34561746))
* **deps:** resolve workspace Zod and Undici audit findings ([#1602](https://github.com/adea-ai/adea/issues/1602)) ([1ad64b7](https://github.com/adea-ai/adea/commit/1ad64b7a82d613a4557341a6862bb12851a71e79))
* **deps:** update adea-ai design system ([#1600](https://github.com/adea-ai/adea/issues/1600)) ([bbcf054](https://github.com/adea-ai/adea/commit/bbcf0542cdc70ced9aa6863fe2a7920f1f9c6b77))
* **deps:** update adea-ai design system ([#1601](https://github.com/adea-ai/adea/issues/1601)) ([7db341d](https://github.com/adea-ai/adea/commit/7db341d592e474c673c2e2d111a6e3e45718f100))


### Tests

* **auth:** prove local workspace permission persistence ([#1608](https://github.com/adea-ai/adea/issues/1608)) ([f42ea7b](https://github.com/adea-ai/adea/commit/f42ea7b696daf04ea411c842e4dbf1e9840ee61a))
* **auth:** qualify password login and desktop session revocation ([#1607](https://github.com/adea-ai/adea/issues/1607)) ([aedbd25](https://github.com/adea-ai/adea/commit/aedbd258849c8cda9f4cf6e1aef1ea8cfd4d27a7))
* **cache:** guard the qualification lane's runner permissions and cache ([#1610](https://github.com/adea-ai/adea/issues/1610)) ([098b1c9](https://github.com/adea-ai/adea/commit/098b1c983b355ae1335ec5d22be125eafc41cea9))
* **desktop:** record installed UI acceptance and fail-closed boot ([#1522](https://github.com/adea-ai/adea/issues/1522)) ([dcd6635](https://github.com/adea-ai/adea/commit/dcd663522f2e552a59277e246d84065ef50ffd66))

## [0.102.0](https://github.com/adea-ai/adea/compare/v0.101.0...v0.102.0) (2026-10-23)


### Features

* **chat:** attach local text files in the composer ([#1595](https://github.com/adea-ai/adea/issues/1595)) ([c4258ef](https://github.com/adea-ai/adea/commit/c4258efa9eba20cd72d78e170cd1b23e420ae832))
* **chat:** offer checkpoint restore when the host marks it restorable ([#1585](https://github.com/adea-ai/adea/issues/1585)) ([f8672cf](https://github.com/adea-ai/adea/commit/f8672cf00a7ff73dea7844c809832363642a6e61))
* **chat:** queue follow-up messages while the agent is working ([#1584](https://github.com/adea-ai/adea/issues/1584)) ([fed9548](https://github.com/adea-ai/adea/commit/fed9548c5b1f7bbf319872940a0bd7de4055dbde))
* **pi:** show the lead plan's child allowance on preparation ([#1211](https://github.com/adea-ai/adea/issues/1211)) ([#1583](https://github.com/adea-ai/adea/issues/1583)) ([f882ce4](https://github.com/adea-ai/adea/commit/f882ce4f709006b897a242a1217ff97273e9af2e))
* **railway:** qualify the production source and refuse an ambiguous one ([#1559](https://github.com/adea-ai/adea/issues/1559)) ([af4c207](https://github.com/adea-ai/adea/commit/af4c20724e1052359d5903ec70c5d17add6c2657))
* **scripts:** add safe development resource reuse tooling ([#1567](https://github.com/adea-ai/adea/issues/1567)) ([#1576](https://github.com/adea-ai/adea/issues/1576)) ([65e3880](https://github.com/adea-ai/adea/commit/65e3880a11c97660ddfc42cce5024dbc6bee148a))
* **sim:** add the inert Worker entry, allowlist policy and licence backstop for hosted Agent Sim ([#1590](https://github.com/adea-ai/adea/issues/1590)) ([f689841](https://github.com/adea-ai/adea/commit/f6898419d5298326080c0065ae7ad8329833a20d))
* **workspace-ui:** wire scoped host rename and local host selection ([#188](https://github.com/adea-ai/adea/issues/188)) ([#1574](https://github.com/adea-ai/adea/issues/1574)) ([f240306](https://github.com/adea-ai/adea/commit/f240306be52540f5a4414c4c16dab1fe0d25fbf0))


### Bug Fixes

* **a11y:** do not wait for looping animations in the strict axe lane ([#1589](https://github.com/adea-ai/adea/issues/1589)) ([d17610c](https://github.com/adea-ai/adea/commit/d17610c124c07040b39151b7281dd87d0005ab91))
* **auth:** classify the local proxy transport loss in the Worker acceptance ([#1525](https://github.com/adea-ai/adea/issues/1525)) ([e609593](https://github.com/adea-ai/adea/commit/e6095935eaa9153b9acac33101e5505123e13c56))
* **auth:** use verified Railway Hyperdrive for Worker account queries ([#1582](https://github.com/adea-ai/adea/issues/1582)) ([6a8bc63](https://github.com/adea-ai/adea/commit/6a8bc634501780742ee496c74f4412693b7cfda9))
* **ci:** restore qualified Vite+ build caches ([#1581](https://github.com/adea-ai/adea/issues/1581)) ([fc8c5e3](https://github.com/adea-ai/adea/commit/fc8c5e32a26704404d32d2cd1007e89840b2c512))
* **db:** make the retention policy set total and pin the per-category policies ([#1221](https://github.com/adea-ai/adea/issues/1221)) ([#1569](https://github.com/adea-ai/adea/issues/1569)) ([039e5a3](https://github.com/adea-ai/adea/commit/039e5a3b2c93f13db30106d92bf2b716de6396a2))
* **deps:** update adea-ai design system ([#1580](https://github.com/adea-ai/adea/issues/1580)) ([b9095bb](https://github.com/adea-ai/adea/commit/b9095bb4d3683341e4a2cb2a2d65dca72f9e1d31))
* **deps:** update dependency @adea-ai/ui to v0.146.3 ([#1592](https://github.com/adea-ai/adea/issues/1592)) ([efdcd8c](https://github.com/adea-ai/adea/commit/efdcd8c62c0352c750004fea4d164257bc97582d))
* **desktop:** stop hashing every retained attachment payload on each upload ([#1596](https://github.com/adea-ai/adea/issues/1596)) ([91d86c9](https://github.com/adea-ai/adea/commit/91d86c92fd835527abc08a296634c0d13c63a3ec))
* **docker:** do not count zombie members of a killed group as a live group ([#1598](https://github.com/adea-ai/adea/issues/1598)) ([a3d9658](https://github.com/adea-ai/adea/commit/a3d96589a8e420b5f2dab3a36cb6b6165dc3f4a9))
* **nav:** give the Worktrees group label readable contrast ([#1594](https://github.com/adea-ai/adea/issues/1594)) ([1a224d1](https://github.com/adea-ai/adea/commit/1a224d16a4b6a0ed11903f2e152b25edb48f9b8a))
* **railway:** connect scoped production PostgreSQL and self-hosted account auth ([#1515](https://github.com/adea-ai/adea/issues/1515)) ([5cafbf7](https://github.com/adea-ai/adea/commit/5cafbf7a30f9be703afb92adeab80c0af02522e8))
* **readiness:** run each unit criterion's own bun test command ([#1591](https://github.com/adea-ai/adea/issues/1591)) ([a017c5e](https://github.com/adea-ai/adea/commit/a017c5e4167e25da2f3af9fb2a589424f9efc2ff))


### Documentation

* **railway:** inventory the remaining Railway migration acceptance ([#1577](https://github.com/adea-ai/adea/issues/1577)) ([30c9e98](https://github.com/adea-ai/adea/commit/30c9e989620a485df39ffb17ba61e8bfe0284768))
* **readiness:** refresh [#1224](https://github.com/adea-ai/adea/issues/1224) M18 readiness record at main fed9548c ([#1586](https://github.com/adea-ai/adea/issues/1586)) ([043425c](https://github.com/adea-ai/adea/commit/043425c5aa8d619c086b19bcf71f18e17ab78e6f))
* **web:** describe the hosted Agent Sim instead of the retired same-origin engine pack ([#1587](https://github.com/adea-ai/adea/issues/1587)) ([300e5c9](https://github.com/adea-ai/adea/commit/300e5c9a1e0be8f774e97c15c0a58ff99f4083f7))


### Tests

* **a11y:** expect the rail reorder announcement to name the app, not the row label ([#1588](https://github.com/adea-ai/adea/issues/1588)) ([f6111d3](https://github.com/adea-ai/adea/commit/f6111d3427716e50a27523e205f92e6ffb12f4d8))
* **cache:** link workspace dependencies into the disposable checkout ([#1597](https://github.com/adea-ai/adea/issues/1597)) ([619f31c](https://github.com/adea-ai/adea/commit/619f31ce9b9d9d223c1079d76b3cdf6ac8678921))
* **cache:** qualify cache correctness and reuse ([#1565](https://github.com/adea-ai/adea/issues/1565)) ([#1570](https://github.com/adea-ai/adea/issues/1570)) ([dafddac](https://github.com/adea-ai/adea/commit/dafddac5a8c3a1192e675841aa663766391c9c6f))
* **export:** qualify portable export residual residency ([#1549](https://github.com/adea-ai/adea/issues/1549)) ([70c7c71](https://github.com/adea-ai/adea/commit/70c7c7150c67eb40644dbc09c678b80b82aea45a))
* **pi-journey:** requalify the joined journey suites ([#1173](https://github.com/adea-ai/adea/issues/1173)) ([#1593](https://github.com/adea-ai/adea/issues/1593)) ([227d015](https://github.com/adea-ai/adea/commit/227d015a4cb5225f18f43f1e18c4b2706f1f1897))
* **relay:** qualify remote command and event contract ([#1551](https://github.com/adea-ai/adea/issues/1551)) ([f227351](https://github.com/adea-ai/adea/commit/f2273512dd003d8a0a2ed5b8794e51bb589637aa))


### Maintenance

* pin Bun 1.4.4 and qualify coverage output ([#1578](https://github.com/adea-ai/adea/issues/1578)) ([98dd466](https://github.com/adea-ai/adea/commit/98dd4668b8cb3b5fda5c411fd99a2e1c4aec3acc))

## [0.101.0](https://github.com/adea-ai/adea/compare/v0.100.0...v0.101.0) (2026-10-22)


### Features

* **db:** list tenant-authorized foreign-Agent candidates ([#1178](https://github.com/adea-ai/adea/issues/1178)) ([#1555](https://github.com/adea-ai/adea/issues/1555)) ([b551aae](https://github.com/adea-ai/adea/commit/b551aae62b422d6f9df928d78ee5864bd9bb0d7f))
* **types:** add the agent profile projection consumer ([#41](https://github.com/adea-ai/adea/issues/41)) ([#1572](https://github.com/adea-ai/adea/issues/1572)) ([ca819e7](https://github.com/adea-ai/adea/commit/ca819e7370a2491a0e9bba2496a0a48cec98106b))


### Bug Fixes

* **deps:** update dependency @adea-ai/ui to v0.146.0 ([#1558](https://github.com/adea-ai/adea/issues/1558)) ([d3c24c1](https://github.com/adea-ai/adea/commit/d3c24c1c1960ea04692eefae9b827de0dd9e0d0d))
* **runtime:** derive attachment quota from sealed records ([#1573](https://github.com/adea-ai/adea/issues/1573)) ([5d3f8d7](https://github.com/adea-ai/adea/commit/5d3f8d7dd5ad9d71375343a47c1e029111bbc364))
* **types:** classify an uncatalogued management operation instead of crashing ([#1176](https://github.com/adea-ai/adea/issues/1176)) ([#1575](https://github.com/adea-ai/adea/issues/1575)) ([f011ffc](https://github.com/adea-ai/adea/commit/f011ffc6928bb6ac676070e4c0cf6813a371de37))


### Tests

* **db:** hold the native session family with the comparator's field-drift cases ([#1557](https://github.com/adea-ai/adea/issues/1557)) ([f3cf912](https://github.com/adea-ai/adea/commit/f3cf912d093fbf163a107c3b197e237c81f2c2bb))

## [0.100.0](https://github.com/adea-ai/adea/compare/v0.99.0...v0.100.0) (2026-10-21)


### Features

* **acceptance:** prove the fresh-auth lifecycle recovers from a failure ([#1539](https://github.com/adea-ai/adea/issues/1539)) ([7aa4044](https://github.com/adea-ai/adea/commit/7aa4044e6d47f77afa5659a156ef9e1642b72f3a))
* **acceptance:** qualify the built desktop authorize and exchange routes on the built Worker ([#1528](https://github.com/adea-ai/adea/issues/1528)) ([9fc3082](https://github.com/adea-ai/adea/commit/9fc3082d971c9f88948731bb65c2f1dd4e6c7ebd))
* **acceptance:** qualify the Railway fresh-Postgres lane and its recovery ([#1514](https://github.com/adea-ai/adea/issues/1514)) ([129231e](https://github.com/adea-ai/adea/commit/129231ee823e794de722c341475737957e8633bd))
* **ci:** give the integration lane a resource ownership and reuse policy ([#1543](https://github.com/adea-ai/adea/issues/1543)) ([85be87e](https://github.com/adea-ai/adea/commit/85be87e3f9e9da0d5cde917c4faf37b7b364b693))
* **ci:** prove the self-hosted auth lifecycle on the disposable instance ([#1524](https://github.com/adea-ai/adea/issues/1524)) ([d55f485](https://github.com/adea-ai/adea/commit/d55f485000e294db511fd70fd412c568ca7c46fe))
* **db:** project a group's effective standing for the [#1178](https://github.com/adea-ai/adea/issues/1178) read model ([#1554](https://github.com/adea-ai/adea/issues/1554)) ([b0bd538](https://github.com/adea-ai/adea/commit/b0bd538924e522531779371fca616b11bbecd086))
* **group:** add the bounded revoke and earlier-history grant commands ([#1178](https://github.com/adea-ai/adea/issues/1178)) ([#1553](https://github.com/adea-ai/adea/issues/1553)) ([a582f5f](https://github.com/adea-ai/adea/commit/a582f5f7beee27ef32388ce2658fc3412d95dbc0))
* **remote-content:** qualify request-bound return envelopes across runtimes ([#1546](https://github.com/adea-ai/adea/issues/1546)) ([9f3280b](https://github.com/adea-ai/adea/commit/9f3280b4092c4e0429c6d02c919461f2dbe04730))
* **settings:** workspace settings cleanup ([#1540](https://github.com/adea-ai/adea/issues/1540)) ([e9c3ec6](https://github.com/adea-ai/adea/commit/e9c3ec6a3cccca297b0d243f29aa2f0f6e06ce9c))
* **types:** add runtime connection and profile execution read models ([#37](https://github.com/adea-ai/adea/issues/37)/[#41](https://github.com/adea-ai/adea/issues/41)/[#186](https://github.com/adea-ai/adea/issues/186)) ([#1544](https://github.com/adea-ai/adea/issues/1544)) ([beb62c2](https://github.com/adea-ai/adea/commit/beb62c2b0d25f057f9de3cbb681e60f365bfe433))
* **workspace:** redesign the workspace experience with a shared shell and a Projects sidebar ([#1529](https://github.com/adea-ai/adea/issues/1529)) ([9c51263](https://github.com/adea-ai/adea/commit/9c51263c365e68074061c9680b1ac2dc0ee72312))
* **workspaces:** complete the protected Home lifecycle ([#1214](https://github.com/adea-ai/adea/issues/1214), [#1175](https://github.com/adea-ai/adea/issues/1175)) ([#1547](https://github.com/adea-ai/adea/issues/1547)) ([f4bee99](https://github.com/adea-ai/adea/commit/f4bee99c7bb4d010fdb4f24f8d9eae7ac028d87e))
* **workspaces:** reorder workspaces from the workspace menu ([#1534](https://github.com/adea-ai/adea/issues/1534)) ([ee31982](https://github.com/adea-ai/adea/commit/ee31982e70406ab5de447a79603d6545ac11359f))


### Bug Fixes

* **auth:** bound the desktop exchange body by the bytes it streams ([#1519](https://github.com/adea-ai/adea/issues/1519)) ([0672a14](https://github.com/adea-ai/adea/commit/0672a14dbaa3dd602ce25d5f05b5620310476883))
* **ci:** derive the cache qualification's expectations from the build graph ([#1538](https://github.com/adea-ai/adea/issues/1538)) ([3231943](https://github.com/adea-ai/adea/commit/32319439da2ece2ddb3caf81d32a00f00fba6a20))
* **desktop:** reject a moved .obj model in the desktop payload guard ([#1520](https://github.com/adea-ai/adea/issues/1520)) ([152e979](https://github.com/adea-ai/adea/commit/152e9794e1b418a498829567a78a5be4ca2da599))
* **remote-content:** label the cross-runtime return vector as public synthetic material ([#1552](https://github.com/adea-ai/adea/issues/1552)) ([73e444f](https://github.com/adea-ai/adea/commit/73e444f59eb3526f5b18f985c2b2f1f9ae302d5a))
* **scripts:** take the disposable capture instance's own volume with it ([#1533](https://github.com/adea-ai/adea/issues/1533)) ([2663f06](https://github.com/adea-ai/adea/commit/2663f062c72c7f8e4ff364cc476f9525bc7cac61))
* **sim:** qualify the private-asset gate and refuse a key that is a path in disguise ([#1537](https://github.com/adea-ai/adea/issues/1537)) ([84f6aa6](https://github.com/adea-ai/adea/commit/84f6aa63803f55afd6683fe7d60c5aa2ede32abd))
* **tooling:** treat a released shared-cache lock as absent, not a failure ([#1521](https://github.com/adea-ai/adea/issues/1521)) ([eadf2fa](https://github.com/adea-ai/adea/commit/eadf2fa8d09ae1f8388fa7f6ad65a2203a69fc34))
* **workspaces:** recover from a reorder conflict and keep a save from being overwritten ([#1542](https://github.com/adea-ai/adea/issues/1542)) ([12a1830](https://github.com/adea-ai/adea/commit/12a1830c4115eb46503a79aa0701452ac12ec695))


### Documentation

* **build:** qualify the local cache on the real graph at the current main ([#1531](https://github.com/adea-ai/adea/issues/1531)) ([16a339b](https://github.com/adea-ai/adea/commit/16a339bb87da26e11b399ed831d2bc7721b89acd))
* **build:** record the hosted proof for the current graph ([#1532](https://github.com/adea-ai/adea/issues/1532)) ([f81b461](https://github.com/adea-ai/adea/commit/f81b46114b6ff83d04a4cd8afce14cd3ea559d61))


### Tests

* **db:** give the retention expiry test its measured deadline ([#1527](https://github.com/adea-ai/adea/issues/1527)) ([f59cd41](https://github.com/adea-ai/adea/commit/f59cd41b12f38431a3e6d48038742b0713165867))
* **db:** qualify populated migration rollback outcome ([#1219](https://github.com/adea-ai/adea/issues/1219)/[#1222](https://github.com/adea-ai/adea/issues/1222)/[#1220](https://github.com/adea-ai/adea/issues/1220)) ([#1545](https://github.com/adea-ai/adea/issues/1545)) ([f673af2](https://github.com/adea-ai/adea/commit/f673af22fea0da6ea21ca6ca70384aa3960028aa))
* **db:** qualify the [#1222](https://github.com/adea-ai/adea/issues/1222) cutover client surfaces and the [#1179](https://github.com/adea-ai/adea/issues/1179) tie-order case ([#1530](https://github.com/adea-ai/adea/issues/1530)) ([f8ede17](https://github.com/adea-ai/adea/commit/f8ede17f2748884e76ff340f684f255acd0cbab4))
* **restore:** qualify restored schema objects ([#1536](https://github.com/adea-ai/adea/issues/1536)) ([227bfe4](https://github.com/adea-ai/adea/commit/227bfe48fc5efae212a4f69f0261bd54f478e62d))
* **sim:** prove the hosted Sim launch, session and private asset path over durable storage ([#1541](https://github.com/adea-ai/adea/issues/1541)) ([1098c65](https://github.com/adea-ai/adea/commit/1098c658300beec7e49f1a2143aabd971aefbcfe))


### CI

* **database:** drop the hosted branch lane and prove CI has no vendor dependency ([#1516](https://github.com/adea-ai/adea/issues/1516)) ([cc3ff09](https://github.com/adea-ai/adea/commit/cc3ff094ffb84617de995762cf26cc70a78ebd64))
* **database:** prove the built-Worker desktop auth lane in the pull-request lane ([#1535](https://github.com/adea-ai/adea/issues/1535)) ([f8c5bdc](https://github.com/adea-ai/adea/commit/f8c5bdcf07a722a1d10b0b49b60aef9fc5762f8b))
* **database:** prove the fresh-account acceptance lane in the pull-request lane ([#1526](https://github.com/adea-ai/adea/issues/1526)) ([ecafac8](https://github.com/adea-ai/adea/commit/ecafac8c56a3bc5f4f46397e298eafe648895e80))

## [0.99.0](https://github.com/adea-ai/adea/compare/v0.98.0...v0.99.0) (2026-10-20)


### Features

* **auth:** inject server-only verification and reset delivery ([#1478](https://github.com/adea-ai/adea/issues/1478)) ([4c73a51](https://github.com/adea-ai/adea/commit/4c73a51445f480cc418a56e630bc4bc76d6c7a52))
* **sim:** compose the approved hosted Sim launch and host services ([#1517](https://github.com/adea-ai/adea/issues/1517)) ([bf8a8df](https://github.com/adea-ai/adea/commit/bf8a8dfdf6a93f8270541132d79d51257e5285ba))
* **sim:** redeem a launch code and save its session atomically ([#1494](https://github.com/adea-ai/adea/issues/1494)) ([432cf58](https://github.com/adea-ai/adea/commit/432cf58959cbb92c0ee14474ec2834ae7e431d3f))
* **sim:** validate the hosted Sim host configuration before serving ([#1485](https://github.com/adea-ai/adea/issues/1485)) ([7979073](https://github.com/adea-ai/adea/commit/79790737d427a4b7902e733dcfdef3306786370b))


### Bug Fixes

* **desktop:** isolate the packaged containment lane from the OS credential store ([#1489](https://github.com/adea-ai/adea/issues/1489)) ([6f8bb68](https://github.com/adea-ai/adea/commit/6f8bb6863f7c7890febedcd544fe1b7ec272d19e))
* **packaged:** select only the supported dev bundle and fail closed ([#1507](https://github.com/adea-ai/adea/issues/1507)) ([bd81769](https://github.com/adea-ai/adea/commit/bd817698cbecbae02e0d210752befb60589ab760))
* **web:** fail the desktop folder picker closed when the shell cannot answer ([#1493](https://github.com/adea-ai/adea/issues/1493)) ([b968e5d](https://github.com/adea-ai/adea/commit/b968e5d6d22d10cbe19fad9e0f7776359851f903))


### Documentation

* **desktop:** stable-build and fresh-install qualification checklist ([#1504](https://github.com/adea-ai/adea/issues/1504)) ([33183fd](https://github.com/adea-ai/adea/commit/33183fdbfef56c88587396baf9292eef62ba5ef4))
* **evidence:** refresh the toolchain-cache campaign with authoritative heads and receipts ([#1490](https://github.com/adea-ai/adea/issues/1490)) ([e190971](https://github.com/adea-ai/adea/commit/e1909712ee79e3565abfb299345f119800c15722))
* **guides:** prepare the Railway cutover checklist and the cost week ([#1495](https://github.com/adea-ai/adea/issues/1495)) ([7792437](https://github.com/adea-ai/adea/commit/7792437d6f55a61563b0b5f1e09bbc32c2725977))
* **pi-journey:** correct the stale child-operation claim in the 1173 README ([#1513](https://github.com/adea-ai/adea/issues/1513)) ([2ca042b](https://github.com/adea-ai/adea/commit/2ca042b9cf6ecc7e983331827f0721cf0ac1a2ee))
* **pi-journey:** record the 27-test lane on main ([#1173](https://github.com/adea-ai/adea/issues/1173)) ([#1503](https://github.com/adea-ai/adea/issues/1503)) ([d5c5ea5](https://github.com/adea-ai/adea/commit/d5c5ea5237fdb9ff5542402c105c70c0e146f091))


### Tests

* **auth:** add desktop principal lifecycle acceptance phase ([#1492](https://github.com/adea-ai/adea/issues/1492)) ([90cea96](https://github.com/adea-ai/adea/commit/90cea96122170c15fded81c3ec405fd8d8839f48))
* **build:** qualify the cross-machine transfer of the task cache ([#1499](https://github.com/adea-ai/adea/issues/1499)) ([39408e7](https://github.com/adea-ai/adea/commit/39408e7e9ba1b5640a805cb294f00cfe2fa06e77))
* cover the Add repository folder picker in a mounted browser harness ([#1501](https://github.com/adea-ai/adea/issues/1501)) ([131c03b](https://github.com/adea-ai/adea/commit/131c03baa44534a1574f71fc8e4f7527afdd49a3))
* **db:** cover the array parser registration lifecycle and the direct-write rows ([#1487](https://github.com/adea-ai/adea/issues/1487)) ([fda29dd](https://github.com/adea-ai/adea/commit/fda29dd50b09f984f08b5c2294618a7c70702674))
* **desktop:** compose the folder picker and App Library selection rules ([#1496](https://github.com/adea-ai/adea/issues/1496)) ([29ee34d](https://github.com/adea-ai/adea/commit/29ee34d8d3e4747d85851d96a01ffb5d3affae37))
* **desktop:** cover auth store callback integration ([#1491](https://github.com/adea-ai/adea/issues/1491)) ([3af8253](https://github.com/adea-ai/adea/commit/3af8253666ac5f28d30b98333b56228e62907532))
* **desktop:** cover auth store service override ([#1502](https://github.com/adea-ai/adea/issues/1502)) ([f973a50](https://github.com/adea-ai/adea/commit/f973a50dc3cf2b42e7b0cdb7f9016271f4bbe0bc))
* **desktop:** prepare a packaged native auth probe ([#1497](https://github.com/adea-ai/adea/issues/1497)) ([761de99](https://github.com/adea-ai/adea/commit/761de998247011cda3eb07421c73b5a9dc9442d3))
* **desktop:** qualify the packaged bundle's scheme and build target ([#1486](https://github.com/adea-ai/adea/issues/1486)) ([4505c88](https://github.com/adea-ai/adea/commit/4505c88473e1d29b4df67497c6561974d05378df))
* **fresh-install:** cover lead model pane and folder picker fallback ([#1506](https://github.com/adea-ai/adea/issues/1506)) ([4238a9c](https://github.com/adea-ai/adea/commit/4238a9c1fa7a4a0cdedc310df93c9941bf52b571))
* **packaged:** cover the lane wrapper's fail-closed execution path ([#1509](https://github.com/adea-ai/adea/issues/1509)) ([0ddb551](https://github.com/adea-ai/adea/commit/0ddb551271ce858af27811579ad2eb90a745c707))
* **pi-journey:** make the manual-scan stage deterministic ([#1500](https://github.com/adea-ai/adea/issues/1500)) ([52548ed](https://github.com/adea-ai/adea/commit/52548ed07a57de01257d5a98a094cd5ae326af8f))
* **sim:** pin fail-closed hosted Sim entitlement and production default ([#1505](https://github.com/adea-ai/adea/issues/1505)) ([83c413d](https://github.com/adea-ai/adea/commit/83c413d0f710d97620ec03120665ac92de8b8225))
* **sim:** pin per-request fan-out of hosted Sim asset reads ([#1508](https://github.com/adea-ai/adea/issues/1508)) ([e5693d5](https://github.com/adea-ai/adea/commit/e5693d5e33a77d2e1a8bb511a0994fba1a189321))


### Maintenance

* **build:** add the opt-in shared R2 task-cache transport contract ([#1488](https://github.com/adea-ai/adea/issues/1488)) ([5759c7a](https://github.com/adea-ai/adea/commit/5759c7adb55a88c800ffd96dca529ea6f0e155b6))

## [0.98.0](https://github.com/adea-ai/adea/compare/v0.97.0...v0.98.0) (2026-10-19)


### Features

* **auth:** add explicit Better Auth schema initialization ([#1477](https://github.com/adea-ai/adea/issues/1477)) ([4832507](https://github.com/adea-ai/adea/commit/4832507c2f7b83b8048a81cfff5bad3dbefb0be3))
* **auth:** self-host the Better Auth boundary ([#1466](https://github.com/adea-ai/adea/issues/1466)) ([c32221e](https://github.com/adea-ai/adea/commit/c32221e4a6eced7e7dbd9e9e58b380ca3396d7a5))
* **chat:** consume the merged Chat canvas contracts ([#1383](https://github.com/adea-ai/adea/issues/1383), [#1173](https://github.com/adea-ai/adea/issues/1173), [#1177](https://github.com/adea-ai/adea/issues/1177)) ([#1460](https://github.com/adea-ai/adea/issues/1460)) ([323c090](https://github.com/adea-ai/adea/commit/323c0902c1e3c0196f35cfc90f7e056bd3f1c922))
* **desktop-auth:** store auth vault entries in OS credential store ([#1475](https://github.com/adea-ai/adea/issues/1475)) ([44f5960](https://github.com/adea-ai/adea/commit/44f596069947a157b0effb77cdb318539d4067c7))
* **desktop:** receive packaged adea auth callbacks ([#1474](https://github.com/adea-ai/adea/issues/1474)) ([3b9b108](https://github.com/adea-ai/adea/commit/3b9b108c86ed73e5294a33f728609b118fd8a1fb))
* **runtime:** add native session inventory source ([#1414](https://github.com/adea-ai/adea/issues/1414)) ([9b7bf54](https://github.com/adea-ai/adea/commit/9b7bf54daa5f0e6127a57dda3a5084e83d668f04))


### Bug Fixes

* **ci:** clean integration resources after partial startup and interruption ([#1469](https://github.com/adea-ai/adea/issues/1469)) ([0704d09](https://github.com/adea-ai/adea/commit/0704d09c7aff032bdc4cc70923c83c4861a00d05))
* **db:** preserve archived group revocation through cutover ([#1472](https://github.com/adea-ai/adea/issues/1472)) ([697de84](https://github.com/adea-ai/adea/commit/697de84563a461a39abbb19608e754f87ffae061))
* **db:** qualify direct vs pooled PostgreSQL connections ([#1465](https://github.com/adea-ai/adea/issues/1465)) ([5207191](https://github.com/adea-ai/adea/commit/52071913442a47810dd1092c6cc65dde3669b6b9))
* **deps:** update dependency @adea-ai/ui to v0.142.4 ([#1473](https://github.com/adea-ai/adea/issues/1473)) ([290c2e6](https://github.com/adea-ai/adea/commit/290c2e6062808bb1b8cdc5c460bb09beb30ab84b))
* **web:** enable incoming event stream cancellation ([#1464](https://github.com/adea-ai/adea/issues/1464)) ([0a21100](https://github.com/adea-ai/adea/commit/0a21100a8887c945e91c7dfa9fbeb55708443c18))


### Performance

* **web:** avoid SSR for unsupported root script requests ([#1462](https://github.com/adea-ai/adea/issues/1462)) ([f046c56](https://github.com/adea-ai/adea/commit/f046c563696d18339641b3f3d05693868763d71e))


### Documentation

* define fresh PostgreSQL acceptance gates ([#1468](https://github.com/adea-ai/adea/issues/1468)) ([8ad6d27](https://github.com/adea-ai/adea/commit/8ad6d276c90c8df9fae3d1f679ef9e125a80aee2))


### Tests

* **auth:** add isolated fresh-account acceptance harness ([#1470](https://github.com/adea-ai/adea/issues/1470)) ([6d06b0d](https://github.com/adea-ai/adea/commit/6d06b0d428457fa2f3d3a649f9cb0eb0055a7750))
* **db:** overlap independent hidden-publication fixture preparation ([#1471](https://github.com/adea-ai/adea/issues/1471)) ([a1043fe](https://github.com/adea-ai/adea/commit/a1043fe82d1b66b1f648fea035648ce935979f1f))
* **db:** prove the text[] array type registration for a discovery-free client ([#1481](https://github.com/adea-ai/adea/issues/1481)) ([c92f162](https://github.com/adea-ai/adea/commit/c92f162566e8c1396e6cfbdb0abbec29062147cd))
* **pi-journey:** repin joined journey to CP 69e6e746 ([#1480](https://github.com/adea-ai/adea/issues/1480)) ([8152fa3](https://github.com/adea-ai/adea/commit/8152fa33f1bcc6a28240ae3202a422939db11811))


### Maintenance

* **build:** share a local Vite+ task cache across clean worktrees ([#1479](https://github.com/adea-ai/adea/issues/1479)) ([91e2918](https://github.com/adea-ai/adea/commit/91e2918e6cfe8cdfb6f05a53d198a553d79eaf76))
* **deps:** bump @adea-ai/sdk to 1.20.0 and requalify the lead child allowance boundary ([#1211](https://github.com/adea-ai/adea/issues/1211)) ([#1467](https://github.com/adea-ai/adea/issues/1467)) ([c573344](https://github.com/adea-ai/adea/commit/c57334422b3b295b6c8935601d22d37bfabebb30))

## [0.97.0](https://github.com/adea-ai/adea/compare/v0.96.0...v0.97.0) (2026-10-18)


### Features

* **workspace-ui:** mount the self-hosted pane in Workspace Details ([#188](https://github.com/adea-ai/adea/issues/188)) ([#1461](https://github.com/adea-ai/adea/issues/1461)) ([3db98b2](https://github.com/adea-ai/adea/commit/3db98b2b5b96190776f28bb99b4f4366ec5abf00))

## [0.96.0](https://github.com/adea-ai/adea/compare/v0.95.0...v0.96.0) (2026-10-18)

### Release scope and known limitations

The desktop package no longer includes the private Agent Sim payload. Fresh installations
start with Chat and Dev; additional views are opt-in through the App Library.
Production hosted Sim remains unavailable until entitlement checks, durable launch/session
storage, and the authorized private host are configured. The included runtime contracts
do not mean that every native producer or Chat consumer is wired end to end.


### Features

* **chat:** redesign the chat canvas on the shared AI Elements foundation ([#1385](https://github.com/adea-ai/adea/issues/1385)) ([b23ddb1](https://github.com/adea-ai/adea/commit/b23ddb1d217537b20480291005f8549e17d55be0))
* **lead:** expose paginated child observations ([#1173](https://github.com/adea-ai/adea/issues/1173)) ([#1446](https://github.com/adea-ai/adea/issues/1446)) ([a2a7a7a](https://github.com/adea-ai/adea/commit/a2a7a7a4cfd03737a3c96e16fdb1ed11b5578576))
* **runtime:** add authorized generation-fenced follow-up queue ([#1406](https://github.com/adea-ai/adea/issues/1406)) ([eb980ce](https://github.com/adea-ai/adea/commit/eb980ce2049e72788de879e1802926e2934265c9))
* **runtime:** add bounded structured activity contracts (refs [#1394](https://github.com/adea-ai/adea/issues/1394)) ([#1405](https://github.com/adea-ai/adea/issues/1405)) ([2e5e5f7](https://github.com/adea-ai/adea/commit/2e5e5f7d937b2139921fffb8dedd511bfe852f5c))
* **runtime:** add fenced conversation checkpoint restore contracts ([#1403](https://github.com/adea-ai/adea/issues/1403)) ([7ab29b8](https://github.com/adea-ai/adea/commit/7ab29b88eb2a8046ebcb095f6f9c3e3943fb5eae))
* **runtime:** add scoped local chat attachments ([#1407](https://github.com/adea-ai/adea/issues/1407)) ([205b33c](https://github.com/adea-ai/adea/commit/205b33c4f9015b10c1f801fb0194a88eaadf172d))
* **runtime:** authorized transcript history and production prompt text ([#1402](https://github.com/adea-ai/adea/issues/1402)) ([b9c89d9](https://github.com/adea-ai/adea/commit/b9c89d9cc7042ddd5d9723a48f6c20d1f881bc40))
* **runtime:** define structured questions and correlated approval outcomes ([#1398](https://github.com/adea-ai/adea/issues/1398)) ([65a3025](https://github.com/adea-ai/adea/commit/65a30256d922a904e777abb5ca99b284283214ec))
* **runtime:** validate context and token usage observations ([#1397](https://github.com/adea-ai/adea/issues/1397)) ([987a487](https://github.com/adea-ai/adea/commit/987a48722f8a92e1e6353de5389ea18270749d37))
* **runtime:** validate tool and subagent call observations (refs [#1387](https://github.com/adea-ai/adea/issues/1387)) ([#1399](https://github.com/adea-ai/adea/issues/1399)) ([7ca6514](https://github.com/adea-ai/adea/commit/7ca6514ec830835ff8cbb2b45b163c64db1433e6))
* **sim-bridge:** carry serialized characters, navigation and acknowledged saves ([#1450](https://github.com/adea-ai/adea/issues/1450)) ([2e49312](https://github.com/adea-ai/adea/commit/2e49312d7839ba9ddb82892c72937cf0be5281fc))
* **sim:** wire hosted surfaces and remove desktop payload ([#1448](https://github.com/adea-ai/adea/issues/1448)) ([40716fc](https://github.com/adea-ai/adea/commit/40716fcf9fd14ec775684a6b27ea8f251e86629d))


### Bug Fixes

* **deps:** preserve classic TypeScript compiler API alias ([#1453](https://github.com/adea-ai/adea/issues/1453)) ([4c416eb](https://github.com/adea-ai/adea/commit/4c416eb9c7028167b6a1876923561a018002fbee))
* **deps:** qualify Control Plane consumer upgrades ([#1452](https://github.com/adea-ai/adea/issues/1452)) ([b98e1a5](https://github.com/adea-ai/adea/commit/b98e1a53aca93462d290d38a7ecca2791e4c1f1d))
* **runtime:** bound the full interaction event in the complete decoder (refs [#1395](https://github.com/adea-ai/adea/issues/1395)) ([#1435](https://github.com/adea-ai/adea/issues/1435)) ([cd5b165](https://github.com/adea-ai/adea/commit/cd5b165677a00eb902812db182d6207ca1da6d43))
* **runtime:** integrate event contracts and strict follow-up queue ([#1417](https://github.com/adea-ai/adea/issues/1417)) ([345036e](https://github.com/adea-ai/adea/commit/345036ef0622b37def95b10cc55ee4e563c72786))
* **runtime:** validate assistant message identity and supersession ([#1401](https://github.com/adea-ai/adea/issues/1401)) ([287303f](https://github.com/adea-ai/adea/commit/287303f13dfea2731b94b5af6936f9a8b9492b49))
* **tooling:** fingerprint runtime executables behind launchers ([#1451](https://github.com/adea-ai/adea/issues/1451)) ([df72ac0](https://github.com/adea-ai/adea/commit/df72ac097ed21870898531666792ac29f96a3caf))


### Performance

* **web:** back off idle workspace event stream polling ([#1443](https://github.com/adea-ai/adea/issues/1443)) ([5a74c9a](https://github.com/adea-ai/adea/commit/5a74c9aae7ab4ed85a0668e9a8f0207c5cbf5f62))
* **web:** suspend hidden streams and bound secret reads ([#1449](https://github.com/adea-ai/adea/issues/1449)) ([68ebfe0](https://github.com/adea-ai/adea/commit/68ebfe0d80d42bb72c3e25548e1ababfbc74283f))


### Documentation

* record toolchain cache proofs and remaining rollout gaps ([#1454](https://github.com/adea-ai/adea/issues/1454)) ([5c20ff2](https://github.com/adea-ai/adea/commit/5c20ff27f3eb74f44033ebcfc34927791b2e1c88))


### Tests

* cover script command boundaries and failure paths ([#1456](https://github.com/adea-ai/adea/issues/1456)) ([750e5c1](https://github.com/adea-ai/adea/commit/750e5c1f90d9f626a7b34340695a0fc2a179c926))
* **db:** cover durable data policies and snapshot boundaries ([#1457](https://github.com/adea-ai/adea/issues/1457)) ([62fe0a7](https://github.com/adea-ai/adea/commit/62fe0a7b98ddd049f6e9efea6dd07d63d6624e81))
* **db:** verify persistence reference and deletion contracts ([#1455](https://github.com/adea-ai/adea/issues/1455)) ([bec39d2](https://github.com/adea-ai/adea/commit/bec39d24a683124912e708388092508a9ff9d37e))
* qualify tooling and pure boundary failure contracts ([#1458](https://github.com/adea-ai/adea/issues/1458)) ([8204b57](https://github.com/adea-ai/adea/commit/8204b573aed709be8352bd11845cc9c389550776))
* **web:** settle the Agent customization scrollport before pinning the backdrop offset ([#1445](https://github.com/adea-ai/adea/issues/1445)) ([230df82](https://github.com/adea-ai/adea/commit/230df82acf1da8e36079b05c45369cb05662eb11))


### Maintenance

* **tooling:** check Adea libraries with Bun ([#1447](https://github.com/adea-ai/adea/issues/1447)) ([e894daa](https://github.com/adea-ai/adea/commit/e894daab877446c4fda63c088b13c06b3770804c))

## [0.95.0](https://github.com/adea-ai/adea/compare/v0.94.0...v0.95.0) (2026-10-17)


### Features

* **chat:** target-aware handoff controls and return-to-user model ([#1177](https://github.com/adea-ai/adea/issues/1177)) ([#1418](https://github.com/adea-ai/adea/issues/1418)) ([b056e4e](https://github.com/adea-ai/adea/commit/b056e4ea16c597b3ccc551e82b3c738f56670266))
* **ci:** add opt-in Vite+ cache proof lane ([#1425](https://github.com/adea-ai/adea/issues/1425)) ([780ef75](https://github.com/adea-ai/adea/commit/780ef75fa1c717daf238d363e57c26a28f960f84))
* **groups:** issue group grants on the server from qualified selections ([#1178](https://github.com/adea-ai/adea/issues/1178)) ([#1423](https://github.com/adea-ai/adea/issues/1423)) ([8363ebb](https://github.com/adea-ai/adea/commit/8363ebbd82106cd097de3ae47a560ba358575605))
* **spatial:** hosted Agent Sim bridge schema and launch contract ([#1430](https://github.com/adea-ai/adea/issues/1430)) ([aa8ee1c](https://github.com/adea-ai/adea/commit/aa8ee1c057ad4b660e16e7f41d96c3fc04b53146))
* **spatial:** hosted Agent Sim launch issuer and session exchange behind ports ([#1436](https://github.com/adea-ai/adea/issues/1436)) ([3099d9f](https://github.com/adea-ai/adea/commit/3099d9f4e4a8e45238c9bdcac693b06be6e9af07))
* **workspace-ui:** hosted Agent Sim frame controller and component, origin injected ([#1437](https://github.com/adea-ai/adea/issues/1437)) ([6882ddc](https://github.com/adea-ai/adea/commit/6882ddcdf79496c75fb4b1acad41b9150a4fc7f2))


### Bug Fixes

* **db:** quarantine ambiguous legacy group audiences ([#1415](https://github.com/adea-ai/adea/issues/1415)) ([aa2d092](https://github.com/adea-ai/adea/commit/aa2d092fd2ab2e6ffa5490b26c5c3b159218215e))
* **deps:** update adea-ai design system ([#1424](https://github.com/adea-ai/adea/issues/1424)) ([1071810](https://github.com/adea-ai/adea/commit/1071810c78502413fc286b93a8606e96df16043f))
* **desktop:** retire the installer's retained payload tar for the running build ([#1382](https://github.com/adea-ai/adea/issues/1382)) ([4d7cdc3](https://github.com/adea-ai/adea/commit/4d7cdc3b562084fda2960aba9849f86094ed9717))
* **web:** keep the workspace frame mounted while a view's queries settle ([#1427](https://github.com/adea-ai/adea/issues/1427)) ([21f1129](https://github.com/adea-ai/adea/commit/21f1129f9f4338113e536b2f4b07b11869c98719))


### Performance

* **db:** bind each group history map as one JSON parameter ([#1440](https://github.com/adea-ai/adea/issues/1440)) ([0dce039](https://github.com/adea-ai/adea/commit/0dce039ed3013a4a827d8787118d9ed0708bbc58))
* **db:** share the relational schema config across createDatabase calls ([#1432](https://github.com/adea-ai/adea/issues/1432)) ([65133d3](https://github.com/adea-ai/adea/commit/65133d3a0d8ad99cfe4c482ac65158106b357358))


### Documentation

* record the Vite+ cutover as landed and drop the stale Turbo remote-cache note ([#1441](https://github.com/adea-ai/adea/issues/1441)) ([f688c4d](https://github.com/adea-ai/adea/commit/f688c4da28952a76b0bde5b1747bc2ef207e681a))


### Tests

* compile .tsx with the Solid DOM transform in bun test ([#1434](https://github.com/adea-ai/adea/issues/1434)) ([0643d20](https://github.com/adea-ai/adea/commit/0643d20e3d6846d65b52c404b1b158748964b6aa))
* **data:** compile .tsx with the Solid transform in the data unit lane ([#1438](https://github.com/adea-ai/adea/issues/1438)) ([b4d39c8](https://github.com/adea-ai/adea/commit/b4d39c8caf308f0e5f4c955bc7de60685fac8ba7))


### CI

* **preview:** report an unavailable preview as its own outcome ([#1431](https://github.com/adea-ai/adea/issues/1431)) ([878939b](https://github.com/adea-ai/adea/commit/878939b14f4a5293e9da3e1a3bb9b22946baf111))
* **review-policy:** give pull_request_target and pull_request_review separate cancellation groups ([#1439](https://github.com/adea-ai/adea/issues/1439)) ([8e0e52f](https://github.com/adea-ai/adea/commit/8e0e52f6e4950e6120659a0271529aa5c443e0e2))


### Maintenance

* **tooling:** replace Turborepo with Vite+ task orchestration ([#1433](https://github.com/adea-ai/adea/issues/1433)) ([959da6d](https://github.com/adea-ai/adea/commit/959da6d7b577e3c3d298ac407e7499f600946fe5))

## [0.94.0](https://github.com/adea-ai/adea/compare/v0.93.0...v0.94.0) (2026-10-16)


### Features

* **models:** readiness reasons for lead turns and the stored default for new direct conversations ([#1422](https://github.com/adea-ai/adea/issues/1422)) ([f0e98ce](https://github.com/adea-ai/adea/commit/f0e98ce6019fd2bbc9907aa78eda0328bfe1ed45))
* **runtime:** clarify connection discovery signals ([#1412](https://github.com/adea-ai/adea/issues/1412)) ([0c83661](https://github.com/adea-ai/adea/commit/0c836616e9c93ac338f2a84bd81e716431bd9df6))
* **workspace-ui:** group audience and participation dialogs ([#1178](https://github.com/adea-ai/adea/issues/1178) UI slice) ([#1421](https://github.com/adea-ai/adea/issues/1421)) ([66da9ee](https://github.com/adea-ai/adea/commit/66da9eee84670d8838be7bda9bf5580cf6233b7c))


### Bug Fixes

* **deps:** update adea-ai design system ([#1416](https://github.com/adea-ai/adea/issues/1416)) ([a680123](https://github.com/adea-ai/adea/commit/a680123993f6d37597fb5600ad56955bba2b9dd0))


### Tests

* **db:** guard workspace deletion against retention evidence ([#1413](https://github.com/adea-ai/adea/issues/1413)) ([632776c](https://github.com/adea-ai/adea/commit/632776c7eb77165b302e7e68613ec42f2d4bf653)), closes [#1221](https://github.com/adea-ai/adea/issues/1221)
* **web:** prove the Pi Durable lead-to-child journey; fix lead command retries ([#1420](https://github.com/adea-ai/adea/issues/1420)) ([e5b58b4](https://github.com/adea-ai/adea/commit/e5b58b4cdb68763012c473909cb4b99f3e884a9d))

## [0.93.0](https://github.com/adea-ai/adea/compare/v0.92.0...v0.93.0) (2026-10-15)


### Features

* **runtime:** admit source-visible reasoning and method summaries ([#1404](https://github.com/adea-ai/adea/issues/1404)) ([ae199ed](https://github.com/adea-ai/adea/commit/ae199ed3c8f01a62c3eec18ae59c2b708a28ba35))
* **runtime:** validate response sources and citation references ([#1400](https://github.com/adea-ai/adea/issues/1400)) ([b8286b3](https://github.com/adea-ai/adea/commit/b8286b3f65143feefc9741c352c928034a76f5ca))
* **web:** addressed-turn client UI for group conversations ([#1179](https://github.com/adea-ai/adea/issues/1179)) ([#1374](https://github.com/adea-ai/adea/issues/1374)) ([abf9605](https://github.com/adea-ai/adea/commit/abf96054764f336e7623127c6fdfbecb380eb82a))


### Bug Fixes

* **db:** read plan references in a coherent snapshot ([#1409](https://github.com/adea-ai/adea/issues/1409)) ([459f1eb](https://github.com/adea-ai/adea/commit/459f1eb77b9ba2095e8fb68776310396784dac13))
* **deps:** update adea-ai design system ([#1380](https://github.com/adea-ai/adea/issues/1380)) ([15cb975](https://github.com/adea-ai/adea/commit/15cb9754890ee6a8861cd0feb862e4a778d6b461))
* **deps:** update dependency @adea-ai/ui to v0.134.0 ([#1408](https://github.com/adea-ai/adea/issues/1408)) ([583b0fc](https://github.com/adea-ai/adea/commit/583b0fcfda4b06bbe7c6ca5a154bfa452b89993a))
* **desktop:** stop update apply scripts on command failure ([#1381](https://github.com/adea-ai/adea/issues/1381)) ([4f20a69](https://github.com/adea-ai/adea/commit/4f20a696868c1fce31236edd35a11baef4a633f0))
* **dev-view:** recover lazy selected-terminal reply validation ([#1410](https://github.com/adea-ai/adea/issues/1410)) ([6919090](https://github.com/adea-ai/adea/commit/69190903072461705beb19dfb7b26cb76c87a83d))


### Performance

* **dev-view:** load terminal WebGL and search addons on demand ([#1376](https://github.com/adea-ai/adea/issues/1376)) ([ed976ee](https://github.com/adea-ai/adea/commit/ed976eeffa50ebd3e9fb288271baa7a5b2dbb85b))
* **web:** load the task board and panel on demand ([#1378](https://github.com/adea-ai/adea/issues/1378)) ([cfcb190](https://github.com/adea-ai/adea/commit/cfcb190deb54a745c8c0c7f1c55663212360095f))
* **workspace-ui:** split Control Plane settings imports into direct lazy entries ([#1377](https://github.com/adea-ai/adea/issues/1377)) ([d868aae](https://github.com/adea-ai/adea/commit/d868aae8149707c57580ded4a999bb0052f4ba45))


### Tests

* **db:** prove group admissions and grants through the cutover snapshot ([#1369](https://github.com/adea-ai/adea/issues/1369)) ([bb2ed93](https://github.com/adea-ai/adea/commit/bb2ed93fae7d320acbfd491d7c95114d60e90f80))
* **db:** snapshot artifact-grant revocation instants and group sharing grants ([#1371](https://github.com/adea-ai/adea/issues/1371)) ([5e0feec](https://github.com/adea-ai/adea/commit/5e0feec645548553856a71e5006b79c0b07fa1ec))
* **desktop,db:** close [#1218](https://github.com/adea-ai/adea/issues/1218) cleanup, memory-promotion and persona gaps ([#1370](https://github.com/adea-ai/adea/issues/1370)) ([478c7dd](https://github.com/adea-ai/adea/commit/478c7ddadff94e8ad462670c07c7b315f25e7074))
* prove lead-profile child allowances and an installed-SDK child journey for [#1211](https://github.com/adea-ai/adea/issues/1211) ([#1373](https://github.com/adea-ai/adea/issues/1373)) ([98a3511](https://github.com/adea-ai/adea/commit/98a3511c05126c1326eb0462399903fc2b9cc409))
* **rollback:** prove the fence-v2 contract for archived admissions ([#1384](https://github.com/adea-ai/adea/issues/1384)) ([0221a26](https://github.com/adea-ai/adea/commit/0221a2648530670ffdfef78a0ebb5d21acbee8df))
* **web:** prove portable export and import through the authenticated routes ([#1226](https://github.com/adea-ai/adea/issues/1226)) ([#1372](https://github.com/adea-ai/adea/issues/1372)) ([0689e79](https://github.com/adea-ai/adea/commit/0689e7987d7d5377224021b3390377ed323eddfc))


### Maintenance

* **appearance:** shared appearance editor, lazy theme import and a narrow theme API ([#1375](https://github.com/adea-ai/adea/issues/1375)) ([fddfdaf](https://github.com/adea-ai/adea/commit/fddfdafc76fcc598feb146a1e5bba027b6b84b61))

## [0.92.0](https://github.com/adea-ai/adea/compare/v0.91.0...v0.92.0) (2026-10-14)


### Features

* **db,web:** coordination plans that cite separately owned jobs ([#1217](https://github.com/adea-ai/adea/issues/1217)) ([#1363](https://github.com/adea-ai/adea/issues/1363)) ([4145616](https://github.com/adea-ai/adea/commit/414561660ea65585d6011a636e03e8f851473727))
* **db:** durable addressed agent turn coordinator ([#1179](https://github.com/adea-ai/adea/issues/1179)) ([#1247](https://github.com/adea-ai/adea/issues/1247)) ([28b301d](https://github.com/adea-ai/adea/commit/28b301d5945e3400ff480c8a13f8d966f048212a))
* **db:** fence artifact grant registration against retention cleanup ([#1221](https://github.com/adea-ai/adea/issues/1221)) ([#1356](https://github.com/adea-ai/adea/issues/1356)) ([a979181](https://github.com/adea-ai/adea/commit/a97918139ef94b02551d4376b4583f2d7fcd9e95))
* **db:** fence artifact registration on durable deletion dispatch marks ([#1221](https://github.com/adea-ai/adea/issues/1221)) ([#1362](https://github.com/adea-ai/adea/issues/1362)) ([bbc5bec](https://github.com/adea-ai/adea/commit/bbc5becacf84d0d41649121437e71a76b86936e6))
* **db:** fence lead-turn admissions on rollback ([#1220](https://github.com/adea-ai/adea/issues/1220)) ([#1244](https://github.com/adea-ai/adea/issues/1244)) ([8b6eea1](https://github.com/adea-ai/adea/commit/8b6eea1e74d33e5ee05febbecbf5cb0d4fd88131))
* **db:** hold memory-derived outbound results and resolve separately owned job references ([#1217](https://github.com/adea-ai/adea/issues/1217)) ([#1358](https://github.com/adea-ai/adea/issues/1358)) ([b676c2d](https://github.com/adea-ai/adea/commit/b676c2d175d47fe4fdbe16c53c23c151c1d686a6))
* **db:** retention holds, deletion authority, and trusted cleanup receipts ([#1221](https://github.com/adea-ai/adea/issues/1221)) ([#1243](https://github.com/adea-ai/adea/issues/1243)) ([0e43f9f](https://github.com/adea-ai/adea/commit/0e43f9f78d32d4e82a57f0ca119db8780bd5d49a))
* **dev-view:** mount the History tab with prompts, reply summaries and search ([#1346](https://github.com/adea-ai/adea/issues/1346)) ([457d910](https://github.com/adea-ai/adea/commit/457d9103a9b82c1ed16f9c231bc2e84eb91dc613)), closes [#716](https://github.com/adea-ai/adea/issues/716)
* **dev-view:** search, jump to and resume across sessions from History ([#1352](https://github.com/adea-ai/adea/issues/1352)) ([f7ac27f](https://github.com/adea-ai/adea/commit/f7ac27ff8b307a8c90bc0c8239b92a94b8d0e138))
* **dev-view:** terminal toolbar with a shell menu and device default shell ([#1347](https://github.com/adea-ai/adea/issues/1347)) ([ffb1f5d](https://github.com/adea-ai/adea/commit/ffb1f5da9401df9a81b5a601b2d111b016279b4d))
* **memory:** record verified agent/session/run origin on workspace memory ([#1218](https://github.com/adea-ai/adea/issues/1218)) ([#1359](https://github.com/adea-ai/adea/issues/1359)) ([ebce82e](https://github.com/adea-ai/adea/commit/ebce82e44701a9a750f0f4682bb3f6d3f10fa6af))
* **web:** connect addressed group turns to the product API and replay ([#1179](https://github.com/adea-ai/adea/issues/1179)) ([#1360](https://github.com/adea-ai/adea/issues/1360)) ([3a1895a](https://github.com/adea-ai/adea/commit/3a1895adc659063bf31e0bf95def1c10850b09a1))
* **workspace-ui:** close the workspace lifecycle UX acceptance gaps ([#1175](https://github.com/adea-ai/adea/issues/1175), [#1214](https://github.com/adea-ai/adea/issues/1214), [#1218](https://github.com/adea-ai/adea/issues/1218)) ([#1350](https://github.com/adea-ai/adea/issues/1350)) ([126956c](https://github.com/adea-ai/adea/commit/126956c4347f15f0e80d6d6e0fe91a08bcce116a))


### Bug Fixes

* **auth:** guard foreign lead execution evidence ([#1178](https://github.com/adea-ai/adea/issues/1178) WIP) ([#1327](https://github.com/adea-ai/adea/issues/1327)) ([813e609](https://github.com/adea-ai/adea/commit/813e6098015961197005431650d627a0a3d50ab0))
* **db:** bound a group's authorization records before the first read access check ([#1339](https://github.com/adea-ai/adea/issues/1339)) ([522f00c](https://github.com/adea-ai/adea/commit/522f00c2af89e580b42b297271457ff5fc55de89))
* **db:** bound addressed turn history replay ([#1366](https://github.com/adea-ai/adea/issues/1366)) ([0c85d4e](https://github.com/adea-ai/adea/commit/0c85d4eddf2633bc2791100ee39133e10846504c))
* **db:** bound portable export text projection ([#1364](https://github.com/adea-ai/adea/issues/1364)) ([2be099c](https://github.com/adea-ai/adea/commit/2be099c414b83b526ffb6e313f29af328d981d37))
* **db:** pin canonical Home first in workspace ordering ([#1302](https://github.com/adea-ai/adea/issues/1302)) ([f1c38ca](https://github.com/adea-ai/adea/commit/f1c38ca96d445d2f1b0865e45d660e89de224d2d))
* **db:** preserve deletion marks on store errors ([#1365](https://github.com/adea-ai/adea/issues/1365)) ([42a11ca](https://github.com/adea-ai/adea/commit/42a11ca29a87215bd7cf14cb3ef93ac7173c5002))
* **deps:** update dependency @adea-ai/contracts to v1.21.1 ([#1319](https://github.com/adea-ai/adea/issues/1319)) ([6cf9ec5](https://github.com/adea-ai/adea/commit/6cf9ec5a13caa81cb1409f12a300f4a313a483ad))
* **dev-view:** render source control read failures and retry ([#1335](https://github.com/adea-ai/adea/issues/1335)) ([8a5e183](https://github.com/adea-ai/adea/commit/8a5e183b4f3995213aa2c3fd80d5e5b2883a41f5))
* **dev-view:** repair History search, run ordering and stale feeds ([#1348](https://github.com/adea-ai/adea/issues/1348)) ([fe99d36](https://github.com/adea-ai/adea/commit/fe99d367020c750b14e2f5c4454e3e9e020ba345))


### Performance

* **web:** drop zod core from the startup chunk ([#1351](https://github.com/adea-ai/adea/issues/1351)) ([2c8db72](https://github.com/adea-ai/adea/commit/2c8db72fe06e1e00bb0305658036e31c30fb6ba7))


### Documentation

* **agents:** tailor repository guidance and draft WIP workflow ([#1323](https://github.com/adea-ai/adea/issues/1323)) ([8290eb8](https://github.com/adea-ai/adea/commit/8290eb88e0098f1fa6155afa5e3ca5beca08d305))


### Tests

* **auth:** make zod stand-in guard fixtures valid and assert why each is rejected ([#1357](https://github.com/adea-ai/adea/issues/1357)) ([1429c92](https://github.com/adea-ai/adea/commit/1429c920ad0a4b2b279fdc6484e12154c9126b91))
* connect child allocation factories for [#1211](https://github.com/adea-ai/adea/issues/1211) (source proof, pins merged CP [#1123](https://github.com/adea-ai/adea/issues/1123)) ([#1297](https://github.com/adea-ai/adea/issues/1297)) ([0a9f7de](https://github.com/adea-ai/adea/commit/0a9f7de0c4489fd8399730b9705e6e8e7ffa3135))
* **db:** accept shared deadline timeout labels ([#1368](https://github.com/adea-ai/adea/issues/1368)) ([3cd47ce](https://github.com/adea-ai/adea/commit/3cd47ce3d33cabdc5b48d8ed12490b087a311f62))
* **db:** populated historical cutover proof, audience quarantine and product denial ([#1355](https://github.com/adea-ai/adea/issues/1355)) ([7fcb2ae](https://github.com/adea-ai/adea/commit/7fcb2ae7c6a76a8ecda893eac8ccbabc29e4558a))
* **db:** rehearse additive cutover on a disposable database ([#1222](https://github.com/adea-ai/adea/issues/1222)) ([#1241](https://github.com/adea-ai/adea/issues/1241)) ([1862ede](https://github.com/adea-ai/adea/commit/1862ededfbd0665ab1a22c5fd294bf3cf47b2936))
* **web:** add portable export fetch egress tripwire ([#1367](https://github.com/adea-ai/adea/issues/1367)) ([7d38b41](https://github.com/adea-ai/adea/commit/7d38b41fe614ce6da626644d59fd98fd8c1d7081))
* **web:** give the fenced lead-product fixtures their agent workspace ([#1220](https://github.com/adea-ai/adea/issues/1220)) ([#1354](https://github.com/adea-ai/adea/issues/1354)) ([f0bfac6](https://github.com/adea-ai/adea/commit/f0bfac6ab99e4241935509e72cc05a5268ffa33d))
* **web:** pin the Agent customization backdrop's scroll offset ([#1344](https://github.com/adea-ai/adea/issues/1344)) ([4ad3bc6](https://github.com/adea-ai/adea/commit/4ad3bc64733a4a44ca60e786b1883eab1af0804a))
* **web:** prove fence-v2 lead rollback against the signed control-plane reader ([#1361](https://github.com/adea-ai/adea/issues/1361)) ([b05d340](https://github.com/adea-ai/adea/commit/b05d3405e5cd73f1c467fd99f70404a5739be8cb))


### CI

* gate merges on the visual and host lanes and run every affected pixel suite ([#1333](https://github.com/adea-ai/adea/issues/1333)) ([bff6ee9](https://github.com/adea-ai/adea/commit/bff6ee988bb26a3c62cfc1f45677be5568eb7300))
* mirror the live branch ruleset and add the Visual and Host gates ([#1353](https://github.com/adea-ai/adea/issues/1353)) ([8ae039d](https://github.com/adea-ai/adea/commit/8ae039d96f10944cec8609827422a30e1e425b7e))

## [0.91.0](https://github.com/adea-ai/adea/compare/v0.90.0...v0.91.0) (2026-10-13)


### Features

* **chat:** explicit direct-session handoff and job controls ([#1177](https://github.com/adea-ai/adea/issues/1177)) ([#1228](https://github.com/adea-ai/adea/issues/1228)) ([8b5d142](https://github.com/adea-ai/adea/commit/8b5d1424c71d7cd6a721384c377581daa148f3f9))
* **chat:** start a distinct named topic with an Agent ([#1294](https://github.com/adea-ai/adea/issues/1294)) ([65d44e3](https://github.com/adea-ai/adea/commit/65d44e3c6f4c5746e1687fe9a6d2cd99cab22fef))
* **db:** add authorized portable workspace export and restore ([#1226](https://github.com/adea-ai/adea/issues/1226)) ([#1245](https://github.com/adea-ai/adea/issues/1245)) ([58958d7](https://github.com/adea-ai/adea/commit/58958d7fe3f832cda16dc3ed4407457b022fe84a))
* **db:** grant-gated atomic group channels ([#1178](https://github.com/adea-ai/adea/issues/1178)) ([#1232](https://github.com/adea-ai/adea/issues/1232)) ([05aaac3](https://github.com/adea-ai/adea/commit/05aaac3e06f75342ca8340360fc9d554657137e7))
* **desktop:** device-wide default harness that a workspace default overrides ([#1316](https://github.com/adea-ai/adea/issues/1316)) ([44dab7a](https://github.com/adea-ai/adea/commit/44dab7aeae6ff761386682fd4d5e28095c8013ab))
* **desktop:** expose the harness inventory and an explicit rescan ([#1312](https://github.com/adea-ai/adea/issues/1312)) ([782d09a](https://github.com/adea-ai/adea/commit/782d09a09624a7cc625128768ed95ef853ba3a4b))
* **dev-view:** device default first, workspace override as an opt-in ([#1318](https://github.com/adea-ai/adea/issues/1318)) ([5de4e9f](https://github.com/adea-ai/adea/commit/5de4e9f199dd8d3302b2e6ac02f9804613f98093))
* **dev-view:** list installed harnesses with state, capabilities and Make default ([#1314](https://github.com/adea-ai/adea/issues/1314)) ([619d100](https://github.com/adea-ai/adea/commit/619d10061b1e4d8c4b061c22ed5e86be98a4def3))
* **workspace-ui:** choose a custom colour as the workspace accent ([#1305](https://github.com/adea-ai/adea/issues/1305)) ([2e40c2d](https://github.com/adea-ai/adea/commit/2e40c2d829a3ab7020acdc11b3afedfc4eca34f5))
* **workspace-ui:** export a workspace and restore one from an export file ([#1328](https://github.com/adea-ai/adea/issues/1328)) ([1aaa0a7](https://github.com/adea-ai/adea/commit/1aaa0a72bf81d8f90410081a1cac84acfc760943))
* **workspace-ui:** mark the workspace lead on its Agents card ([#1303](https://github.com/adea-ai/adea/issues/1303)) ([e1681aa](https://github.com/adea-ai/adea/commit/e1681aa9eb4b987aa72f11644d5971eaf058cb3e))
* **workspace-ui:** pin Home first in the workspace order and show the accent choices in one row ([#1299](https://github.com/adea-ai/adea/issues/1299)) ([2695b63](https://github.com/adea-ai/adea/commit/2695b63449c37a36e9045879cda8a276f2dab38d))


### Bug Fixes

* **ci:** fall back to mirror registries when the Postgres pull is rate limited ([#1322](https://github.com/adea-ai/adea/issues/1322)) ([4ddb4e2](https://github.com/adea-ai/adea/commit/4ddb4e2576478634cf1cc22e281ee6f137bfc592))
* **db:** bound the group roster before it loads and stop trusting exportedBy for join points ([#1334](https://github.com/adea-ai/adea/issues/1334)) ([33f6345](https://github.com/adea-ai/adea/commit/33f6345d1505b9d118169450c76ea60bed348fd4))
* **performance:** keep unavailable interaction evidence from passing ([#1304](https://github.com/adea-ai/adea/issues/1304)) ([7d5ba4b](https://github.com/adea-ai/adea/commit/7d5ba4b8088eda3096c533e6b197df22e4dcb5f4))
* **web:** hide the empty account blocks and serve empty account lists in the visual lane ([#1293](https://github.com/adea-ai/adea/issues/1293)) ([eef28c8](https://github.com/adea-ai/adea/commit/eef28c8f9606db737d4d637e1bcda88a1a62abb8))
* **web:** judge a ?workspace= link only after the saved workspace restores ([#1300](https://github.com/adea-ai/adea/issues/1300)) ([ba41b24](https://github.com/adea-ai/adea/commit/ba41b246c1e032d05fad82fcb72623a06cfb23e1))


### Performance

* **ui:** load the themes catalogue lazily and drop the test-condition workaround ([#1310](https://github.com/adea-ai/adea/issues/1310)) ([9033588](https://github.com/adea-ai/adea/commit/903358811cc22d5454a855f0dcf7224b1d9b0c8a))


### Tests

* **e2e:** match the supplemental account row by workspace name ([#1296](https://github.com/adea-ai/adea/issues/1296)) ([2f9fdc7](https://github.com/adea-ai/adea/commit/2f9fdc70d12eaf0e3a2cadb198307033066affa8))
* **e2e:** refresh darwin visual baselines ([#1320](https://github.com/adea-ai/adea/issues/1320)) ([8101169](https://github.com/adea-ai/adea/commit/8101169933fce90784d8552072bad855422efb72))
* **e2e:** wait for the archive dialog to close and refresh stale linux baselines ([#1321](https://github.com/adea-ai/adea/issues/1321)) ([111a216](https://github.com/adea-ai/adea/commit/111a216e6f5d7b092db3c045788a4079a491f6b0))
* **visual:** make the workspace lane green on main again ([#1309](https://github.com/adea-ai/adea/issues/1309)) ([39d7a93](https://github.com/adea-ai/adea/commit/39d7a93c1ad7d1ea1f60c0188f7d64d11ece7c58))
* **visual:** refresh linux baselines after the account directory moved into the sidebar ([#1295](https://github.com/adea-ai/adea/issues/1295)) ([b9e89c4](https://github.com/adea-ai/adea/commit/b9e89c456c2bd0cb254ef79e3e5376e630eb4792))
* **visual:** refresh linux baselines after the local CSS token pass ([#1291](https://github.com/adea-ai/adea/issues/1291)) ([dbc6a50](https://github.com/adea-ai/adea/commit/dbc6a5092b74d2d5ee312b2b8b65831ba421046d))


### Maintenance

* consumers read the shared theme context ([#1308](https://github.com/adea-ai/adea/issues/1308)) ([38fb6a4](https://github.com/adea-ai/adea/commit/38fb6a493824b629a95ae7e0dfa9c1365d828a54))
* **ui:** compose Heading, Text and AlertDialog for headings and confirms ([#1292](https://github.com/adea-ai/adea/issues/1292)) ([0c32500](https://github.com/adea-ai/adea/commit/0c3250066e63b924545fd1a3b54cca0bec511a62))
* **ui:** import variantFromRecord from the shared theme-records module ([#1311](https://github.com/adea-ai/adea/issues/1311)) ([ab31093](https://github.com/adea-ai/adea/commit/ab310939ad81e8b76e9840c79e677eda4a542974))
* **ui:** run adea on the shared ThemeProvider ([#1307](https://github.com/adea-ai/adea/issues/1307)) ([5a4ffb4](https://github.com/adea-ai/adea/commit/5a4ffb4eb414ea20e2c4b6635e1995835eb64ee8))

## [0.90.0](https://github.com/adea-ai/adea/compare/v0.89.0...v0.90.0) (2026-10-12)


### Features

* **management:** route human and lead controls through shared audited APIs ([#1215](https://github.com/adea-ai/adea/issues/1215)) ([#1230](https://github.com/adea-ai/adea/issues/1230)) ([14b10b7](https://github.com/adea-ai/adea/commit/14b10b7af67ee9849145906d67064c479627b09e))


### Bug Fixes

* **db:** preflight canonical migration history ([#1281](https://github.com/adea-ai/adea/issues/1281)) ([155ed32](https://github.com/adea-ai/adea/commit/155ed327a55de01fcc890c20a9d006116cf9db39))
* **deps:** update dependency @adea-ai/contracts to v1.21.0 ([#1284](https://github.com/adea-ai/adea/issues/1284)) ([a14778e](https://github.com/adea-ai/adea/commit/a14778eeab0265f299a2913d2fbd8395acf621a0))
* **deps:** update dependency @adea-ai/ui to v0.123.1 ([#1279](https://github.com/adea-ai/adea/issues/1279)) ([bc3fd1b](https://github.com/adea-ai/adea/commit/bc3fd1b07befaea2dc01f424423a4d0af7bcbd34))


### Performance

* **ci:** overlap E2E runner preparation ([#1283](https://github.com/adea-ai/adea/issues/1283)) ([bb08429](https://github.com/adea-ai/adea/commit/bb0842990a0fff536dfe6fe531f3f8a63b358f75))


### Tests

* **db:** rehearse canonical backfill quarantine ([#1222](https://github.com/adea-ai/adea/issues/1222)) ([#1282](https://github.com/adea-ai/adea/issues/1282)) ([5e114cb](https://github.com/adea-ai/adea/commit/5e114cb58bd930550d08a4b438f7cce24a7b3787))
* **desktop:** cover retained session transfer and fallback ([#1223](https://github.com/adea-ai/adea/issues/1223)) ([#1285](https://github.com/adea-ai/adea/issues/1285)) ([864745a](https://github.com/adea-ai/adea/commit/864745ae87c252e8b291c9cff7408bf0deb4ee59))


### CI

* use npm trusted publishing for audio and spatial ([#1287](https://github.com/adea-ai/adea/issues/1287)) ([2e2134a](https://github.com/adea-ai/adea/commit/2e2134aadad10265820c13c7361b6b92b723df69))

## [0.89.0](https://github.com/adea-ai/adea/compare/v0.88.0...v0.89.0) (2026-10-11)


### Features

* retain explicit lead and child model-role choices ([#1229](https://github.com/adea-ai/adea/issues/1229)) ([c255008](https://github.com/adea-ai/adea/commit/c255008527b16a82bb1031ce8357fdbf5f47af2b))
* **workspace:** archive and reopen optional workspaces from settings ([#1175](https://github.com/adea-ai/adea/issues/1175)) ([#1266](https://github.com/adea-ai/adea/issues/1266)) ([5fed288](https://github.com/adea-ai/adea/commit/5fed2884e564a5ed5605546267d7e11c06909795))


### Bug Fixes

* **deps:** update control-plane packages; retain compatible themes ([#1276](https://github.com/adea-ai/adea/issues/1276)) ([d9fee85](https://github.com/adea-ai/adea/commit/d9fee85ba56dc9a9a0ba1e120484578774062383))
* **deps:** update dependency @adea-ai/themes to v0.10.3 ([#1275](https://github.com/adea-ai/adea/issues/1275)) ([7417f31](https://github.com/adea-ai/adea/commit/7417f31c4d1bfc336c56c7330e39b17b89921909))
* **deps:** update dependency @adea-ai/themes to v0.10.4 ([#1277](https://github.com/adea-ai/adea/issues/1277)) ([0d53b47](https://github.com/adea-ai/adea/commit/0d53b477b0b3a8b3f6172bfe23cc4e903c243ea5))

## [0.88.0](https://github.com/adea-ai/adea/compare/v0.87.0...v0.88.0) (2026-10-10)


### Features

* **db:** add read-only migration snapshot capture ([#1231](https://github.com/adea-ai/adea/issues/1231)) ([9fb30c4](https://github.com/adea-ai/adea/commit/9fb30c495ca9a4d7e680c24746924cc264e93203))
* **db:** capture grants, jobs, runtime mappings and retained replicas ([#1219](https://github.com/adea-ai/adea/issues/1219)) ([#1248](https://github.com/adea-ai/adea/issues/1248)) ([0caee53](https://github.com/adea-ai/adea/commit/0caee533ab7d13963b79a0fd2aeaf74163c9f038))
* **db:** persist artifact-reference grant registration and revocation ([#1207](https://github.com/adea-ai/adea/issues/1207)) ([93dab4d](https://github.com/adea-ai/adea/commit/93dab4d0604d006725b4bcff071cf60c9bc653d7))
* **db:** wire artifact-reference grants into publication and retrieval ([#1216](https://github.com/adea-ai/adea/issues/1216)) ([#1246](https://github.com/adea-ai/adea/issues/1246)) ([34a3eaa](https://github.com/adea-ai/adea/commit/34a3eaad69b6f2d671fd802bfe21bb629e7609ff))
* **evidence:** M18 evidence manifest validator ([#1225](https://github.com/adea-ai/adea/issues/1225)) ([#1236](https://github.com/adea-ai/adea/issues/1236)) ([40f54c8](https://github.com/adea-ai/adea/commit/40f54c826aa31de022b8596ec9c379bb61c132a8))
* **home:** provision structural workspace lead on signed-in setup ([#1238](https://github.com/adea-ai/adea/issues/1238)) ([4495689](https://github.com/adea-ai/adea/commit/449568904e99718cf52e63fadad6dac58db7e277))
* **workspace:** creation context on workspace creation surfaces ([#1261](https://github.com/adea-ai/adea/issues/1261)) ([#1264](https://github.com/adea-ai/adea/issues/1264)) ([6a72735](https://github.com/adea-ai/adea/commit/6a727352f0859c84112b7f687f11534c4bd51d7b))


### Bug Fixes

* **deps:** update @adea-ai/contracts to 1.19.1 ([#1271](https://github.com/adea-ai/adea/issues/1271)) ([55f4573](https://github.com/adea-ai/adea/commit/55f4573b3d8d6d5ab346fc6e6e8d3d7527298f9a))
* **deps:** update @adea-ai/sdk to 1.17.0 (SDK-only) ([#1242](https://github.com/adea-ai/adea/issues/1242)) ([4690015](https://github.com/adea-ai/adea/commit/469001584b7984cb3c581b10cbd169fa1eda262a))
* **deps:** update adea-ai design system ([#1234](https://github.com/adea-ai/adea/issues/1234)) ([d74641c](https://github.com/adea-ai/adea/commit/d74641c76c4fcf5950dd8c0b76e9a9a131c7b96b))
* **web:** keep the chat route within its static bundle budget ([#1259](https://github.com/adea-ai/adea/issues/1259)) ([f499bdb](https://github.com/adea-ai/adea/commit/f499bdbad159ed4a3940fd6f74fd7048c85125b8))
* **web:** scope ?workspace= completion to its own link ([#1268](https://github.com/adea-ai/adea/issues/1268)) ([363e472](https://github.com/adea-ai/adea/commit/363e472c44f589abfd68427543f85ac46643c8c1))
* **workspace:** restore the task board's accessibility tree after the linked-task flow ([#1240](https://github.com/adea-ai/adea/issues/1240)) ([d3f5a12](https://github.com/adea-ai/adea/commit/d3f5a127255cd478689e581ecf5387e5d21ac2a0)), closes [#1239](https://github.com/adea-ai/adea/issues/1239)


### Tests

* **a11y:** open the left utility slot before the cert 2.5.8 strip check ([#1256](https://github.com/adea-ai/adea/issues/1256)) ([#1257](https://github.com/adea-ai/adea/issues/1257)) ([cd6d4e3](https://github.com/adea-ai/adea/commit/cd6d4e33454cdb122caaa7161e4b03a99ab682ff))
* **a11y:** wait for the account menu's focus before the dialogs test moves it ([#1262](https://github.com/adea-ai/adea/issues/1262)) ([#1263](https://github.com/adea-ai/adea/issues/1263)) ([85ca9c0](https://github.com/adea-ai/adea/commit/85ca9c01c048d2973280dd7a5cb9312619796cb6))
* **journeys:** cross-product session journeys for [#1223](https://github.com/adea-ai/adea/issues/1223) ([#1249](https://github.com/adea-ai/adea/issues/1249)) ([159d4bf](https://github.com/adea-ai/adea/commit/159d4bf3792ae9a54f05e78918c2742b6b98a22a))
* preserve installed lead production-factory proof ([#1209](https://github.com/adea-ai/adea/issues/1209)) ([cc60506](https://github.com/adea-ai/adea/commit/cc60506b2eeb0ccd42ce89c3da601dfde60e86c4))
* **readiness:** pin M18 readiness evidence and disclose gaps ([#1260](https://github.com/adea-ai/adea/issues/1260)) ([#1252](https://github.com/adea-ai/adea/issues/1252)) ([c6ace36](https://github.com/adea-ai/adea/commit/c6ace36270d525d7be80a5eead42bc87101dbffc))
* **web:** close empty-data and deleted-workspace coverage for the global directory callers ([#1174](https://github.com/adea-ai/adea/issues/1174)) ([#1251](https://github.com/adea-ai/adea/issues/1251)) ([e8b75da](https://github.com/adea-ai/adea/commit/e8b75daa5cc996a4c0d84489a3885535c3045a2f))


### CI


## [0.87.0](https://github.com/adea-ai/adea/compare/v0.86.0...v0.87.0) (2026-10-09)


### Features

* account-wide authorized agent directory and inbox query layer ([#1194](https://github.com/adea-ai/adea/issues/1194)) ([28f88bf](https://github.com/adea-ai/adea/commit/28f88bffd2fbce80992f168282d8e6ff5e39f959)), closes [#1174](https://github.com/adea-ai/adea/issues/1174)
* add group audience and participation policy ([#1192](https://github.com/adea-ai/adea/issues/1192)) ([69fdf15](https://github.com/adea-ai/adea/commit/69fdf15cec77b528304c21a45ca489173fa578de))
* **db:** add read-only migration snapshot comparator ([#1199](https://github.com/adea-ai/adea/issues/1199)) ([bb18324](https://github.com/adea-ai/adea/commit/bb18324e9ed201e42e17ff2c99e305cdb99aa02c))
* **db:** authorize shared-plan artifact references ([#1198](https://github.com/adea-ai/adea/issues/1198)) ([990dd38](https://github.com/adea-ai/adea/commit/990dd387c442ec469198ce33e7720d003af2f8a8))
* M11.03 authorized global directory and inbox — integration ([#1174](https://github.com/adea-ai/adea/issues/1174)) ([#1212](https://github.com/adea-ai/adea/issues/1212)) ([dd47dc7](https://github.com/adea-ai/adea/commit/dd47dc7c95127dcdfeb2da8ff2534602209640f8))
* **workspace:** partial stable lead and revision-safe edit work ([#1213](https://github.com/adea-ai/adea/issues/1213)) ([#1233](https://github.com/adea-ai/adea/issues/1233)) ([3091312](https://github.com/adea-ai/adea/commit/30913129ccb1722d9bada288598bc18831342858))
* **workspaces:** persist personal Home and block unverified deletion ([#1164](https://github.com/adea-ai/adea/issues/1164)) ([df655fb](https://github.com/adea-ai/adea/commit/df655fb58b16938b913996ffff00cd1ae5dd7396))


### Bug Fixes

* **deps:** update adea-ai design system ([#1161](https://github.com/adea-ai/adea/issues/1161)) ([413aa97](https://github.com/adea-ai/adea/commit/413aa97352bcdc794de4a4293241f4cc09cee614))
* **lead:** decode SDK envelopes before timeline publication ([#1204](https://github.com/adea-ai/adea/issues/1204)) ([8986b83](https://github.com/adea-ai/adea/commit/8986b8313fbcebe399c910e1e2e817b4d5944122))
* pin web lint stylesheet and patch release dependency ([#1201](https://github.com/adea-ai/adea/issues/1201)) ([ef0b198](https://github.com/adea-ai/adea/commit/ef0b198011f4ce09b32e4a648697b8be7e722f8c))
* **types:** charge JSON escape and structure expansion in snapshot record byte bounds ([#1208](https://github.com/adea-ai/adea/issues/1208)) ([aa6de44](https://github.com/adea-ai/adea/commit/aa6de44f210810b6530ef592cbb43722409fe53e))


### Tests

* **pi-durable:** expose selected-model gap and mounted payer journey ([#1196](https://github.com/adea-ai/adea/issues/1196)) ([1313e6b](https://github.com/adea-ai/adea/commit/1313e6b60da063032072714fe35fe1028e6b2013))
* **pi-durable:** prove selected model payer review and confirmed lead execution ([#1200](https://github.com/adea-ai/adea/issues/1200)) ([9b39cbd](https://github.com/adea-ai/adea/commit/9b39cbdf7b2edcb48750bd22cb9818f75c531508))
* **pi-durable:** qualify prepared workspace lead consumer ([#1193](https://github.com/adea-ai/adea/issues/1193)) ([79a2970](https://github.com/adea-ai/adea/commit/79a2970a5eefa993a69a29f7da26f472692731e4))


### CI

* **lanes:** fire the visual and start-host lanes at ready, not on open ([#1197](https://github.com/adea-ai/adea/issues/1197)) ([ca057b1](https://github.com/adea-ai/adea/commit/ca057b15acfc83da2b98d5b9fd88b37655973c21))


### Maintenance

* **code-foundry:** upgrade runtime to v1.47.1 ([#1205](https://github.com/adea-ai/adea/issues/1205)) ([957e897](https://github.com/adea-ai/adea/commit/957e897795b86ff8541e04c69a96aff96401cb6a))

## [0.86.0](https://github.com/adea-ai/adea/compare/v0.85.0...v0.86.0) (2026-10-08)


### Features

* act on the October 7 owner feedback round ([#1152](https://github.com/adea-ai/adea/issues/1152)) ([35ba2d7](https://github.com/adea-ai/adea/commit/35ba2d7da1d607d5cf4dcd0a2cac902c7595219b))
* add durable lead admission and model connection consumers ([#1190](https://github.com/adea-ai/adea/issues/1190)) ([fc5e06a](https://github.com/adea-ai/adea/commit/fc5e06a9c5fbefb2bcb01c3e22b1a39e65d99d2c))
* add isolated Agent topics and revoke inaccessible cached history ([#1186](https://github.com/adea-ai/adea/issues/1186)) ([a85ccd4](https://github.com/adea-ai/adea/commit/a85ccd4c95717427bbcd8b8a1e113653b846a402))
* authenticate outbound runtime node delivery ([#1148](https://github.com/adea-ai/adea/issues/1148)) ([a1354ec](https://github.com/adea-ai/adea/commit/a1354ec61310292f16f7c4dddd6b5375013fe105))
* collapse Files by default, shared resize grips, terminal close that closes ([#1168](https://github.com/adea-ai/adea/issues/1168)) ([bd67d60](https://github.com/adea-ai/adea/commit/bd67d60b4d852c42d4f9a4825591cc9e48106837))
* **db:** expand relay retention schema before operator rollout ([#1153](https://github.com/adea-ai/adea/issues/1153)) ([2526486](https://github.com/adea-ai/adea/commit/25264860b403f5f400ab9b4c933f06a15524cba3))
* **db:** expand workspace schema before guarded Home rollout ([#1162](https://github.com/adea-ai/adea/issues/1162)) ([717e707](https://github.com/adea-ai/adea/commit/717e707d2d9bbd8a5c858ebc6ba24417482b0cc4))
* **dev-runtime:** list the gh account's repositories and import projects from GitHub ([#1151](https://github.com/adea-ai/adea/issues/1151)) ([79bdfec](https://github.com/adea-ai/adea/commit/79bdfec9f88f1c5e79e7103310bf5a315bd2a38e))
* **dev:** thread the desktop folder picker into the Dev sidebar add surface ([#1189](https://github.com/adea-ai/adea/issues/1189)) ([39696e8](https://github.com/adea-ai/adea/commit/39696e8b06c145097c488df3744db30e501fa28b))
* **events:** bound cloud-safe Control Plane event projections ([#1158](https://github.com/adea-ai/adea/issues/1158)) ([5741c95](https://github.com/adea-ai/adea/commit/5741c9502764b69ba62b8b196fc86f58a407c2f4))
* one create-project flow everywhere a runtime can back it ([#1156](https://github.com/adea-ai/adea/issues/1156)) ([5dcc0d9](https://github.com/adea-ai/adea/commit/5dcc0d9ecc1fcfab725c1dff7ee53c4b5cb2c5a4))
* persist encrypted Task submission intent ([#1142](https://github.com/adea-ai/adea/issues/1142)) ([a5f60d2](https://github.com/adea-ai/adea/commit/a5f60d26a054d4394557e956b2fa7277c3256cd8))
* **relay:** support bounded expired ciphertext cleanup ([#1154](https://github.com/adea-ai/adea/issues/1154)) ([4a7e6fe](https://github.com/adea-ai/adea/commit/4a7e6fe80f3c094d5aa9b8b3326cd15c4675a8ae))
* **runtime:** expose scoped execution host inventory ([#1150](https://github.com/adea-ai/adea/issues/1150)) ([001ae71](https://github.com/adea-ai/adea/commit/001ae7149059ebfd87fb2bfad1e640cef3b146be))


### Bug Fixes

* **dev:** draw the source-control pane title in sentence case ([#1146](https://github.com/adea-ai/adea/issues/1146)) ([9ff00a1](https://github.com/adea-ai/adea/commit/9ff00a16cc13a279372a1f78ed601199679c4642))
* **dev:** line the source-control search row up after the leading divider ([#1159](https://github.com/adea-ai/adea/issues/1159)) ([60b3eac](https://github.com/adea-ai/adea/commit/60b3eac22bfceb86f3dc6d401a98c29825c22bbd))
* **workspace:** replace milestone jargon in user-facing copy ([#1185](https://github.com/adea-ai/adea/issues/1185)) ([0486450](https://github.com/adea-ai/adea/commit/04864501029c96d99d3a1c88949f9753583cd5e8))


### Documentation

* **m13:** record the [#719](https://github.com/adea-ai/adea/issues/719) verification pass on the chat plan checklist ([#1147](https://github.com/adea-ai/adea/issues/1147)) ([8773cb7](https://github.com/adea-ai/adea/commit/8773cb7a0234764506f4fdf3a5049a33949b6d08))


### Tests

* **deps:** guard the @adea-ai/themes pin against ui's declared range ([#1145](https://github.com/adea-ai/adea/issues/1145)) ([48aae66](https://github.com/adea-ai/adea/commit/48aae66ea6689eb8c1e0fe769140f3d8db6a6255))
* **e2e:** refresh the linux workspace baselines after [#1168](https://github.com/adea-ai/adea/issues/1168) ([#1188](https://github.com/adea-ai/adea/issues/1188)) ([a4c4690](https://github.com/adea-ai/adea/commit/a4c4690a4bed5a181ee045a2add404512434154a))
* **visual:** refresh macOS workspace identity and appearance captures ([#1163](https://github.com/adea-ai/adea/issues/1163)) ([5ab5ce4](https://github.com/adea-ai/adea/commit/5ab5ce433248a7c39b2913514b7639038c669d5c))


### Maintenance

* **budgets:** ratchet the chat route raw cap to the next whole KiB ([#1144](https://github.com/adea-ai/adea/issues/1144)) ([cfb5b4a](https://github.com/adea-ai/adea/commit/cfb5b4a471030800d7088bcb3fa5116ff909fea7))
* **budgets:** restore ~2% headroom on every cap below 1.5% ([#1184](https://github.com/adea-ai/adea/issues/1184)) ([0c2b2ef](https://github.com/adea-ai/adea/commit/0c2b2efb189202af1316520472471301fde85e52))
* **budgets:** restore headroom on the startup and chat route caps ([#1149](https://github.com/adea-ai/adea/issues/1149)) ([6b181a2](https://github.com/adea-ai/adea/commit/6b181a2e4a88a8c1345c31e89f683efb23096d24))
* **bundles:** ratchet devShell, devEditor and devTerminal caps back to ~2% headroom after [#1168](https://github.com/adea-ai/adea/issues/1168) ([#1187](https://github.com/adea-ai/adea/issues/1187)) ([be10960](https://github.com/adea-ai/adea/commit/be109603662d6c3eb72f72789a01634b732284c3))
* **ci:** keep M11 validation bounded and deterministic ([#1165](https://github.com/adea-ai/adea/issues/1165)) ([45dcf8c](https://github.com/adea-ai/adea/commit/45dcf8cc29d7cb9bba4624a470f31a9c731b608d))
* **css:** finish the phase-5 css burn-down and restore the settings scroll-freeze hook ([#1169](https://github.com/adea-ai/adea/issues/1169)) ([507275d](https://github.com/adea-ai/adea/commit/507275d99ca5bc3ffb797c2891ff906f5782cf4e))
* **deps:** adopt @adea-ai/ui 0.122.2 and drop the explicit rung grips ([#1191](https://github.com/adea-ai/adea/issues/1191)) ([3990201](https://github.com/adea-ai/adea/commit/3990201b59ece2e1f7aaec67a6a914b9c6d152cc))
* **dev-view:** compose panes from shared rows and status parts ([#1155](https://github.com/adea-ai/adea/issues/1155)) ([66d1d68](https://github.com/adea-ai/adea/commit/66d1d68c5e9b5a8465d09e055124121377d6c8b2))
* **visual:** refresh -linux baselines after the October 7 owner feedback round ([#1160](https://github.com/adea-ai/adea/issues/1160)) ([5a180f9](https://github.com/adea-ai/adea/commit/5a180f9a305666cde6fab39c81bd313537a05725))
* **visual:** refresh chat-view -linux baselines after the divider follow-up ([#1166](https://github.com/adea-ai/adea/issues/1166)) ([80f6c96](https://github.com/adea-ai/adea/commit/80f6c9689dd550790546c3e2e8bcc5b96998d06f))
* **workspace:** compose account menu and search from @adea-ai/ui ([#811](https://github.com/adea-ai/adea/issues/811) phase 3) ([#1157](https://github.com/adea-ai/adea/issues/1157)) ([8aaeddd](https://github.com/adea-ai/adea/commit/8aaeddd0c65bd76388c5db766f0a23f7ab510734))
* **workspace:** compose the conversation stack from @adea-ai/ui ([#1167](https://github.com/adea-ai/adea/issues/1167)) ([b468b35](https://github.com/adea-ai/adea/commit/b468b3571608b172ab8b8c20ca9720211fb03223)), closes [#811](https://github.com/adea-ai/adea/issues/811)

## [0.85.0](https://github.com/adea-ai/adea/compare/v0.84.0...v0.85.0) (2026-10-07)


### Features

* add request-bound encrypted execution results ([#1137](https://github.com/adea-ai/adea/issues/1137)) ([1b252fd](https://github.com/adea-ai/adea/commit/1b252fdb52a5391a9f82df74e1dc9bcebcf22bb3))
* add scoped public runtime discovery and stable node references ([#1130](https://github.com/adea-ai/adea/issues/1130)) ([b964f51](https://github.com/adea-ai/adea/commit/b964f51ab64cd8f8c681e3d62e7ab854da89eb06))
* adopt pinned Control Plane SDK for administration ([#1128](https://github.com/adea-ai/adea/issues/1128)) ([d452f30](https://github.com/adea-ai/adea/commit/d452f30eddca38ac603c752bd5d43016676399a1))
* approved design-consolidation app changes (nav, runtime resources, source control) ([#1108](https://github.com/adea-ai/adea/issues/1108)) ([d210af4](https://github.com/adea-ai/adea/commit/d210af4e4fccc25ef56268f5e9885505f469956f))
* authorize explicit Agent profile version changes ([#1134](https://github.com/adea-ai/adea/issues/1134)) ([245ef74](https://github.com/adea-ai/adea/commit/245ef74b5e4c1ddeeaea1f4438d1efda2107bd74))
* **desktop:** auto-adopt repositories on import/create, with removal and a sidebar show-more line ([#1097](https://github.com/adea-ai/adea/issues/1097)) ([1208a49](https://github.com/adea-ai/adea/commit/1208a49466077de293752d902c47934b19c244cc))
* **dev-view:** drag repositories across the sidebar show-more bar ([#1106](https://github.com/adea-ai/adea/issues/1106)) ([8d464ea](https://github.com/adea-ai/adea/commit/8d464eac76d3ccb4f284c287e62666572d8c55fd))
* **dev:** resources sheet pinned bands, section show-more, machine-wide janitor ([#1099](https://github.com/adea-ai/adea/issues/1099)) ([9292a43](https://github.com/adea-ai/adea/commit/9292a43627e66ef1063d370106c395cb89c5fc4e))
* report exact-pin Agent profile availability ([#1138](https://github.com/adea-ai/adea/issues/1138)) ([d0032ee](https://github.com/adea-ai/adea/commit/d0032eebc1882093c64b3ad34b9b02dea83cce3b))


### Bug Fixes

* **chat:** the owner audit's chat-section fixes ([#1109](https://github.com/adea-ai/adea/issues/1109)) ([ba3d06e](https://github.com/adea-ai/adea/commit/ba3d06e179940f0ebf1850c58618e061a08e0df5))
* **desktop:** managed agent install, global sidebar sections, Workspace details dialog ([#1102](https://github.com/adea-ai/adea/issues/1102)) ([516c841](https://github.com/adea-ai/adea/commit/516c8413305293fbd5c3dcf31d0bfc2c16739ec0))
* **dev-view:** add a 600px utility step and default the right sidebar to it ([#1094](https://github.com/adea-ai/adea/issues/1094)) ([beb3816](https://github.com/adea-ai/adea/commit/beb38164b1f3d67865fea5956bc59eaa262ea524))
* **dev-view:** appearance trigger tooltip icon, terminal empty-state title, accent swatch grid and theme previews ([#1098](https://github.com/adea-ai/adea/issues/1098)) ([8cda83d](https://github.com/adea-ai/adea/commit/8cda83de1adba60a591d17aaf6264429d64b08c0))
* **dev-view:** dev-section audit fixes (editor theme, files selection, mini preview, harness/history/settings polish) ([#1112](https://github.com/adea-ai/adea/issues/1112)) ([a7efbf9](https://github.com/adea-ai/adea/commit/a7efbf999c02cd8d94fc1172ca017186763e57cf))
* **settings,tasks:** owner audit lane H — settings surface and tasks/plugins dialogs (set + tkvr) ([#1111](https://github.com/adea-ai/adea/issues/1111)) ([583be6f](https://github.com/adea-ai/adea/commit/583be6fe761534c989954a8cec04264a97463d0f))
* **source-control:** sc audit fixes — inline people, state marks, glyph sizing, select mechanics, row layout ([#1113](https://github.com/adea-ai/adea/issues/1113)) ([6d54a31](https://github.com/adea-ai/adea/commit/6d54a311ad96a0b89f3476c5f2a4f72af14b5203))
* **source-control:** top bar boundary alignment and stable provider menus ([#1096](https://github.com/adea-ai/adea/issues/1096)) ([3546ceb](https://github.com/adea-ai/adea/commit/3546ceb5995e0277e3aad35231d2e6b6454ab6ad))
* **theme:** generate canonical theme data from @adea-ai/themes 0.9.10 ([#1139](https://github.com/adea-ai/adea/issues/1139)) ([104307d](https://github.com/adea-ai/adea/commit/104307d4f49e0243d4a348b750e2c457d5143503))
* **ui:** pin the overlay bands' cascade placement; guard the visual lane against partial-stylesheet renders ([#1100](https://github.com/adea-ai/adea/issues/1100)) ([a326366](https://github.com/adea-ai/adea/commit/a32636615b9252a95127fdcca2dcf5ef4e90062f))
* **web,ui:** owner audit lane D — entry and shell surfaces (entry + shell) ([#1122](https://github.com/adea-ai/adea/issues/1122)) ([67c5e29](https://github.com/adea-ai/adea/commit/67c5e29ff96ec560ef38006d90839b6928ffc9d0))
* **workspace-ui:** show agent names on direct conversation rows; refresh settings baselines ([#1103](https://github.com/adea-ai/adea/issues/1103)) ([e464c43](https://github.com/adea-ai/adea/commit/e464c43c48ae118548f281346c9648c5570875d5))
* **workspace:** advertise the platform modifier on shortcut chords ([#1140](https://github.com/adea-ai/adea/issues/1140)) ([1a2650f](https://github.com/adea-ai/adea/commit/1a2650f6a79df1a91e56868e6b75fa90c8dff1c8))


### Documentation

* record M11 synchronization scope disposition ([#1135](https://github.com/adea-ai/adea/issues/1135)) ([43223c4](https://github.com/adea-ai/adea/commit/43223c4c1cb600927f64f5ad67336078a2a70a47))


### Tests

* e2e:dev-view-terminal locally. ([4a8ba26](https://github.com/adea-ai/adea/commit/4a8ba26869cecb2045615ee3fdbea801eb80fce5))
* **e2e:** fix main's red workspace visual suite after [#1109](https://github.com/adea-ai/adea/issues/1109) and [#1111](https://github.com/adea-ai/adea/issues/1111) ([#1124](https://github.com/adea-ai/adea/issues/1124)) ([6b4f0e6](https://github.com/adea-ai/adea/commit/6b4f0e6938981c16255c9a85955e785f87dc61a7))
* **e2e:** point the source-control panel specs at the UUID fixture ids ([#1110](https://github.com/adea-ai/adea/issues/1110)) ([7657e62](https://github.com/adea-ai/adea/commit/7657e62700db7a54c77dee25d617b94a49644327))
* **e2e:** refresh linux visual baselines after [#1108](https://github.com/adea-ai/adea/issues/1108) ([#1114](https://github.com/adea-ai/adea/issues/1114)) ([17b8143](https://github.com/adea-ai/adea/commit/17b814332c994c11075b151168789657fe546c6e))
* **e2e:** refresh the darwin workspace baselines after the owner-audit lanes ([#1129](https://github.com/adea-ai/adea/issues/1129)) ([b63531c](https://github.com/adea-ai/adea/commit/b63531c8a3398648d6555b2123541e89ec2980d0))
* **e2e:** repair the three pre-existing red gates (terminal splits, terminal reopen, SCM session link) ([#1095](https://github.com/adea-ai/adea/issues/1095)) ([9982b72](https://github.com/adea-ai/adea/commit/9982b725853c170a101835aeba3f96fff5271a3f))
* **e2e:** repair the three pre-existing red gates (terminal splits, terminal reopen, SCM session link) ([#1095](https://github.com/adea-ai/adea/issues/1095)) ([e39ecb0](https://github.com/adea-ai/adea/commit/e39ecb0475d2250cc9e1396c64945f6472462dc8))
* **e2e:** settle the first sync before the source-control re-sync and hide assertions ([#1118](https://github.com/adea-ai/adea/issues/1118)) ([9ffb257](https://github.com/adea-ai/adea/commit/9ffb257b30ca7aee92d5db18a6a7ab4d0c8872eb))
* **e2e:** wire the three dev-view terminal specs into the CI lane ([#1101](https://github.com/adea-ai/adea/issues/1101)) ([4a8ba26](https://github.com/adea-ai/adea/commit/4a8ba26869cecb2045615ee3fdbea801eb80fce5))


### CI

* use native step parallelism for browser installs and the visual dev server ([#1133](https://github.com/adea-ai/adea/issues/1133)) ([9aabdf6](https://github.com/adea-ai/adea/commit/9aabdf6bece397c7cf908c6ab42b8c41fcc44814))
* **visual:** drop the temporary baseline print step ([#1123](https://github.com/adea-ai/adea/issues/1123)) ([e1740fa](https://github.com/adea-ai/adea/commit/e1740fae6b5323c673aed18bbc8789ac63e55efc))


### Maintenance

* **ci:** sample the visual lane's two pixel suites by PR parity ([#1105](https://github.com/adea-ai/adea/issues/1105)) ([567747c](https://github.com/adea-ai/adea/commit/567747c9f09a3f62f9980e1e8021c829ad5ed94a))
* **dev-view:** compose Dev View controls from shared variants instead of local restyles ([#1107](https://github.com/adea-ai/adea/issues/1107)) ([3dc48e8](https://github.com/adea-ai/adea/commit/3dc48e899be61083d26a389e48c2640e3a8eb382))
* **dev-view:** compose the files pane, device rows and drag rows from shared parts ([#1119](https://github.com/adea-ai/adea/issues/1119)) ([f0c2090](https://github.com/adea-ai/adea/commit/f0c2090e2d0f6dbef1e633e392f64a122de04b3b))
* **dev-view:** funnel source-control error toasts through toast.error ([#1125](https://github.com/adea-ai/adea/issues/1125)) ([4ebfc57](https://github.com/adea-ai/adea/commit/4ebfc5775a53dba3c2a4776b40e6de3b8473e2f8))
* **dev:** adopt @adea-ai/ui 0.117 for grips, sheets and chat density ([#1127](https://github.com/adea-ai/adea/issues/1127)) ([32d4ad5](https://github.com/adea-ai/adea/commit/32d4ad5ffc62caf5ffb21e18b03c2ebada10e066))
* **lint:** adopt @adea-ai/ui 0.120 and drop dev-* from the no-restyle allow list ([#1136](https://github.com/adea-ai/adea/issues/1136)) ([80b7630](https://github.com/adea-ai/adea/commit/80b763003424e5404c8423ffd650136a2907a32b))
* **lint:** drop the named-hook families from the no-restyle allow list ([#1131](https://github.com/adea-ai/adea/issues/1131)) ([af1f8a3](https://github.com/adea-ai/adea/commit/af1f8a3bf704e6dd483937931cb37c6c6b6d1bc7))
* **nav:** key workspace nav rows and breadcrumbs on shared parts instead of local restyles ([#1117](https://github.com/adea-ai/adea/issues/1117)) ([7f600a9](https://github.com/adea-ai/adea/commit/7f600a91175717190663f281ba3f20c702618049))
* **settings:** lay out the settings dialogs with shared tabs utilities and the published banded header ([#1121](https://github.com/adea-ai/adea/issues/1121)) ([05098fc](https://github.com/adea-ai/adea/commit/05098fc09517bcfdf2dca87f83400a590625f33e))
* **ui:** adopt @adea-ai/ui 0.116.0 and retire the consumer tooltip focus gate ([#1120](https://github.com/adea-ai/adea/issues/1120)) ([68cb301](https://github.com/adea-ai/adea/commit/68cb3018920f5a537ed53cd587f4c283cbcc410b))
* **web:** remove the Control Plane static-token fallback ([#1116](https://github.com/adea-ai/adea/issues/1116)) ([41df1cc](https://github.com/adea-ai/adea/commit/41df1cc447d908d39c854971b86e1efa2c2725be))
* **workspace:** compose workspace dialogs, board, rail and menus from shared components instead of local restyles ([#1115](https://github.com/adea-ai/adea/issues/1115)) ([7012e5e](https://github.com/adea-ai/adea/commit/7012e5eb4e6805bc2a4d08deecb3f6051517b172))
* **workspace:** key the shell layout on data hooks instead of restyling shared parts ([#1126](https://github.com/adea-ai/adea/issues/1126)) ([0c57d1f](https://github.com/adea-ai/adea/commit/0c57d1f7dd56ffd453aab4bd392d61a06db8a347))

## [0.84.0](https://github.com/adea-ai/adea/compare/v0.83.0...v0.84.0) (2026-10-06)


### ⚠ BREAKING CHANGES

* **dev-runtime:** dev.group.* and dev.project.reorder are gone; project create/import/clone/update bodies and the Project DTO changed shape; existing v1 register records are left unread on disk (no migration).

### Features

* **connections:** per-workspace git hosting credentials and harness accounts ([#1060](https://github.com/adea-ai/adea/issues/1060)) ([7d6df6c](https://github.com/adea-ai/adea/commit/7d6df6c1ecb4f556ba0f18434c22ad566601e8b8))
* **control-plane:** initialize project state on create; marketplace get and uninstall ([#1085](https://github.com/adea-ai/adea/issues/1085)) ([07b2ced](https://github.com/adea-ai/adea/commit/07b2ced2d77f473c9af609040db46b126bc4f8ea))
* **control-plane:** per-workspace Control Plane scopes and signed request credentials ([#1076](https://github.com/adea-ai/adea/issues/1076)) ([51a0d9a](https://github.com/adea-ai/adea/commit/51a0d9a3715e9574655e8f7692fff2d7ebcaab3e))
* **desktop:** membership-checked device workspace scope for the Dev runtime ([#1049](https://github.com/adea-ai/adea/issues/1049)) ([e7e3f7b](https://github.com/adea-ai/adea/commit/e7e3f7b0a99241d5d536c8a417f3727613f832b6))
* **dev-runtime:** clone-URL import kind, registry freshness pin, and the sidebar scale case ([#1061](https://github.com/adea-ai/adea/issues/1061)) ([2d88e27](https://github.com/adea-ai/adea/commit/2d88e279e00bdf5ac04095a699b25df121199fd1))
* **dev-runtime:** counts-only cross-workspace run summary ([#1047](https://github.com/adea-ai/adea/issues/1047)) ([9c1f9f3](https://github.com/adea-ai/adea/commit/9c1f9f3250a165130f9e7b421beb0655af356751))
* **dev-runtime:** machine-wide runtime resources sheet ([#1067](https://github.com/adea-ai/adea/issues/1067)) ([0f9ac1c](https://github.com/adea-ai/adea/commit/0f9ac1cfcfefb3a4fdd5210d04dbc713b19e58b0))
* **dev-runtime:** production worktrees with a primary checkout record ([#1043](https://github.com/adea-ai/adea/issues/1043)) ([10a8191](https://github.com/adea-ai/adea/commit/10a81910fadcb1e6f9ca480d6a14b509eb205e41))
* **dev-runtime:** remote-only projects backed by a managed bare clone ([#1064](https://github.com/adea-ai/adea/issues/1064)) ([436a7ea](https://github.com/adea-ai/adea/commit/436a7eadda55266102c76411a59fe612bce2df2f))
* **dev-view:** render source-control diffs off the main thread ([#1051](https://github.com/adea-ai/adea/issues/1051)) ([6d581b4](https://github.com/adea-ai/adea/commit/6d581b448cfc28ee10439bba011a96c930d66009))
* **dev:** shared workspace sidebar in the Dev view with checkout and worktree rows ([#1065](https://github.com/adea-ai/adea/issues/1065)) ([d435c1a](https://github.com/adea-ai/adea/commit/d435c1a1ffbe0fddb467af4f1e04d7cc26b110c5))
* **memory:** per-workspace memory notes injected into agent sessions ([#1046](https://github.com/adea-ai/adea/issues/1046)) ([0f718b6](https://github.com/adea-ai/adea/commit/0f718b6519728ed9dd8b326c2e9727b3654fa240))
* **projects:** rooms become projects (one-shot rename) ([#1044](https://github.com/adea-ai/adea/issues/1044)) ([07e8e51](https://github.com/adea-ai/adea/commit/07e8e51847de42e744ac9fbd86ae39e6b2d8943a))
* **sharing:** workspace invitations and per-project visibility ([#1050](https://github.com/adea-ai/adea/issues/1050)) ([9704379](https://github.com/adea-ai/adea/commit/9704379bd5ef9626ff2c2eaf9a6ff964087dfc28))
* **sidebar:** workspace accordion in Chat and Virtual; remove the rail workspace switcher ([#1052](https://github.com/adea-ai/adea/issues/1052)) ([10609b8](https://github.com/adea-ai/adea/commit/10609b81f8a2e5391f31e571f7bbd6c5b2218672))
* **topbar:** workspace › project › leaf breadcrumbs in the title slot ([#1063](https://github.com/adea-ai/adea/issues/1063)) ([55cd3f6](https://github.com/adea-ai/adea/commit/55cd3f6bd493560d899178588cda692b0b60cc84))
* **ui:** two-toned overlay surfaces, sheet save without disabled-state copy ([#1082](https://github.com/adea-ai/adea/issues/1082)) ([74b8c7f](https://github.com/adea-ai/adea/commit/74b8c7fbc522b49097c3890e0cbf1de5ead81d26))
* **web:** appearance text settings last, preset default accent, zoom-chord font stepping ([#1089](https://github.com/adea-ai/adea/issues/1089)) ([0eca713](https://github.com/adea-ai/adea/commit/0eca71359622f786b74321bd02fef25cdb0634b9))
* **workspace-nav:** shared workspace › project › leaf sidebar package ([#1048](https://github.com/adea-ai/adea/issues/1048)) ([ad42860](https://github.com/adea-ai/adea/commit/ad4286001f8ca00ba7cdfa83e477ac13e005007a))
* **workspace-ui:** surface execution location and RuntimeNode in the task panel ([#1062](https://github.com/adea-ai/adea/issues/1062)) ([3c04184](https://github.com/adea-ai/adea/commit/3c04184fb4cc2cc520b299e85c9afea81c90d217))
* **workspaces:** account-level unread summary across workspaces ([#1045](https://github.com/adea-ai/adea/issues/1045)) ([fca3941](https://github.com/adea-ai/adea/commit/fca394168c2b6f3467c5ba3c593c52f206b58d9c))
* **workspace:** Skills and Cloud connections in Workspace settings via the Control Plane ([#1086](https://github.com/adea-ai/adea/issues/1086)) ([5b0b144](https://github.com/adea-ai/adea/commit/5b0b14401506986f4b687029ac2dbee0ddce224d))
* **workspaces:** versioned workspace identity with logo, accent and member order ([#1038](https://github.com/adea-ai/adea/issues/1038)) ([38433f2](https://github.com/adea-ai/adea/commit/38433f2ba2a8931a36f10be511a9757b10b3a6ff))


### Bug Fixes

* **a11y:** manual keyboard + screen-reader-semantics certification for the M12 gate ([#1058](https://github.com/adea-ai/adea/issues/1058)) ([d49b586](https://github.com/adea-ai/adea/commit/d49b58642994a96687e77d2010819bac352aa7d2)), closes [#541](https://github.com/adea-ai/adea/issues/541)
* **bundle:** re-baseline the Dev terminal route for strict worktree decoders ([#1054](https://github.com/adea-ai/adea/issues/1054)) ([21f955a](https://github.com/adea-ai/adea/commit/21f955a6faf75813142d0375786267449877b6be))
* **ci:** prune dev releases before cutting the next one ([#1072](https://github.com/adea-ai/adea/issues/1072)) ([52d2f53](https://github.com/adea-ai/adea/commit/52d2f532d9441c356e8e13245bcd70ddd0723713))
* **ci:** sort dev releases by creation time before pruning ([#1078](https://github.com/adea-ai/adea/issues/1078)) ([7fe3f9f](https://github.com/adea-ai/adea/commit/7fe3f9f7cb99b951bf01c155fb211ef3a445ee5e))
* **deps:** override seroval and bump Capacitor past new criticals ([#1056](https://github.com/adea-ai/adea/issues/1056)) ([a68c93c](https://github.com/adea-ai/adea/commit/a68c93ce2556d2a875545367238bcec75483c202))
* **deps:** update dependency @adea-ai/ui to v0.112.0 ([#1042](https://github.com/adea-ai/adea/issues/1042)) ([2f69c72](https://github.com/adea-ai/adea/commit/2f69c727370b402f8227291a10cebe3b7f789030))
* **deps:** update dependency @adea-ai/ui to v0.113.0 ([#1068](https://github.com/adea-ai/adea/issues/1068)) ([2dc174d](https://github.com/adea-ai/adea/commit/2dc174d734eb4630d0271fe3271976a8b5429247))
* **deps:** update sharp to 0.35.5 for GHSA-wq5f-xc86-pv6w ([#1080](https://github.com/adea-ai/adea/issues/1080)) ([7455ab5](https://github.com/adea-ai/adea/commit/7455ab57665733a0401f0ff13e10d831f54f7b65))
* **desktop:** journal boot adoption and resolve the packaged bundle root by walk-up ([#1059](https://github.com/adea-ai/adea/issues/1059)) ([1c40bdb](https://github.com/adea-ai/adea/commit/1c40bdb94dd614faf62fb3c00732ff25e345d78e)), closes [#1039](https://github.com/adea-ai/adea/issues/1039)
* **desktop:** screen-recording request dispatch, honest gh project listing, device-lane button sizing, composer border ([#1081](https://github.com/adea-ai/adea/issues/1081)) ([0781ffd](https://github.com/adea-ai/adea/commit/0781ffd50b5e4cabea5978eb74411f51c4e33669))
* **desktop:** stop the intermittent single-process desktop suite hang ([#1069](https://github.com/adea-ai/adea/issues/1069)) ([c50afc7](https://github.com/adea-ai/adea/commit/c50afc7b3eecf30383c19507a7504e1f2de50267))
* **dev-view:** keep the terminal viewport backdrop on the palette under xterm 6 ([#1092](https://github.com/adea-ai/adea/issues/1092)) ([d084b09](https://github.com/adea-ai/adea/commit/d084b0985ebd01e1e2c89c246a55cf6a165c4192)), closes [#1057](https://github.com/adea-ai/adea/issues/1057)
* **dev-view:** panel empty states, top-bar trailing slot, resources header, scm search placement ([#1083](https://github.com/adea-ai/adea/issues/1083)) ([7f8480d](https://github.com/adea-ai/adea/commit/7f8480dd40c63c14e443743f418a4924a67c2689))
* hidden projects in the account summary and three worktree git-fact defects ([#1074](https://github.com/adea-ai/adea/issues/1074)) ([26c4508](https://github.com/adea-ai/adea/commit/26c4508bd02b6f9b0c8d3080c1443cab0310ad29))
* **soak:** the budget binds on both clocks, artifacts stamp instead of clobber ([#1037](https://github.com/adea-ai/adea/issues/1037)) ([#1041](https://github.com/adea-ai/adea/issues/1041)) ([bd800c8](https://github.com/adea-ai/adea/commit/bd800c8e01fd546ba58650fe136c9f920d7a3626))
* **ui:** tooltip lifecycle and the error toast layer ([#1084](https://github.com/adea-ai/adea/issues/1084)) ([87e3703](https://github.com/adea-ai/adea/commit/87e3703af9944bfa4f21e53cdf7d28e8d67c0ab3))


### Performance

* **read-state:** compute unread counts in SQL instead of loading every message ([#1075](https://github.com/adea-ai/adea/issues/1075)) ([3bd7442](https://github.com/adea-ai/adea/commit/3bd744283f4ec5e574bfb6c1e9c5797b79bd7246))
* **web:** trim the shared sidebar from the Virtual, Chat and Dev routes ([#1071](https://github.com/adea-ai/adea/issues/1071)) ([de8be2b](https://github.com/adea-ai/adea/commit/de8be2b94a21b8085f44e991acdc784695ab191a))


### Documentation

* **adr:** map Adea workspaces and projects to Control Plane scopes (ADR 0013) ([#1070](https://github.com/adea-ai/adea/issues/1070)) ([6c62de7](https://github.com/adea-ai/adea/commit/6c62de722246d8f7395deab11d00ebb1abcbcfe0))
* **adr:** unify workspace projects and the shared sidebar (ADR 0011) ([#1036](https://github.com/adea-ai/adea/issues/1036)) ([4d1fd2e](https://github.com/adea-ai/adea/commit/4d1fd2e51739995a36bd1c2291d29bf36401f885))
* **adr:** workspace memory, connections and project sharing (ADR 0012) ([#1040](https://github.com/adea-ai/adea/issues/1040)) ([61bc130](https://github.com/adea-ai/adea/commit/61bc1309956db93c0e2ca6fd5df1d81e2f57c47a))


### Tests

* **e2e:** refresh linux visual baselines after [#1082](https://github.com/adea-ai/adea/issues/1082) ([#1088](https://github.com/adea-ai/adea/issues/1088)) ([58cc64d](https://github.com/adea-ai/adea/commit/58cc64d8d79a7fc9785b5d10d52f7bdf60bd8db3))
* **e2e:** regenerate visual-lane linux baselines for the ADR 0011 sidebar stack ([#1073](https://github.com/adea-ai/adea/issues/1073)) ([68f98d4](https://github.com/adea-ai/adea/commit/68f98d494cc810608c6623261b88b53daaaefe9f))


### Maintenance

* **dev-runtime:** remove project groups; workspace-scoped project bindings ([#1053](https://github.com/adea-ai/adea/issues/1053)) ([b83f3b5](https://github.com/adea-ai/adea/commit/b83f3b56529d0ef99ca37c8b00246bc3a8f792d4))
* remove dead styles and exports, tighten the stylesheet guard, add invitation revoke ([#1077](https://github.com/adea-ai/adea/issues/1077)) ([361297b](https://github.com/adea-ai/adea/commit/361297becc9724b60c9fcaf339aebd96a2c28a13))
* **sidebar:** stable rows across polls, one width and group-mode source, shared collapse state ([#1079](https://github.com/adea-ai/adea/issues/1079)) ([ff7a5bf](https://github.com/adea-ai/adea/commit/ff7a5bf4b66a96bf484279f27905ea66fc3085bb))
* **web:** adopt the shared update channel control from @adea-ai/ui ([#1066](https://github.com/adea-ai/adea/issues/1066)) ([6c2c5bb](https://github.com/adea-ai/adea/commit/6c2c5bb9808f4d5ca175c9176e8a596d9a916f47))
* **web:** bind the Control Plane per-request signing key ([#1090](https://github.com/adea-ai/adea/issues/1090)) ([b1cc93f](https://github.com/adea-ai/adea/commit/b1cc93f16aa2f7f0c0953d1e66e899862e91e728))

## [0.83.0](https://github.com/adea-ai/adea/compare/v0.82.0...v0.83.0) (2026-10-05)


### Features

* **ui:** share the cross-view sidebar shell and developer utilities ([#1026](https://github.com/adea-ai/adea/issues/1026)) ([f8d6662](https://github.com/adea-ai/adea/commit/f8d66625839f6f090be88a07e2ea58b74793ceb3))


### Bug Fixes

* **desktop:** advertise the platform modifier in the settings shortcut label ([#1029](https://github.com/adea-ai/adea/issues/1029)) ([5ac2732](https://github.com/adea-ai/adea/commit/5ac2732d9e33c31416b22a62486593fb93edd93e))
* **dev-view:** adopt balanced automatic splits from the shared layout ([#1024](https://github.com/adea-ai/adea/issues/1024)) ([bf54db5](https://github.com/adea-ai/adea/commit/bf54db5051d62851d6a29b88eb08925a150c283c))
* shell chrome — wider utility default, scene-below-chrome z-order, resources sheet, pinned screen-recording deep link ([#1032](https://github.com/adea-ai/adea/issues/1032)) ([d1754d6](https://github.com/adea-ai/adea/commit/d1754d6183cf356e126d9cbe8930614eb484e4f7))
* **ui:** give the Dev utility splitter the pointer cursor every drag affordance shows ([#1023](https://github.com/adea-ai/adea/issues/1023)) ([7acdb81](https://github.com/adea-ai/adea/commit/7acdb81a7a033c7927223b7f74c2b131551c1d24))
* **updates,appearance:** trim the update dialog and gate the appearance Save on a dirty draft ([#1030](https://github.com/adea-ai/adea/issues/1030)) ([2931c25](https://github.com/adea-ai/adea/commit/2931c25afa66a76c412e9f324815fc62020cf1bb))


### Documentation

* apply the reserved-file donor-drift edits deferred from [#1022](https://github.com/adea-ai/adea/issues/1022) ([#1027](https://github.com/adea-ai/adea/issues/1027)) ([67cec4a](https://github.com/adea-ai/adea/commit/67cec4ab9e7d0cbd332fd717ca300f53335304bd))
* audit dev-view donor mapping drift (2026-10-04) ([#1022](https://github.com/adea-ai/adea/issues/1022)) ([ccffa7f](https://github.com/adea-ai/adea/commit/ccffa7f5ab7784e4bc90d09085df8a1928be6ffe))


### Tests

* **scan:** a nested .gitignore prunes mid-descent, proven by contrast ([#666](https://github.com/adea-ai/adea/issues/666)) ([#1031](https://github.com/adea-ai/adea/issues/1031)) ([c0e961b](https://github.com/adea-ai/adea/commit/c0e961b03ae12fe1a437cadd1d8a3dba2406c7af))


### Maintenance

* **deps:** track @adea-ai/ui 0.110.1 ([#1025](https://github.com/adea-ai/adea/issues/1025)) ([91cd9e2](https://github.com/adea-ai/adea/commit/91cd9e24647a7e456ebae2cd8dfe23bb38b0cc9f))

## [0.82.0](https://github.com/adea-ai/adea/compare/v0.81.0...v0.82.0) (2026-10-04)


### Features

* **appearance:** adopt shared fonts across app views ([#1016](https://github.com/adea-ai/adea/issues/1016)) ([694c6cc](https://github.com/adea-ai/adea/commit/694c6ccb0d766916946823b5c2c3d9a50ec2d4bc))


### Bug Fixes

* **chat:** gate decision controls and fence stale composer replies ([#1011](https://github.com/adea-ai/adea/issues/1011)) ([dd2486b](https://github.com/adea-ai/adea/commit/dd2486b2ad0eb677d85f34404c7c9b6e7f46257c))
* **deps:** update dependency @adea-ai/ui to v0.109.1 ([#1019](https://github.com/adea-ai/adea/issues/1019)) ([1f0916e](https://github.com/adea-ai/adea/commit/1f0916e0c1d394e2a48791715256c9247b5f67cf))
* **deps:** update dependency @adea-ai/ui to v0.110.0 ([#1020](https://github.com/adea-ai/adea/issues/1020)) ([205cc1d](https://github.com/adea-ai/adea/commit/205cc1d3444c179d28a6a44259a2095abe89886a))
* **kanban:** docked task panel, first-click selects, dirty-aware Save without flicker, coloured tags ([#1015](https://github.com/adea-ai/adea/issues/1015)) ([6689190](https://github.com/adea-ai/adea/commit/6689190e3d174b1de00503abbc18eff85bbfce62))
* **ui:** use shared action controls for utility icons ([#1017](https://github.com/adea-ai/adea/issues/1017)) ([81b6266](https://github.com/adea-ai/adea/commit/81b6266cfff64e7878eac6c8fbd5c170bf03c64b))


### Maintenance

* **ui:** enforce shared composition and adopt annotation surface ([#1018](https://github.com/adea-ai/adea/issues/1018)) ([d99f6e7](https://github.com/adea-ai/adea/commit/d99f6e761cc152d4413d8af6553427783d397ff6))

## [0.81.0](https://github.com/adea-ai/adea/compare/v0.80.1...v0.81.0) (2026-10-04)


### Features

* **desktop:** device-local guest identity — the Dev Runtime works with no account ([#1006](https://github.com/adea-ai/adea/issues/1006)) ([67899e8](https://github.com/adea-ai/adea/commit/67899e8d5204b7c13364c6e33f70c37c302c5c36))
* **desktop:** publish bounded computer-use screen frames behind a typed screen-recording gate ([#1010](https://github.com/adea-ai/adea/issues/1010)) ([f54b5b2](https://github.com/adea-ai/adea/commit/f54b5b2564daf3a616c3d8f1c8145fe7144eb02e))
* **source-control:** source control app view ([#1003](https://github.com/adea-ai/adea/issues/1003)) ([6dfaf57](https://github.com/adea-ai/adea/commit/6dfaf5787edc6052a4b2fa7c38556802bd1f435d))


### Bug Fixes

* **release:** run desktop asset verification for Dev releases ([#1012](https://github.com/adea-ai/adea/issues/1012)) ([59753d3](https://github.com/adea-ai/adea/commit/59753d311c488fbd62d92ac414b233589b7282d2))
* **workspace:** keep a boot-opened mobile sheet open across the sidebar mounting ([#1007](https://github.com/adea-ai/adea/issues/1007)) ([a47a3fb](https://github.com/adea-ai/adea/commit/a47a3fbbddf4bd795ed854464ec326b9082c0cde))


### Documentation

* share UI artifact guidance across agents ([#1002](https://github.com/adea-ai/adea/issues/1002)) ([08702cc](https://github.com/adea-ai/adea/commit/08702cce8a0222046a54c3480d57364f27053c98))


### Tests

* **dev-view:** render the cookie import flow and decode its wire replies ([#999](https://github.com/adea-ai/adea/issues/999)) ([b592b37](https://github.com/adea-ai/adea/commit/b592b37810922bc2ca4aee4b0910a5e0dd6bd1c2))
* **shell:** verify [#757](https://github.com/adea-ai/adea/issues/757) window-toolbar and App Library acceptance on fresh main and record the evidence ([#1009](https://github.com/adea-ai/adea/issues/1009)) ([08911c1](https://github.com/adea-ai/adea/commit/08911c17d450d16b8c764eccb6189fa3318eccd9))


### Maintenance

* **deps:** track @adea-ai/ui 0.106.1 ([#1008](https://github.com/adea-ai/adea/issues/1008)) ([6f79100](https://github.com/adea-ai/adea/commit/6f7910060812fd19ec386840ac7c09d49c7e91d2))
* **deps:** update toolchain and dependencies to latest ([#1004](https://github.com/adea-ai/adea/issues/1004)) ([c2592cb](https://github.com/adea-ai/adea/commit/c2592cb0cc7a65412d46cb5477e873d63d5748ef))
* **web:** consolidate deep-linkable selection onto the router ([#1001](https://github.com/adea-ai/adea/issues/1001)) ([a53368c](https://github.com/adea-ai/adea/commit/a53368c6882a0694a8af0ba72bd05e795f3a2f96))

## [0.80.1](https://github.com/adea-ai/adea/compare/v0.80.0...v0.80.1) (2026-10-03)


### Bug Fixes

* **release:** anchor dev versions to source app ([#996](https://github.com/adea-ai/adea/issues/996)) ([d7a5858](https://github.com/adea-ai/adea/commit/d7a58588c5305826d0020b93346edcf613a0077c))

## [0.80.0](https://github.com/adea-ai/adea/compare/v0.79.1...v0.80.0) (2026-10-03)


### Features

* **appearance:** offer the accents the selected theme carries ([#969](https://github.com/adea-ai/adea/issues/969)) ([0365d0a](https://github.com/adea-ai/adea/commit/0365d0af815806369de6435bb3966d6c7f30f164))
* **kanban:** full-width board with collapsible lanes, side-panel create and edit, and optimistic moves ([#986](https://github.com/adea-ai/adea/issues/986)) ([eef4283](https://github.com/adea-ai/adea/commit/eef4283f0d26773dc16db1f0cb3d5b1acbe36c29))


### Bug Fixes

* align shared sidebar boundaries and recover microphone checks ([#987](https://github.com/adea-ai/adea/issues/987)) ([50ea157](https://github.com/adea-ai/adea/commit/50ea1572385638eefe6793e0e16bd02c2721479d))
* **deps:** update adea-ai design system ([#973](https://github.com/adea-ai/adea/issues/973)) ([5c8d3ca](https://github.com/adea-ai/adea/commit/5c8d3ca0b6a4d1740710905a182d5cf1e7ececa7))
* **desktop:** normalize native settings load and save responses ([#989](https://github.com/adea-ai/adea/issues/989)) ([d300a0f](https://github.com/adea-ai/adea/commit/d300a0fc37bceb0b93fcb54c5cc2763ff22a8456))
* **desktop:** restore Adea dev update delivery ([#984](https://github.com/adea-ai/adea/issues/984)) ([f214cf1](https://github.com/adea-ai/adea/commit/f214cf1c510f343de61430c8dc1b0c3e059b5838))
* **desktop:** right-size the help dialog and hand external links to the system browser ([#975](https://github.com/adea-ai/adea/issues/975)) ([1165af2](https://github.com/adea-ai/adea/commit/1165af2e7e19df543e896d6b8c9835c67cbb85ce))
* **desktop:** verify release version inside installer payload ([#990](https://github.com/adea-ai/adea/issues/990)) ([2eff755](https://github.com/adea-ai/adea/commit/2eff7555e1be395618a687c0d3b5bba4803f92ac))
* **dev-view:** widen right utility pane default ([#988](https://github.com/adea-ai/adea/issues/988)) ([66d8a14](https://github.com/adea-ai/adea/commit/66d8a14f927fe02ec4d9e6b69d0b1b07c630a26c))
* **plugins:** consume shared responsive detail cards ([#992](https://github.com/adea-ai/adea/issues/992)) ([2e01d83](https://github.com/adea-ai/adea/commit/2e01d8332d8997848069d93019386a045ce4ab05))
* **settings:** recover from synchronous desktop bridge failures ([#993](https://github.com/adea-ai/adea/issues/993)) ([a785e4f](https://github.com/adea-ai/adea/commit/a785e4ffa51c99d5561594e61165bab64c0113d7))


### CI

* **release:** adopt Code Foundry 1.43.1 batched release flow ([#979](https://github.com/adea-ai/adea/issues/979)) ([b174be6](https://github.com/adea-ai/adea/commit/b174be6e0454393396d3d7556f6edf16da66fbb1))


### Maintenance

* **ui:** remove unused private scene and account controls ([#991](https://github.com/adea-ai/adea/issues/991)) ([4e831c7](https://github.com/adea-ai/adea/commit/4e831c7b2730ed77fa4dea7d17ce5c1168cb87ac))

## [0.79.1](https://github.com/adea-ai/adea/compare/v0.79.0...v0.79.1) (2026-10-03)


### Documentation

* **marketplace:** use the online Control Plane catalog origin ([#978](https://github.com/adea-ai/adea/issues/978)) ([8a78e5a](https://github.com/adea-ai/adea/commit/8a78e5a06c5552635786bb16ea895a4a9a5abeab))

## [0.79.0](https://github.com/adea-ai/adea/compare/v0.78.1...v0.79.0) (2026-10-03)


### Features

* **workspace:** full-bleed designer chrome — no rail, no sidebar toggle ([#974](https://github.com/adea-ai/adea/issues/974)) ([b95f022](https://github.com/adea-ai/adea/commit/b95f02253ceb2804a7f0999831a87ce88fad0f11))


### Documentation

* **updater:** pin the update-badge feed policy ([#976](https://github.com/adea-ai/adea/issues/976)) ([9f5313d](https://github.com/adea-ai/adea/commit/9f5313df137b0b32b0141b3b6f39b37abfce255b))


### Maintenance

* **deps:** resolve the lockfile to the pinned @adea-ai/ui 0.99.0 ([#971](https://github.com/adea-ai/adea/issues/971)) ([ad691d6](https://github.com/adea-ai/adea/commit/ad691d682a21223e9425bd1be0f723a1739f12d0))

## [0.78.1](https://github.com/adea-ai/adea/compare/v0.78.0...v0.78.1) (2026-10-03)


### Bug Fixes

* round-4 product-owner reports — settings crash, plugin detail layout, update dialog, and update badges ([#968](https://github.com/adea-ai/adea/issues/968)) ([99ef591](https://github.com/adea-ai/adea/commit/99ef5919e360dfbb638db9355b7567f717d51657))
* **workspace:** cache-bust the Agent Sim engine entry by pack version ([#970](https://github.com/adea-ai/adea/issues/970)) ([3d8d514](https://github.com/adea-ai/adea/commit/3d8d5142f7eb8909ef2ce0e16da35aeaf5eb1579))

## [0.78.0](https://github.com/adea-ai/adea/compare/v0.77.0...v0.78.0) (2026-10-02)


### Features

* **desktop:** adopt the shared app support surfaces ([#966](https://github.com/adea-ai/adea/issues/966)) ([12e3c4c](https://github.com/adea-ai/adea/commit/12e3c4c73c8d9268806975091c173b6bb7e543dc))


### Bug Fixes

* **ui:** consume the resolved surface where the workspace paints it ([#961](https://github.com/adea-ai/adea/issues/961)) ([3e12db6](https://github.com/adea-ai/adea/commit/3e12db680df344ec59c3c258f13c748f4c24a5c2))
* **web:** polish round 4 — topbar parity, shared sidebar width, accent states ([#963](https://github.com/adea-ai/adea/issues/963)) ([f0648d0](https://github.com/adea-ai/adea/commit/f0648d01bcbac2291909d757ac6b403157b3a412))


### Maintenance

* **code-foundry:** upgrade runtime to v1.42.0 ([#964](https://github.com/adea-ai/adea/issues/964)) ([930b065](https://github.com/adea-ai/adea/commit/930b065cfe0798f0b6ecdd49c3b8f4c04bf91592))

## [0.77.0](https://github.com/adea-ai/adea/compare/v0.76.0...v0.77.0) (2026-10-02)


### Features

* update channels — stable, pre-release, and dev ([#955](https://github.com/adea-ai/adea/issues/955)) ([8abc0d7](https://github.com/adea-ai/adea/commit/8abc0d74946e6a0fb72a6e3e4d6add713a2fd7ca))
* **workspace:** close affordances and full-bleed designer views ([#962](https://github.com/adea-ai/adea/issues/962)) ([bd7256f](https://github.com/adea-ai/adea/commit/bd7256f88aee5cbfe50cb457c69fc4ab03173338))

## [0.76.0](https://github.com/adea-ai/adea/compare/v0.75.3...v0.76.0) (2026-10-02)


### Features

* **e2e:** shard the E2E lane across two runners ([#958](https://github.com/adea-ai/adea/issues/958)) ([bf26f44](https://github.com/adea-ai/adea/commit/bf26f441ebd54480ad0b3cade836df6753f8eb15))

## [0.75.3](https://github.com/adea-ai/adea/compare/v0.75.2...v0.75.3) (2026-10-02)


### Maintenance

* **deps:** adopt @adea-ai/ui 0.99.0 ([#954](https://github.com/adea-ai/adea/issues/954)) ([d91e3f2](https://github.com/adea-ai/adea/commit/d91e3f2214e73dde40976f7d05963c027be559a1))

## [0.75.2](https://github.com/adea-ai/adea/compare/v0.75.1...v0.75.2) (2026-10-02)


### Maintenance

* **deps:** adopt @adea-ai/themes 0.8.9 ([#949](https://github.com/adea-ai/adea/issues/949)) ([fc9bd3d](https://github.com/adea-ai/adea/commit/fc9bd3db160450ee7823e13b78604d950cd664b8))

## [0.75.1](https://github.com/adea-ai/adea/compare/v0.75.0...v0.75.1) (2026-10-02)


### Bug Fixes

* **web:** polish round 3 — pane widths, sidebar parity, app library, search ([#946](https://github.com/adea-ai/adea/issues/946)) ([afdc7c5](https://github.com/adea-ai/adea/commit/afdc7c50c4d43638e705ddb33469e480ce79d19b))

## [0.75.0](https://github.com/adea-ai/adea/compare/v0.74.8...v0.75.0) (2026-10-02)


### Features

* terminal theme preference and accent ownership fixes ([#938](https://github.com/adea-ai/adea/issues/938)) ([ad98353](https://github.com/adea-ai/adea/commit/ad9835372146556772267c655e1b49865689574e))
* **workspace-ui:** enable Send Feedback with a prefilled issue form ([#943](https://github.com/adea-ai/adea/issues/943)) ([813714d](https://github.com/adea-ai/adea/commit/813714d02702029ca193708d5571829a1e0b9746))
* **workspace:** mount the Agent Sim designer surfaces ([#947](https://github.com/adea-ai/adea/issues/947)) ([d4c0274](https://github.com/adea-ai/adea/commit/d4c0274b6d02f07a0d7a93791f3009ce330b1634))


### CI

* batch Release Please to four windows per day ([#941](https://github.com/adea-ai/adea/issues/941)) ([741b3c1](https://github.com/adea-ai/adea/commit/741b3c18bd7f282d2feb09651d388e4a5baa946c))


### Maintenance

* **code-foundry:** upgrade runtime to v1.41.0 ([#945](https://github.com/adea-ai/adea/issues/945)) ([be317ce](https://github.com/adea-ai/adea/commit/be317ce3dca879a46d9022a8b0324d59709123e0))
* **deps:** adopt @adea-ai/ui 0.97.7 ([#944](https://github.com/adea-ai/adea/issues/944)) ([bd30682](https://github.com/adea-ai/adea/commit/bd3068278212946318367c1c36c19609c1c99bc6))

## [0.74.8](https://github.com/adea-ai/adea/compare/v0.74.7...v0.74.8) (2026-10-02)


### Maintenance

* **workspace:** share navigation sidebar across Chat and Virtual ([#861](https://github.com/adea-ai/adea/issues/861)) ([540f17a](https://github.com/adea-ai/adea/commit/540f17add7bca533b19ded3bac2cdac778784092))

## [0.74.7](https://github.com/adea-ai/adea/compare/v0.74.6...v0.74.7) (2026-10-02)


### Maintenance

* **visual:** refresh the linux task-detail baseline ([#936](https://github.com/adea-ai/adea/issues/936)) ([48714ed](https://github.com/adea-ai/adea/commit/48714ed8ad7a92b98cefb5f5fbc4159159e2b35f))

## [0.74.6](https://github.com/adea-ai/adea/compare/v0.74.5...v0.74.6) (2026-10-02)


### Bug Fixes

* **workspace:** preserve shared form control styling ([#931](https://github.com/adea-ai/adea/issues/931)) ([c92e90f](https://github.com/adea-ai/adea/commit/c92e90fcfc7d9c63d08a560563b02e690ef3b045))


### Maintenance

* **visual:** refresh linux baselines for the shared settings dialog ([#934](https://github.com/adea-ai/adea/issues/934)) ([88d8bbc](https://github.com/adea-ai/adea/commit/88d8bbc839a1f992d94f8c6f13199fceb3d4acc8))

## [0.74.5](https://github.com/adea-ai/adea/compare/v0.74.4...v0.74.5) (2026-10-02)


### Bug Fixes

* **settings:** adopt shared navigation and dialog sizing ([#921](https://github.com/adea-ai/adea/issues/921)) ([4b80ba6](https://github.com/adea-ai/adea/commit/4b80ba6828fcd09c715c24d2108dea3af663e8b7))

## [0.74.4](https://github.com/adea-ai/adea/compare/v0.74.3...v0.74.4) (2026-10-02)


### Bug Fixes

* **deps:** update dependency @adea-ai/ui to v0.97.1 ([#926](https://github.com/adea-ai/adea/issues/926)) ([c1e47e9](https://github.com/adea-ai/adea/commit/c1e47e99687013591eb33124ab5ce61dba9a997c))

## [0.74.3](https://github.com/adea-ai/adea/compare/v0.74.2...v0.74.3) (2026-10-02)


### Bug Fixes

* **workspace:** disable pending notifications control ([#914](https://github.com/adea-ai/adea/issues/914)) ([9bc0644](https://github.com/adea-ai/adea/commit/9bc0644270e5ad69272d664f062028b69394f11b))


### Maintenance

* declare Renovate as the managed dependency updater ([#925](https://github.com/adea-ai/adea/issues/925)) ([002ab36](https://github.com/adea-ai/adea/commit/002ab36c832c11851cf8d0218452014a72e6b172))

## [0.74.2](https://github.com/adea-ai/adea/compare/v0.74.1...v0.74.2) (2026-10-02)


### Bug Fixes

* enforce shared UI styling and icon tooltips ([#927](https://github.com/adea-ai/adea/issues/927)) ([d1f2cc1](https://github.com/adea-ai/adea/commit/d1f2cc1aabaf79af0dbfcdbf48ff66be4b5e82d7))

## [0.74.1](https://github.com/adea-ai/adea/compare/v0.74.0...v0.74.1) (2026-10-02)


### Documentation

* **bundles:** correct the chat route's stated headroom ([#920](https://github.com/adea-ai/adea/issues/920)) ([7c3496a](https://github.com/adea-ai/adea/commit/7c3496a0309d1940283bb47aec725946008c9a3f))


### Maintenance

* **visual:** regenerate -linux baselines for the shell polish round 2 rail change ([#922](https://github.com/adea-ai/adea/issues/922)) ([ebb106d](https://github.com/adea-ai/adea/commit/ebb106dc6a4ee880ab67ab6a236ac1f0c563eb51))

## [0.74.0](https://github.com/adea-ai/adea/compare/v0.73.1...v0.74.0) (2026-10-02)


### Features

* **workspace-ui:** synchronize App Library ordering with rail ([#916](https://github.com/adea-ai/adea/issues/916)) ([d9c4ce6](https://github.com/adea-ai/adea/commit/d9c4ce61537ba54d320d22be88cab71f0aa57f03))

## [0.73.1](https://github.com/adea-ai/adea/compare/v0.73.0...v0.73.1) (2026-10-02)


### Bug Fixes

* **web:** shell polish round 2 - rail, menus, and settings scroll guard ([#915](https://github.com/adea-ai/adea/issues/915)) ([8fd7c90](https://github.com/adea-ai/adea/commit/8fd7c90eb68f73a3c0f80bf6eb7ddc87029c76f4))

## [0.73.0](https://github.com/adea-ai/adea/compare/v0.72.0...v0.73.0) (2026-10-02)


### Features

* **workspace-ui:** popular plugins by product key; polish marketplace chrome ([#912](https://github.com/adea-ai/adea/issues/912)) ([84a96d5](https://github.com/adea-ai/adea/commit/84a96d58bc0cbe46029df2fd8d63e8ebd5e32ac8))

## [0.72.0](https://github.com/adea-ai/adea/compare/v0.71.10...v0.72.0) (2026-10-02)


### Features

* **workspace:** launchpad App Library and shared top-bar controls ([#905](https://github.com/adea-ai/adea/issues/905)) ([504fd9c](https://github.com/adea-ai/adea/commit/504fd9c5a6c8a239852944285ce98d61f7c952ee))

## [0.71.10](https://github.com/adea-ai/adea/compare/v0.71.9...v0.71.10) (2026-10-02)


### Maintenance

* **visual:** regenerate -linux baselines for the rail rhythm change ([#909](https://github.com/adea-ai/adea/issues/909)) ([c980d00](https://github.com/adea-ai/adea/commit/c980d00a812b02542e0b35fccab0a2779b1a465d))

## [0.71.9](https://github.com/adea-ai/adea/compare/v0.71.8...v0.71.9) (2026-10-02)


### Bug Fixes

* **workspace:** rail rhythm, top-bar notifications, and macOS inset resilience ([#907](https://github.com/adea-ai/adea/issues/907)) ([d6e423d](https://github.com/adea-ai/adea/commit/d6e423d2a56376930ecd22d8c37d21e8ec546146))

## [0.71.8](https://github.com/adea-ai/adea/compare/v0.71.7...v0.71.8) (2026-10-02)


### Bug Fixes

* **deps:** update dependency @adea-ai/ui to v0.95.7 ([#903](https://github.com/adea-ai/adea/issues/903)) ([970e4bb](https://github.com/adea-ai/adea/commit/970e4bba01cde94354fca72993def57cc1d9f351))

## [0.71.7](https://github.com/adea-ai/adea/compare/v0.71.6...v0.71.7) (2026-10-01)


### Bug Fixes

* **web:** make the hosted worker self-sufficient and scope marketplace identities ([#902](https://github.com/adea-ai/adea/issues/902)) ([e55b543](https://github.com/adea-ai/adea/commit/e55b5430dbf8733b07925967c34dd6668ec514f9))

## [0.71.6](https://github.com/adea-ai/adea/compare/v0.71.5...v0.71.6) (2026-10-01)


### Maintenance

* **ui:** enforce shared app-ui boundaries ([#863](https://github.com/adea-ai/adea/issues/863)) ([d63ecde](https://github.com/adea-ai/adea/commit/d63ecde52c40996d4da255a2ad9d272645873279))

## [0.71.5](https://github.com/adea-ai/adea/compare/v0.71.4...v0.71.5) (2026-10-01)


### Bug Fixes

* **desktop-updater:** bound update staging and correct signing docs ([#899](https://github.com/adea-ai/adea/issues/899)) ([939f51d](https://github.com/adea-ai/adea/commit/939f51d9818ea27c1d656cbb2df4b473ada0cffb))

## [0.71.4](https://github.com/adea-ai/adea/compare/v0.71.3...v0.71.4) (2026-10-01)


### Maintenance

* **deps:** bump @adea-ai/ui from 0.93.2 to 0.95.0 ([#892](https://github.com/adea-ai/adea/issues/892)) ([cf7a496](https://github.com/adea-ai/adea/commit/cf7a496604fd4c27c8218ef5d5c7a05a6a1c9f33))

## [0.71.3](https://github.com/adea-ai/adea/compare/v0.71.2...v0.71.3) (2026-10-01)


### Bug Fixes

* **deps:** update external major dependencies (major) ([#883](https://github.com/adea-ai/adea/issues/883)) ([67fb9f3](https://github.com/adea-ai/adea/commit/67fb9f393998fd493c9706617c1b1267f3c2b03d))


### Maintenance

* **dev-view:** adopt shared accessible file tree ([#872](https://github.com/adea-ai/adea/issues/872)) ([1163779](https://github.com/adea-ai/adea/commit/1163779482722dedba6a50da63c638200ba9d1bb))

## [0.71.2](https://github.com/adea-ai/adea/compare/v0.71.1...v0.71.2) (2026-10-01)


### Maintenance

* **dev-view:** consume shared sidebar and archive components ([#853](https://github.com/adea-ai/adea/issues/853)) ([0bf084c](https://github.com/adea-ai/adea/commit/0bf084c514146b133d8d627311ccc5bd77f42ab4))

## [0.71.1](https://github.com/adea-ai/adea/compare/v0.71.0...v0.71.1) (2026-10-01)


### Maintenance

* **deps:** bump @adea-ai/ui from 0.89.2 to 0.93.2 ([#886](https://github.com/adea-ai/adea/issues/886)) ([8c5c9d3](https://github.com/adea-ai/adea/commit/8c5c9d366e5b27c0c8f9d450bd7e29011f8e3989))

## [0.71.0](https://github.com/adea-ai/adea/compare/v0.70.14...v0.71.0) (2026-10-01)


### Features

* **dev-view:** adopt atomic chat composer ([#876](https://github.com/adea-ai/adea/issues/876)) ([5db1625](https://github.com/adea-ai/adea/commit/5db16258a785f9e89e04f083b02f278a3db24d1a))

## [0.70.14](https://github.com/adea-ai/adea/compare/v0.70.13...v0.70.14) (2026-10-01)


### Maintenance

* **workspace-ui:** consume shared rail and account menu ([#855](https://github.com/adea-ai/adea/issues/855)) ([e094afd](https://github.com/adea-ai/adea/commit/e094afd2558774a1e21f898552977ede1e8373fd))

## [0.70.13](https://github.com/adea-ai/adea/compare/v0.70.12...v0.70.13) (2026-10-01)


### Bug Fixes

* **workspace-ui:** wire search keys to cmdk's active-option contract ([39c0ae6](https://github.com/adea-ai/adea/commit/39c0ae6eb6f00e3b2e47cdc8bf697cc9d00d9a45))

## [0.70.12](https://github.com/adea-ai/adea/compare/v0.70.11...v0.70.12) (2026-10-01)


### Maintenance

* **workspace-ui:** adopt shared catalog browser ([#856](https://github.com/adea-ai/adea/issues/856)) ([dd5fac8](https://github.com/adea-ai/adea/commit/dd5fac852cc035def887debcc28709d91863f862))

## [0.70.11](https://github.com/adea-ai/adea/compare/v0.70.10...v0.70.11) (2026-10-01)


### Bug Fixes

* **theme:** enforce published palette authority ([#869](https://github.com/adea-ai/adea/issues/869)) ([60940b4](https://github.com/adea-ai/adea/commit/60940b43f410ecdfc66f04ff6a61c0b345450ea7))
* **ui:** enforce shared class and action contracts ([#854](https://github.com/adea-ai/adea/issues/854)) ([f0f9201](https://github.com/adea-ai/adea/commit/f0f9201f5ed9ca3576935878946a56724a6c4355))

## [0.70.10](https://github.com/adea-ai/adea/compare/v0.70.9...v0.70.10) (2026-10-01)


### Bug Fixes

* **web:** preflight shared UI Lucide dev exports ([#862](https://github.com/adea-ai/adea/issues/862)) ([c554b9f](https://github.com/adea-ai/adea/commit/c554b9f966e9d9b30a2b09546dbe7d76e358f65e))

## [0.70.9](https://github.com/adea-ai/adea/compare/v0.70.8...v0.70.9) (2026-10-01)


### Maintenance

* consume shared App Library controls and action tooltips ([#845](https://github.com/adea-ai/adea/issues/845)) ([ad2d316](https://github.com/adea-ai/adea/commit/ad2d31633eae31902b75b0d905a6168fd16158e2))

## [0.70.8](https://github.com/adea-ai/adea/compare/v0.70.7...v0.70.8) (2026-10-01)


### Maintenance

* **workspace-ui:** adopt shared UI primitives ([#847](https://github.com/adea-ai/adea/issues/847)) ([31dcae1](https://github.com/adea-ai/adea/commit/31dcae166eb7a7d4da55635c1b213663ca555a99))

## [0.70.7](https://github.com/adea-ai/adea/compare/v0.70.6...v0.70.7) (2026-10-01)


### Maintenance

* **deps:** update the design system to themes 0.8.6 and ui 0.89.2 ([#871](https://github.com/adea-ai/adea/issues/871)) ([21c8d4e](https://github.com/adea-ai/adea/commit/21c8d4e689336a5e0de5beeb878e0318567bc98a))

## [0.70.6](https://github.com/adea-ai/adea/compare/v0.70.5...v0.70.6) (2026-10-01)


### Tests

* realign the visual lane with the shared components from [#831](https://github.com/adea-ai/adea/issues/831) ([#873](https://github.com/adea-ai/adea/issues/873)) ([e06d6b3](https://github.com/adea-ai/adea/commit/e06d6b3bd589eb718fa59e95218a3c4a6dd3f0f7))

## [0.70.5](https://github.com/adea-ai/adea/compare/v0.70.4...v0.70.5) (2026-10-01)


### Maintenance

* **dev-view:** use shared utility controls ([#848](https://github.com/adea-ai/adea/issues/848)) ([403ad68](https://github.com/adea-ai/adea/commit/403ad688bfb0ab1ff27a99465b82e33299233a59))

## [0.70.4](https://github.com/adea-ai/adea/compare/v0.70.3...v0.70.4) (2026-10-01)


### Maintenance

* consume shared conversation and navigation components ([#831](https://github.com/adea-ai/adea/issues/831)) ([9e0cbc1](https://github.com/adea-ai/adea/commit/9e0cbc1c308ad046999d852fc791d83b916b0134))

## [0.70.3](https://github.com/adea-ai/adea/compare/v0.70.2...v0.70.3) (2026-10-01)


### Maintenance

* open Renovate PRs as drafts, group majors, and retire Dependabot ([#865](https://github.com/adea-ai/adea/issues/865)) ([d2a57a6](https://github.com/adea-ai/adea/commit/d2a57a6cb8e862d2d9af7aa5ac6eafbe95ca19ec))

## [0.70.2](https://github.com/adea-ai/adea/compare/v0.70.1...v0.70.2) (2026-10-01)


### Bug Fixes

* **audio:** declare the @adea-ai/ui dependency ([#860](https://github.com/adea-ai/adea/issues/860)) ([bd123da](https://github.com/adea-ai/adea/commit/bd123da02065ac1725bb812c674529a4781dd6d8))

## [0.70.1](https://github.com/adea-ai/adea/compare/v0.70.0...v0.70.1) (2026-10-01)


### Performance

* **web:** scan imported shared UI sources selectively ([#846](https://github.com/adea-ai/adea/issues/846)) ([e67fee4](https://github.com/adea-ai/adea/commit/e67fee4e4d6508a3297ee31f53d2dad70d4152fd))

## [0.70.0](https://github.com/adea-ai/adea/compare/v0.69.10...v0.70.0) (2026-09-30)


### Features

* open shared appearance over the current workspace ([#843](https://github.com/adea-ai/adea/issues/843)) ([864989a](https://github.com/adea-ai/adea/commit/864989aeccd526eae04e27d571604edb59948b3f))
* **packages:** consolidate asset-manifests and spatial-protocol into @adea-ai/spatial ([#851](https://github.com/adea-ai/adea/issues/851)) ([289194b](https://github.com/adea-ai/adea/commit/289194b9f856f64c54ea87ed0525cebf9d31ee3d))


### Maintenance

* **code-foundry:** upgrade runtime to v1.38.1 ([#850](https://github.com/adea-ai/adea/issues/850)) ([79c7155](https://github.com/adea-ai/adea/commit/79c7155108d3faa71c98c81966bec40923c0d986))

## [0.69.10](https://github.com/adea-ai/adea/compare/v0.69.9...v0.69.10) (2026-09-30)


### Bug Fixes

* **deps:** update dependency @adea-ai/ui to v0.89.1 ([#837](https://github.com/adea-ai/adea/issues/837)) ([df2ecaa](https://github.com/adea-ai/adea/commit/df2ecaac5ea3d9f3ada7c4d967c9a77f22a13e19))

## [0.69.9](https://github.com/adea-ai/adea/compare/v0.69.8...v0.69.9) (2026-09-30)


### Maintenance

* **deps:** update dependency gradle to v9 ([#838](https://github.com/adea-ai/adea/issues/838)) ([2d90015](https://github.com/adea-ai/adea/commit/2d90015dd3efce2d8b4c69570a5b88b8b112ece5))

## [0.69.8](https://github.com/adea-ai/adea/compare/v0.69.7...v0.69.8) (2026-09-30)


### Bug Fixes

* **desktop:** watchdog the update download against mid-stream stalls ([#835](https://github.com/adea-ai/adea/issues/835)) ([91b9359](https://github.com/adea-ai/adea/commit/91b9359c686d9d7c9b1ed2e5342d94a6551520f7))

## [0.69.7](https://github.com/adea-ai/adea/compare/v0.69.6...v0.69.7) (2026-09-30)


### Bug Fixes

* **ci:** pick up the cf production-build and diagnostics fixes (code-foundry v1.37.2) ([#833](https://github.com/adea-ai/adea/issues/833)) ([045c938](https://github.com/adea-ai/adea/commit/045c93835f8633173f531be0081d72b66436624c))

## [0.69.6](https://github.com/adea-ai/adea/compare/v0.69.5...v0.69.6) (2026-09-30)


### Bug Fixes

* restore Cloudflare deployment and configure checked dependency updates ([#816](https://github.com/adea-ai/adea/issues/816)) ([962323d](https://github.com/adea-ai/adea/commit/962323d3bcca43fcf0901ee4a45b4c727a5a44cc))

## [0.69.5](https://github.com/adea-ai/adea/compare/v0.69.4...v0.69.5) (2026-09-30)


### Maintenance

* **ui:** consume shared form controls and hardened lint ([#826](https://github.com/adea-ai/adea/issues/826)) ([0b212d1](https://github.com/adea-ai/adea/commit/0b212d100724226cf1cfc7425a99c15f51f9fa87))

## [0.69.4](https://github.com/adea-ai/adea/compare/v0.69.3...v0.69.4) (2026-09-30)


### Maintenance

* **ui:** derive every palette from shared theme authority ([#827](https://github.com/adea-ai/adea/issues/827)) ([7221da1](https://github.com/adea-ai/adea/commit/7221da104ea3772df7c979bc334a0345364a8722))

## [0.69.3](https://github.com/adea-ai/adea/compare/v0.69.2...v0.69.3) (2026-09-30)


### Maintenance

* **workspace:** compose every interactive control from the shared library ([#821](https://github.com/adea-ai/adea/issues/821)) ([a5ad546](https://github.com/adea-ai/adea/commit/a5ad546f7f4263c87cb0cfbaf3def90534c579e7))

## [0.69.2](https://github.com/adea-ai/adea/compare/v0.69.1...v0.69.2) (2026-09-30)


### Maintenance

* consume @adea-ai/ui 0.81.0 — the wrapper rule learns composed primitives ([#823](https://github.com/adea-ai/adea/issues/823)) ([a6e64ea](https://github.com/adea-ai/adea/commit/a6e64ea6c74d0be9207c771f6db5ce96f0d9c6c6))

## [0.69.1](https://github.com/adea-ai/adea/compare/v0.69.0...v0.69.1) (2026-09-30)


### Maintenance

* **code-foundry:** upgrade to v1.36.4 ([#820](https://github.com/adea-ai/adea/issues/820)) ([d3326cd](https://github.com/adea-ai/adea/commit/d3326cd5fb5a8434584bea6c40d10ea4955c29e2))

## [0.69.0](https://github.com/adea-ai/adea/compare/v0.68.2...v0.69.0) (2026-09-30)


### Features

* enforce no-interactive-wrappers — generic elements dressed as controls ([#818](https://github.com/adea-ai/adea/issues/818)) ([0fe5d99](https://github.com/adea-ai/adea/commit/0fe5d994331bcffe99fef27b0549ca633bcca4db))

## [0.68.2](https://github.com/adea-ai/adea/compare/v0.68.1...v0.68.2) (2026-09-30)


### Maintenance

* **workspace:** compose agent status, empty states, avatars, and settings rows from the shared library ([#813](https://github.com/adea-ai/adea/issues/813)) ([0588791](https://github.com/adea-ai/adea/commit/058879168bf3b90cdc8fecfb86c21abd8fab1ed0))

## [0.68.1](https://github.com/adea-ai/adea/compare/v0.68.0...v0.68.1) (2026-09-29)


### Maintenance

* enforce shared-UI usage through the design system lint plugin ([#812](https://github.com/adea-ai/adea/issues/812)) ([bfcca6b](https://github.com/adea-ai/adea/commit/bfcca6b2b55512b20ff7e0329e0fba95468fe177))

## [0.68.0](https://github.com/adea-ai/adea/compare/v0.67.2...v0.68.0) (2026-09-29)


### Features

* **ci:** deploy through the cf CLI ([#808](https://github.com/adea-ai/adea/issues/808)) ([a3b93b3](https://github.com/adea-ai/adea/commit/a3b93b37ce21e727a48fa76f038f83fb50eee33b))

## [0.67.2](https://github.com/adea-ai/adea/compare/v0.67.1...v0.67.2) (2026-09-29)


### Bug Fixes

* **desktop:** recover a stalled update check and bound the API fallback ([#809](https://github.com/adea-ai/adea/issues/809)) ([a57f3ea](https://github.com/adea-ai/adea/commit/a57f3eaa8f006d7b1dd767797dc4900a64ed969b))

## [0.67.1](https://github.com/adea-ai/adea/compare/v0.67.0...v0.67.1) (2026-09-29)


### Bug Fixes

* **workspace:** compose the App Library from the shared list composites ([#805](https://github.com/adea-ai/adea/issues/805)) ([15de6b4](https://github.com/adea-ai/adea/commit/15de6b476077addd34e47c08b50d73b47feb7e9d))

## [0.67.0](https://github.com/adea-ai/adea/compare/v0.66.0...v0.67.0) (2026-09-29)


### Features

* **deploy:** deploy adea-web through the cf CLI ([#804](https://github.com/adea-ai/adea/issues/804)) ([b541d2d](https://github.com/adea-ai/adea/commit/b541d2d0617d3eb6a95151f24db8c70980c5d916))

## [0.66.0](https://github.com/adea-ai/adea/compare/v0.65.2...v0.66.0) (2026-09-29)


### Features

* **appearance:** row-level accent controls, reachable save actions, honest glass, and a real theme library ([#802](https://github.com/adea-ai/adea/issues/802)) ([92c3fb3](https://github.com/adea-ai/adea/commit/92c3fb3f5e03654d6b23f3318b98909e5aa46dc6))

## [0.65.2](https://github.com/adea-ai/adea/compare/v0.65.1...v0.65.2) (2026-09-29)


### Bug Fixes

* **workspace:** size message artifact cards to their content ([#800](https://github.com/adea-ai/adea/issues/800)) ([3978186](https://github.com/adea-ai/adea/commit/397818696f3c706d57a4b0fd828aeed08e879a74))


### Tests

* **dev-view:** root the appearance dialog harness synchronously ([#799](https://github.com/adea-ai/adea/issues/799)) ([8eb9eeb](https://github.com/adea-ai/adea/commit/8eb9eeb8d78767acb6287e76de1ea6d9bd2c8d77))

## [0.65.1](https://github.com/adea-ai/adea/compare/v0.65.0...v0.65.1) (2026-09-28)


### Bug Fixes

* **deps:** consume @adea-ai/ui 0.73.0 (cn class merger) ([#796](https://github.com/adea-ai/adea/issues/796)) ([239d4d9](https://github.com/adea-ai/adea/commit/239d4d9c7a45953db32eb016dc1fdaf74a30c6aa))

## [0.65.0](https://github.com/adea-ai/adea/compare/v0.64.3...v0.65.0) (2026-09-28)


### Features

* **appearance:** offer the published theme catalogue in the appearance editor ([#792](https://github.com/adea-ai/adea/issues/792)) ([8059142](https://github.com/adea-ai/adea/commit/80591429ee04fdad84f3757d7e240c080cd56371))


### Bug Fixes

* **dev-view:** human chat row titles and a clean terminal pane header ([#794](https://github.com/adea-ai/adea/issues/794)) ([e615ed2](https://github.com/adea-ai/adea/commit/e615ed252eecec9c037841521e7d38e9212d96f5))
* **scripts:** keep lucide shim UI resolution stable across bun test load order ([#793](https://github.com/adea-ai/adea/issues/793)) ([251efdb](https://github.com/adea-ai/adea/commit/251efdb9c2d2fa30ea4be69129aa5a252c2ee497))

## [0.64.3](https://github.com/adea-ai/adea/compare/v0.64.2...v0.64.3) (2026-09-28)


### Bug Fixes

* make browser and device controls truthful ([#790](https://github.com/adea-ai/adea/issues/790)) ([170c1e0](https://github.com/adea-ai/adea/commit/170c1e0d9d3c59cea823db83ae90542231ca92e4))

## [0.64.2](https://github.com/adea-ai/adea/compare/v0.64.1...v0.64.2) (2026-09-28)


### Bug Fixes

* **deps:** consume latest shared UI release ([#788](https://github.com/adea-ai/adea/issues/788)) ([cf8c80e](https://github.com/adea-ai/adea/commit/cf8c80e4559e97239e07d4cdcd32922e58d1cab4))

## [0.64.1](https://github.com/adea-ai/adea/compare/v0.64.0...v0.64.1) (2026-09-28)


### Bug Fixes

* **desktop:** display safe updater failure messages ([#786](https://github.com/adea-ai/adea/issues/786)) ([890e639](https://github.com/adea-ai/adea/commit/890e63962dbdcf60af52f6ce6b48747c995a346b))

## [0.64.0](https://github.com/adea-ai/adea/compare/v0.63.2...v0.64.0) (2026-09-28)


### Features

* **workspace:** adopt shared shell and separate app library ([#760](https://github.com/adea-ai/adea/issues/760)) ([5162c7d](https://github.com/adea-ai/adea/commit/5162c7db5178e8801dfa8a609d23511878b3f8fe))

## [0.63.2](https://github.com/adea-ai/adea/compare/v0.63.1...v0.63.2) (2026-09-27)


### Bug Fixes

* make updater check failures retryable ([#783](https://github.com/adea-ai/adea/issues/783)) ([907ef5e](https://github.com/adea-ai/adea/commit/907ef5e8737adc7a0b9a53664f01ab080e401404))

## [0.63.1](https://github.com/adea-ai/adea/compare/v0.63.0...v0.63.1) (2026-09-27)


### Bug Fixes

* **dev-runtime:** fence authenticated terminal connections ([#780](https://github.com/adea-ai/adea/issues/780)) ([e61de79](https://github.com/adea-ai/adea/commit/e61de792345839e8a4389e2e7675fb3f952ce098))

## [0.63.0](https://github.com/adea-ai/adea/compare/v0.62.6...v0.63.0) (2026-09-27)


### Features

* **desktop:** request notifications for harness run transitions ([#779](https://github.com/adea-ai/adea/issues/779)) ([b96fec4](https://github.com/adea-ai/adea/commit/b96fec4a546a69331834170661f8b90b0fc15fc8))

## [0.62.6](https://github.com/adea-ai/adea/compare/v0.62.5...v0.62.6) (2026-09-27)


### Bug Fixes

* **desktop:** preserve heartbeat and resync through stream relay ([#777](https://github.com/adea-ai/adea/issues/777)) ([6ccf188](https://github.com/adea-ai/adea/commit/6ccf188a3026076ce2b828b7fef64d68ccc54630))

## [0.62.5](https://github.com/adea-ai/adea/compare/v0.62.4...v0.62.5) (2026-09-27)


### Bug Fixes

* **desktop:** bound and measure stream relay backlog ([#775](https://github.com/adea-ai/adea/issues/775)) ([ae8fe32](https://github.com/adea-ai/adea/commit/ae8fe32e408cfc38dedec7a6150aeeffc0c0c2a8))

## [0.62.4](https://github.com/adea-ai/adea/compare/v0.62.3...v0.62.4) (2026-09-27)


### Bug Fixes

* **dev-runtime:** relay bounded browser video frames ([#773](https://github.com/adea-ai/adea/issues/773)) ([02de4aa](https://github.com/adea-ai/adea/commit/02de4aaf87dae70bc1e114a6fca43364a2830fef))

## [0.62.3](https://github.com/adea-ai/adea/compare/v0.62.2...v0.62.3) (2026-09-27)


### Bug Fixes

* **workspace-ui:** ignore stale private content ([#771](https://github.com/adea-ai/adea/issues/771)) ([55f84ca](https://github.com/adea-ai/adea/commit/55f84ca9040916d854d87bac22e4445e4a4c726f))

## [0.62.2](https://github.com/adea-ai/adea/compare/v0.62.1...v0.62.2) (2026-09-27)


### Bug Fixes

* **dev-runtime:** resolve devices from verified inventory metadata ([#769](https://github.com/adea-ai/adea/issues/769)) ([ac1b465](https://github.com/adea-ai/adea/commit/ac1b465b5dbff0b0bfb2575c56c0ac8bf3e10b73))

## [0.62.1](https://github.com/adea-ai/adea/compare/v0.62.0...v0.62.1) (2026-09-27)


### Bug Fixes

* **dev-runtime:** isolate responsive inventory and scoped device sessions ([#767](https://github.com/adea-ai/adea/issues/767)) ([1ecc3d7](https://github.com/adea-ai/adea/commit/1ecc3d7fa5648094f8292d2c20d6deba3187c817))

## [0.62.0](https://github.com/adea-ai/adea/compare/v0.61.7...v0.62.0) (2026-09-27)


### Features

* **dev-view:** add selector-based browser inspection ([#765](https://github.com/adea-ai/adea/issues/765)) ([e0a27c8](https://github.com/adea-ai/adea/commit/e0a27c8fc7108da3b5cba658ff841b0fc0ada5b1))

## [0.61.7](https://github.com/adea-ai/adea/compare/v0.61.6...v0.61.7) (2026-09-27)


### Bug Fixes

* navigate browser ports through browser lane ([#763](https://github.com/adea-ai/adea/issues/763)) ([4a81577](https://github.com/adea-ai/adea/commit/4a81577cb6fa0b6f7174b91e7362518d28c2467e))

## [0.61.6](https://github.com/adea-ai/adea/compare/v0.61.5...v0.61.6) (2026-09-27)


### Tests

* avoid repeated full-tree color scans ([#761](https://github.com/adea-ai/adea/issues/761)) ([1466003](https://github.com/adea-ai/adea/commit/14660034d24e47ac4d1f3d4c7cc01a3af50b6730))

## [0.61.5](https://github.com/adea-ai/adea/compare/v0.61.4...v0.61.5) (2026-09-27)


### Bug Fixes

* **ci:** make desktop path selection fail closed ([#758](https://github.com/adea-ai/adea/issues/758)) ([c7b8ae8](https://github.com/adea-ai/adea/commit/c7b8ae80a070c989cb351bdd420213f42cd3b45e))

## [0.61.4](https://github.com/adea-ai/adea/compare/v0.61.3...v0.61.4) (2026-09-26)


### Documentation

* refresh published UI and migration evidence ([#755](https://github.com/adea-ai/adea/issues/755)) ([35075df](https://github.com/adea-ai/adea/commit/35075df64b91d53d7caa6dfb90cfa872a230612f))

## [0.61.3](https://github.com/adea-ai/adea/compare/v0.61.2...v0.61.3) (2026-09-26)


### Documentation

* refresh donor audit release evidence ([#752](https://github.com/adea-ai/adea/issues/752)) ([957c5f3](https://github.com/adea-ai/adea/commit/957c5f38a6dbfc9253be23a918536ad686fe6a96))

## [0.61.2](https://github.com/adea-ai/adea/compare/v0.61.1...v0.61.2) (2026-09-26)


### Documentation

* extend donor ledger with shared UI traceability ([#745](https://github.com/adea-ai/adea/issues/745)) ([c501204](https://github.com/adea-ai/adea/commit/c501204ef84d39985d760bec5bb98897fd6d8afd))

## [0.61.1](https://github.com/adea-ai/adea/compare/v0.61.0...v0.61.1) (2026-09-26)


### Documentation

* **marketplace:** point the consumer contract at the publication branch ([#749](https://github.com/adea-ai/adea/issues/749)) ([a6a7852](https://github.com/adea-ai/adea/commit/a6a78524863ec3a8d8a9056b8088510cde20874a))

## [0.61.0](https://github.com/adea-ai/adea/compare/v0.60.12...v0.61.0) (2026-09-26)


### Features

* **ui:** source built-in palettes from themes package ([#746](https://github.com/adea-ai/adea/issues/746)) ([99aba92](https://github.com/adea-ai/adea/commit/99aba92bc695a2fe7fcc85c6774dfc13a881e981))

## [0.60.12](https://github.com/adea-ai/adea/compare/v0.60.11...v0.60.12) (2026-09-26)


### Bug Fixes

* publish lists can't drift, plugin search stops rebuilding text, tree rows expose structure ([#743](https://github.com/adea-ai/adea/issues/743)) ([c668249](https://github.com/adea-ai/adea/commit/c668249bb0d2d59265e23abd62185ebba48eeb81))

## [0.60.11](https://github.com/adea-ai/adea/compare/v0.60.10...v0.60.11) (2026-09-26)


### Bug Fixes

* **dev-view:** bind Files and Source Control to the session's worktree; keep the catalog on an install failure ([#741](https://github.com/adea-ai/adea/issues/741)) ([54b003b](https://github.com/adea-ai/adea/commit/54b003b94c073edd2d5db0045b1abe0d644318a0))

## [0.60.10](https://github.com/adea-ai/adea/compare/v0.60.9...v0.60.10) (2026-09-26)


### Bug Fixes

* search paging dead-end, task-draft bleed, selection clobber, silent git-status truncation ([#739](https://github.com/adea-ai/adea/issues/739)) ([1a2f181](https://github.com/adea-ai/adea/commit/1a2f18107a85d5fa34be21ced4e6512c5b7855e1))

## [0.60.9](https://github.com/adea-ai/adea/compare/v0.60.8...v0.60.9) (2026-09-26)


### Tests

* mechanise the pane/registry boundary, and drop the dead per-keystroke walk ([#736](https://github.com/adea-ai/adea/issues/736)) ([5a382b7](https://github.com/adea-ai/adea/commit/5a382b769b2846e9f21f312af60287f13f0d71bc))

## [0.60.8](https://github.com/adea-ai/adea/compare/v0.60.7...v0.60.8) (2026-09-26)


### Bug Fixes

* **web:** a foreign Origin cannot vouch for itself, and the allowlist gates desktop sessions ([#731](https://github.com/adea-ai/adea/issues/731)) ([87af7eb](https://github.com/adea-ai/adea/commit/87af7eb8e872eaa496f4f9441404501793a5f431))

## [0.60.7](https://github.com/adea-ai/adea/compare/v0.60.6...v0.60.7) (2026-09-26)


### Performance

* **db:** bound and batch the task list, and index the pending predicate ([#729](https://github.com/adea-ai/adea/issues/729)) ([e8fe2e7](https://github.com/adea-ai/adea/commit/e8fe2e72dc4bb0b3b37d48793049eb938b91deba))

## [0.60.6](https://github.com/adea-ai/adea/compare/v0.60.5...v0.60.6) (2026-09-26)


### Bug Fixes

* **events:** resume the SSE stream with the signed cursor, not the sequence ([#727](https://github.com/adea-ai/adea/issues/727)) ([398db8b](https://github.com/adea-ai/adea/commit/398db8be591a7bc4c6879b8486a5e99449e02f8b))

## [0.60.5](https://github.com/adea-ai/adea/compare/v0.60.4...v0.60.5) (2026-09-26)


### Bug Fixes

* **publish:** stop publishing @adea-ai/ui from this repository ([#724](https://github.com/adea-ai/adea/issues/724)) ([d40ea14](https://github.com/adea-ai/adea/commit/d40ea148afd9fc8d30bc8d463e998f71bc41690d))

## [0.60.4](https://github.com/adea-ai/adea/compare/v0.60.3...v0.60.4) (2026-09-26)


### Performance

* drain the remaining audit findings (polls, quadratic scans, false-pass test) ([#723](https://github.com/adea-ai/adea/issues/723)) ([10a9e99](https://github.com/adea-ai/adea/commit/10a9e99ea19b707af001c01377696b6eca76f292))

## [0.60.3](https://github.com/adea-ai/adea/compare/v0.60.2...v0.60.3) (2026-09-26)


### Performance

* **db:** make mark-all-read a fixed number of round trips ([#721](https://github.com/adea-ai/adea/issues/721)) ([35f83f1](https://github.com/adea-ai/adea/commit/35f83f103f7c313a85947b01897184f6707133ca))

## [0.60.2](https://github.com/adea-ai/adea/compare/v0.60.1...v0.60.2) (2026-09-26)


### Bug Fixes

* **security:** real owner approval for computer-use consent, plus contract-coverage and chat perf ([#714](https://github.com/adea-ai/adea/issues/714)) ([c0003b2](https://github.com/adea-ai/adea/commit/c0003b278e2874e5bccbf5f035502aa4a8c5ff3d))

## [0.60.1](https://github.com/adea-ai/adea/compare/v0.60.0...v0.60.1) (2026-09-25)


### Documentation

* **desktop:** correct the auto-update lane description ([#712](https://github.com/adea-ai/adea/issues/712)) ([21edecc](https://github.com/adea-ai/adea/commit/21edeccb8e413524947fd63a625658db54992f7c))

## [0.60.0](https://github.com/adea-ai/adea/compare/v0.59.5...v0.60.0) (2026-09-25)


### Features

* **db:** persist where a task's execution actually ran ([#710](https://github.com/adea-ai/adea/issues/710)) ([8756813](https://github.com/adea-ai/adea/commit/8756813208302c99e9aae6b55a36c7f2a0f95271))

## [0.59.5](https://github.com/adea-ai/adea/compare/v0.59.4...v0.59.5) (2026-09-25)


### Performance

* **dev-view:** render the file tree as a window, not every visible row ([#708](https://github.com/adea-ai/adea/issues/708)) ([b93f324](https://github.com/adea-ai/adea/commit/b93f3246d3d56c9934eecdb1f688e0405a2dfa47))

## [0.59.4](https://github.com/adea-ai/adea/compare/v0.59.3...v0.59.4) (2026-09-25)


### Documentation

* **specs:** record why a search read carries no cancel handle ([#706](https://github.com/adea-ai/adea/issues/706)) ([bd76380](https://github.com/adea-ai/adea/commit/bd763805a8d6015e18a80c85bd02df707af0001d))

## [0.59.3](https://github.com/adea-ai/adea/compare/v0.59.2...v0.59.3) (2026-09-25)


### Performance

* **marketplace:** stop re-reading the catalog when nothing was published ([#704](https://github.com/adea-ai/adea/issues/704)) ([0fafb70](https://github.com/adea-ai/adea/commit/0fafb70e4699cb85b9bb70c0d9737dc9e020eed3))

## [0.59.2](https://github.com/adea-ai/adea/compare/v0.59.1...v0.59.2) (2026-09-25)


### Bug Fixes

* **marketplace:** stream the catalog read instead of buffering it in the worker ([#702](https://github.com/adea-ai/adea/issues/702)) ([e0c1ec9](https://github.com/adea-ai/adea/commit/e0c1ec948571bb6708ddf1b6e593f17d5f635d3f))

## [0.59.1](https://github.com/adea-ai/adea/compare/v0.59.0...v0.59.1) (2026-09-25)


### Bug Fixes

* **marketplace:** keep the upstream name on index-derived plugins ([#697](https://github.com/adea-ai/adea/issues/697)) ([2f0c502](https://github.com/adea-ai/adea/commit/2f0c5029ec54ccb608d801b49ab1216a1effe482))

## [0.59.0](https://github.com/adea-ai/adea/compare/v0.58.0...v0.59.0) (2026-09-25)


### Features

* **dev-view:** give the file search a surface ([#699](https://github.com/adea-ai/adea/issues/699)) ([9776f76](https://github.com/adea-ai/adea/commit/9776f76637ea437a9b71c399cf9620ade4f24118))

## [0.58.0](https://github.com/adea-ai/adea/compare/v0.57.0...v0.58.0) (2026-09-25)


### Features

* **dev-runtime:** give checkpoint refs a retention bound ([#696](https://github.com/adea-ai/adea/issues/696)) ([f76e89c](https://github.com/adea-ai/adea/commit/f76e89caa919a0325db58d2e925b4884a182d2ae))

## [0.57.0](https://github.com/adea-ai/adea/compare/v0.56.3...v0.57.0) (2026-09-25)


### Features

* **dev-runtime:** let the external-editor handoff land at a position ([#694](https://github.com/adea-ai/adea/issues/694)) ([40259a8](https://github.com/adea-ai/adea/commit/40259a8891d9ed5cf53baf3c8512db9b253c5874))

## [0.56.3](https://github.com/adea-ai/adea/compare/v0.56.2...v0.56.3) (2026-09-25)


### Performance

* **dev-view:** make the listing merge copy-on-write and measure the 100k path ([#692](https://github.com/adea-ai/adea/issues/692)) ([98a1c8b](https://github.com/adea-ai/adea/commit/98a1c8bf0c6538075d2cef1a85190a2f80a5ae56))

## [0.56.2](https://github.com/adea-ai/adea/compare/v0.56.1...v0.56.2) (2026-09-25)


### Performance

* **marketplace:** browse from the published product index ([#686](https://github.com/adea-ai/adea/issues/686)) ([976ea7e](https://github.com/adea-ai/adea/commit/976ea7e311fa9e7d269d352f3ae2524e4df0d942))

## [0.56.1](https://github.com/adea-ai/adea/compare/v0.56.0...v0.56.1) (2026-09-25)


### Tests

* **dev-runtime:** cover the filename and merge edge cases the audit named ([#688](https://github.com/adea-ai/adea/issues/688)) ([4c53ab0](https://github.com/adea-ai/adea/commit/4c53ab0200381808bbac41ca73b1a58e829e3e5c))

## [0.56.0](https://github.com/adea-ai/adea/compare/v0.55.8...v0.56.0) (2026-09-25)


### Features

* **dev-view:** give the cookie import a surface ([#685](https://github.com/adea-ai/adea/issues/685)) ([cd46b21](https://github.com/adea-ai/adea/commit/cd46b21594449624b39a505a2a20d43cf3c3c9b5))

## [0.55.8](https://github.com/adea-ai/adea/compare/v0.55.7...v0.55.8) (2026-09-25)


### Documentation

* **evidence:** describe the home-path check instead of embedding the path ([#683](https://github.com/adea-ai/adea/issues/683)) ([71b13e4](https://github.com/adea-ai/adea/commit/71b13e4a310efa913665a6f2ffe432c2159b763d))

## [0.55.7](https://github.com/adea-ai/adea/compare/v0.55.6...v0.55.7) (2026-09-25)


### Bug Fixes

* **specs:** record the cookie-source operation in the normative contract ([#680](https://github.com/adea-ai/adea/issues/680)) ([6888fd6](https://github.com/adea-ai/adea/commit/6888fd692b532d2db69f7002f038d21da1ab9bff))

## [0.55.6](https://github.com/adea-ai/adea/compare/v0.55.5...v0.55.6) (2026-09-25)


### Tests

* **m12:** close the audit gaps found in the M12 slice review ([#678](https://github.com/adea-ai/adea/issues/678)) ([f6951ca](https://github.com/adea-ai/adea/commit/f6951cafec20ad9f22bb1bd17f5e9bb5fc37e69b))

## [0.55.5](https://github.com/adea-ai/adea/compare/v0.55.4...v0.55.5) (2026-09-25)


### Tests

* **permissions:** cover the section's surface in the web lane ([#667](https://github.com/adea-ai/adea/issues/667)) ([#675](https://github.com/adea-ai/adea/issues/675)) ([b30d5e1](https://github.com/adea-ai/adea/commit/b30d5e1364de778e9f594c8cb87c93f13380c833))

## [0.55.4](https://github.com/adea-ai/adea/compare/v0.55.3...v0.55.4) (2026-09-25)


### Bug Fixes

* **soak:** a stalled stream means silence, not a busy host, and never a zero clock ([#673](https://github.com/adea-ai/adea/issues/673)) ([dd6424c](https://github.com/adea-ai/adea/commit/dd6424ce08a1de90679e2a25be96a8383bc420da))

## [0.55.3](https://github.com/adea-ai/adea/compare/v0.55.2...v0.55.3) (2026-09-24)


### Bug Fixes

* **projects:** the scan walker reports each package's own directory ([#669](https://github.com/adea-ai/adea/issues/669)) ([d946e5a](https://github.com/adea-ai/adea/commit/d946e5a245f9d4eea8990d1c9160b788833a77cd))

## [0.55.2](https://github.com/adea-ai/adea/compare/v0.55.1...v0.55.2) (2026-09-24)


### Bug Fixes

* **appearance:** accent reset, draft-gated actions, and layout feedback ([#664](https://github.com/adea-ai/adea/issues/664)) ([5fd4358](https://github.com/adea-ai/adea/commit/5fd4358f31c93d0f7abdb3a48a1b50bd95405fd1))

## [0.55.1](https://github.com/adea-ai/adea/compare/v0.55.0...v0.55.1) (2026-09-24)


### Bug Fixes

* **soak:** fail on a stalled stream, not on a slow machine; never probe a broken one ([#662](https://github.com/adea-ai/adea/issues/662)) ([dc0cf0a](https://github.com/adea-ai/adea/commit/dc0cf0a0dbfa2f01a09b76757a930168fbe77992))

## [0.55.0](https://github.com/adea-ai/adea/compare/v0.54.2...v0.55.0) (2026-09-24)


### Features

* **appearance:** move the appearance view into settings, drop its rail icon ([#659](https://github.com/adea-ai/adea/issues/659)) ([4aea03e](https://github.com/adea-ai/adea/commit/4aea03eb74b08178247637442abf4b1ea9db2366))

## [0.54.2](https://github.com/adea-ai/adea/compare/v0.54.1...v0.54.2) (2026-09-24)


### Documentation

* **m12:** correct the certification audit — closed slices carried unticked boxes ([#657](https://github.com/adea-ai/adea/issues/657)) ([06a88f8](https://github.com/adea-ai/adea/commit/06a88f897c799fd3ef0c71b019edddba77a3234a))

## [0.54.1](https://github.com/adea-ai/adea/compare/v0.54.0...v0.54.1) (2026-09-24)


### Bug Fixes

* **browser:** read inspected text without building code (CodeQL alert [#21](https://github.com/adea-ai/adea/issues/21)) ([#655](https://github.com/adea-ai/adea/issues/655)) ([77d55e7](https://github.com/adea-ai/adea/commit/77d55e7412610f9bb70eb7bee4a7710466e8cd9e))

## [0.54.0](https://github.com/adea-ai/adea/compare/v0.53.0...v0.54.0) (2026-09-24)


### Features

* **browser:** ship cookie import enabled, prove the packaged runtime reads a real profile ([#610](https://github.com/adea-ai/adea/issues/610)) ([#644](https://github.com/adea-ai/adea/issues/644)) ([c83809a](https://github.com/adea-ai/adea/commit/c83809ae7df7a803ad1afcb82915c97e75500ad2))


### Bug Fixes

* **m12:** compose the owner journey's browser leg from the packaged matrix proof ([#652](https://github.com/adea-ai/adea/issues/652)) ([79a62b2](https://github.com/adea-ai/adea/commit/79a62b2fa53002916be6652573317aaf4d2b64fc))


### Documentation

* **m12:** the [#541](https://github.com/adea-ai/adea/issues/541) certification package for the [#426](https://github.com/adea-ai/adea/issues/426) release gate ([#653](https://github.com/adea-ai/adea/issues/653)) ([5453ab2](https://github.com/adea-ai/adea/commit/5453ab20f03b2c68ae166391b62e0cf09589fca4))

## [0.53.0](https://github.com/adea-ai/adea/compare/v0.52.2...v0.53.0) (2026-09-24)


### Features

* **m12:** packaged usage long-task proof for [#539](https://github.com/adea-ai/adea/issues/539)'s second thread ([#650](https://github.com/adea-ai/adea/issues/650)) ([6b4c1d7](https://github.com/adea-ai/adea/commit/6b4c1d7eb86bfa4cc9f799786497f3c94ac1eba5))

## [0.52.2](https://github.com/adea-ai/adea/compare/v0.52.1...v0.52.2) (2026-09-24)


### Bug Fixes

* **soak:** drain each round boundary so a phase tail cannot be charged to the next round ([#648](https://github.com/adea-ai/adea/issues/648)) ([c3a10e2](https://github.com/adea-ai/adea/commit/c3a10e258c9d41cc835a824c3e290449446d7aa0))

## [0.52.1](https://github.com/adea-ai/adea/compare/v0.52.0...v0.52.1) (2026-09-24)


### Bug Fixes

* **soak:** attribute byte/record failures and stop reporting a phantom round cap ([#645](https://github.com/adea-ai/adea/issues/645)) ([78cb50c](https://github.com/adea-ai/adea/commit/78cb50c1083d74c1d8d850e3da1aa22ca67f7644))

## [0.52.0](https://github.com/adea-ai/adea/compare/v0.51.0...v0.52.0) (2026-09-24)


### Features

* **browser:** make cookie import real — lane profile store + source reader fixes ([#610](https://github.com/adea-ai/adea/issues/610)) ([#641](https://github.com/adea-ai/adea/issues/641)) ([45765b7](https://github.com/adea-ai/adea/commit/45765b7b56f49f53598d29e1337cce4265979b03))


### Tests

* **m10:** pin the ACP history-absence and no-filesystem-path boxes ([#32](https://github.com/adea-ai/adea/issues/32), [#87](https://github.com/adea-ai/adea/issues/87)) ([#639](https://github.com/adea-ai/adea/issues/639)) ([36e021d](https://github.com/adea-ai/adea/commit/36e021dd5172c4d30e005d78282fdab9831b6d34))

## [0.51.0](https://github.com/adea-ai/adea/compare/v0.50.0...v0.51.0) (2026-09-24)


### Features

* **browser:** measure the preview lane for the 30-minute acceptance box ([#637](https://github.com/adea-ai/adea/issues/637)) ([428485e](https://github.com/adea-ai/adea/commit/428485e5b52b057a520a146718cad1c89ee4ff9c))

## [0.50.0](https://github.com/adea-ai/adea/compare/v0.49.1...v0.50.0) (2026-09-23)


### Features

* **browser:** detect and read native browser cookie sources ([#636](https://github.com/adea-ai/adea/issues/636)) ([331e776](https://github.com/adea-ai/adea/commit/331e77675add1f550cb59f4d65f9f31cc53ba033)), closes [#610](https://github.com/adea-ai/adea/issues/610)

## [0.49.1](https://github.com/adea-ai/adea/compare/v0.49.0...v0.49.1) (2026-09-23)


### Documentation

* **m12:** recovery matrix evidence and creator-path hygiene for the release gate ([#635](https://github.com/adea-ai/adea/issues/635)) ([1fd7ad1](https://github.com/adea-ai/adea/commit/1fd7ad1a21d648790c391d5d9e3300b9df5b8313))

## [0.49.0](https://github.com/adea-ai/adea/compare/v0.48.1...v0.49.0) (2026-09-23)


### Features

* **chat:** give execution location a user-visible surface ([#633](https://github.com/adea-ai/adea/issues/633)) ([6d33da8](https://github.com/adea-ai/adea/commit/6d33da818dd4705cfdf4d39ab6464c2a53cc3711))


### Tests

* **chat:** pin the Control Plane decision-resolution contract against drift ([#632](https://github.com/adea-ai/adea/issues/632)) ([74fa6b8](https://github.com/adea-ai/adea/commit/74fa6b80ba0b08bd250acb05eab9b74f0123e9c3)), closes [#36](https://github.com/adea-ai/adea/issues/36)

## [0.48.1](https://github.com/adea-ai/adea/compare/v0.48.0...v0.48.1) (2026-09-23)


### Bug Fixes

* **harness:** the managed-install rollback must not throw its own cleanup ([#629](https://github.com/adea-ai/adea/issues/629)) ([3bd21f2](https://github.com/adea-ai/adea/commit/3bd21f2e99c352da319f31a2fee5473f7dbb2a1f)), closes [#185](https://github.com/adea-ai/adea/issues/185)


### Tests

* **m10:** pin [#85](https://github.com/adea-ai/adea/issues/85)'s two open security boxes — local independence and node restart ([#630](https://github.com/adea-ai/adea/issues/630)) ([4eb0aa5](https://github.com/adea-ai/adea/commit/4eb0aa5335e3fd397cdd800954539ac9b39ce999))

## [0.48.0](https://github.com/adea-ai/adea/compare/v0.47.3...v0.48.0) (2026-09-23)


### Features

* **shell:** default-deny policy for sensitive paths inside an approved root ([#626](https://github.com/adea-ai/adea/issues/626)) ([3d820aa](https://github.com/adea-ai/adea/commit/3d820aac49a469a569a50938a965ddd00ed1de59)), closes [#622](https://github.com/adea-ai/adea/issues/622)

## [0.47.3](https://github.com/adea-ai/adea/compare/v0.47.2...v0.47.3) (2026-09-23)


### Bug Fixes

* **soak:** make the wall-clock budget bind, and fail loudly when it cannot ([#625](https://github.com/adea-ai/adea/issues/625)) ([9be00ad](https://github.com/adea-ai/adea/commit/9be00ad952c14cceb00368fcd99546112901afb6))

## [0.47.2](https://github.com/adea-ai/adea/compare/v0.47.1...v0.47.2) (2026-09-23)


### Tests

* **shell:** pin Agent HQ state survival across component restart and rollback ([#621](https://github.com/adea-ai/adea/issues/621)) ([2c97e97](https://github.com/adea-ai/adea/commit/2c97e97cf69f1bc4bc9ee4c4127f989d66bdcee2))
* **worktrees:** pin environment injection refusal and the output cap ([#620](https://github.com/adea-ai/adea/issues/620)) ([718e334](https://github.com/adea-ai/adea/commit/718e334d451d098625a7c9a2c958a89fb7864007)), closes [#33](https://github.com/adea-ai/adea/issues/33)

## [0.47.1](https://github.com/adea-ai/adea/compare/v0.47.0...v0.47.1) (2026-09-23)


### Maintenance

* **state:** give browser persistence one boundary and one failure policy ([#617](https://github.com/adea-ai/adea/issues/617)) ([353ac9f](https://github.com/adea-ai/adea/commit/353ac9f644b67a3aa841f20d7c42ce345517004a))

## [0.47.0](https://github.com/adea-ai/adea/compare/v0.46.3...v0.47.0) (2026-09-23)


### Features

* **perf:** measure the M15 web/desktop baseline and gate the budgets ([#615](https://github.com/adea-ai/adea/issues/615)) ([4c38738](https://github.com/adea-ai/adea/commit/4c38738c7363e2359c9ef572e4d81a96645aa1ed))

## [0.46.3](https://github.com/adea-ai/adea/compare/v0.46.2...v0.46.3) (2026-09-23)


### Tests

* **remote-content:** tamper a middle ciphertext group so the AEAD is what rejects it ([#613](https://github.com/adea-ai/adea/issues/613)) ([02157e1](https://github.com/adea-ai/adea/commit/02157e12af8bb110b66d27da73bcde319d56fcb5))

## [0.46.2](https://github.com/adea-ai/adea/compare/v0.46.1...v0.46.2) (2026-09-23)


### Bug Fixes

* **dev-runtime:** make a cookie-source read failure typed and pin partition fidelity ([#609](https://github.com/adea-ai/adea/issues/609)) ([f2b22a4](https://github.com/adea-ai/adea/commit/f2b22a41b986c2b199ed6080788861433a31fac9)), closes [#422](https://github.com/adea-ai/adea/issues/422)

## [0.46.1](https://github.com/adea-ai/adea/compare/v0.46.0...v0.46.1) (2026-09-23)


### Bug Fixes

* **a11y:** clear the [#599](https://github.com/adea-ai/adea/issues/599) contrast findings and the [#601](https://github.com/adea-ai/adea/issues/601) selected-tab dialog dismissal ([#604](https://github.com/adea-ai/adea/issues/604)) ([c8a790d](https://github.com/adea-ai/adea/commit/c8a790de8b51ca3916ea660e0c3c0e1261859361))
* **dev-view:** keep the terminal search ordinal honest while stepping ([#606](https://github.com/adea-ai/adea/issues/606)) ([0ba9399](https://github.com/adea-ai/adea/commit/0ba9399f30af39951b80b6e1c791cd0cff1996d6)), closes [#594](https://github.com/adea-ai/adea/issues/594)
* **dev-view:** wire terminal typing to the input queue and load xterm's stylesheet ([#605](https://github.com/adea-ai/adea/issues/605)) ([64ea982](https://github.com/adea-ai/adea/commit/64ea982419dcd7b63f8b04d135ca25ea8b91dd78)), closes [#595](https://github.com/adea-ai/adea/issues/595)
* **terminal:** pace the durable-bridge replay instead of tripping the queue bound ([#608](https://github.com/adea-ai/adea/issues/608)) ([9f25e60](https://github.com/adea-ai/adea/commit/9f25e6077920b67ddbe9787613d4accc19c2f994)), closes [#593](https://github.com/adea-ai/adea/issues/593)

## [0.46.0](https://github.com/adea-ai/adea/compare/v0.45.1...v0.46.0) (2026-09-23)


### Features

* **m12:** browser-matrix real-engine proof, GitHub live-repo pass, PR-intent fix, a11y fixes, snapshot perf, and the M13 packaged chat evidence ([#602](https://github.com/adea-ai/adea/issues/602)) ([39f6164](https://github.com/adea-ai/adea/commit/39f61641f840796cd940ed9ec554030b48e73cb7))

## [0.45.1](https://github.com/adea-ai/adea/compare/v0.45.0...v0.45.1) (2026-09-22)


### Bug Fixes

* **desktop:** accept same-origin subresource fetches without an Origin header ([#590](https://github.com/adea-ai/adea/issues/590)) ([36d45a2](https://github.com/adea-ai/adea/commit/36d45a29f813d784d6c3cfbd122559bdfdfdf459))

## [0.45.0](https://github.com/adea-ai/adea/compare/v0.44.0...v0.45.0) (2026-09-22)


### Features

* integrate the Codex wave — vault SQLite, live CDP browser engine, M13 chat, worktree evidence, and replay-claim binding ([#588](https://github.com/adea-ai/adea/issues/588)) ([71563ca](https://github.com/adea-ai/adea/commit/71563ca169dcae4b6e32d40f9c286a739942f795))

## [0.44.0](https://github.com/adea-ai/adea/compare/v0.43.1...v0.44.0) (2026-09-22)


### Features

* **types:** add execution location policy contract ([#581](https://github.com/adea-ai/adea/issues/581)) ([7d8cfa7](https://github.com/adea-ai/adea/commit/7d8cfa7e0976e92cd8ae9397ef48c3a3fcb0d154))

## [0.43.1](https://github.com/adea-ai/adea/compare/v0.43.0...v0.43.1) (2026-09-22)


### Bug Fixes

* **desktop:** migrate vault key store to Bun.secrets ([#577](https://github.com/adea-ai/adea/issues/577)) ([9288412](https://github.com/adea-ai/adea/commit/92884124d3d39cfee1d790b2d0b9cb2125c13c97))


### Tests

* **desktop:** retain packaged native runtime evidence ([#574](https://github.com/adea-ai/adea/issues/574)) ([1058904](https://github.com/adea-ai/adea/commit/10589041b10f64e5528330c98e7dd9c46fbdbe33))

## [0.43.0](https://github.com/adea-ai/adea/compare/v0.42.0...v0.43.0) (2026-09-22)


### Features

* **content:** add durable encrypted replicas ([#572](https://github.com/adea-ai/adea/issues/572)) ([11c11b6](https://github.com/adea-ai/adea/commit/11c11b62dec2f94ddc60312414360364648ce107))

## [0.42.0](https://github.com/adea-ai/adea/compare/v0.41.0...v0.42.0) (2026-09-22)


### Features

* **remote-content:** add versioned HPKE envelope contract ([#570](https://github.com/adea-ai/adea/issues/570)) ([4a3d9f2](https://github.com/adea-ai/adea/commit/4a3d9f2960389f3e4aba2568fa188c28b7533010))

## [0.41.0](https://github.com/adea-ai/adea/compare/v0.40.5...v0.41.0) (2026-09-22)


### Features

* **chat:** add canonical conversation model ([#552](https://github.com/adea-ai/adea/issues/552)) ([a6646a5](https://github.com/adea-ai/adea/commit/a6646a5e186a92aba71df5fe3dd9247ead5957cd))

## [0.40.5](https://github.com/adea-ai/adea/compare/v0.40.4...v0.40.5) (2026-09-22)


### Bug Fixes

* **desktop:** bind event tokens to channel subscriptions ([#569](https://github.com/adea-ai/adea/issues/569)) ([6b0db9c](https://github.com/adea-ai/adea/commit/6b0db9c9715483ef34593fd6e58292bec4aa22f5))

## [0.40.4](https://github.com/adea-ai/adea/compare/v0.40.3...v0.40.4) (2026-09-22)


### Tests

* **m12:** cover terminal pane and endurance lane ([#553](https://github.com/adea-ai/adea/issues/553)) ([89b9c4a](https://github.com/adea-ai/adea/commit/89b9c4af5b38059669d2aa6d966bec1cefd91477))

## [0.40.3](https://github.com/adea-ai/adea/compare/v0.40.2...v0.40.3) (2026-09-22)


### Bug Fixes

* **desktop:** fail closed on ambiguous keychain errors ([#567](https://github.com/adea-ai/adea/issues/567)) ([8ae4a8c](https://github.com/adea-ai/adea/commit/8ae4a8c186284bee6d61b5eb9e64bbfe104f9fda))

## [0.40.2](https://github.com/adea-ai/adea/compare/v0.40.1...v0.40.2) (2026-09-22)


### Bug Fixes

* **resources:** rotate bounded process samples at scale ([#554](https://github.com/adea-ai/adea/issues/554)) ([1edd517](https://github.com/adea-ai/adea/commit/1edd5172e768fad5464a0686f11988cb3b18e009))

## [0.40.1](https://github.com/adea-ai/adea/compare/v0.40.0...v0.40.1) (2026-09-22)


### Documentation

* **m12:** record shipped sidecar bundle decision ([#549](https://github.com/adea-ai/adea/issues/549)) ([da81504](https://github.com/adea-ai/adea/commit/da81504eda430c640a86a3990bf878a117fb3948))

## [0.40.0](https://github.com/adea-ai/adea/compare/v0.39.0...v0.40.0) (2026-09-22)


### Features

* **m12:** terminal pane experience, on-device usage adapters, provable cleanup facts, and the M13 chat plan ([#544](https://github.com/adea-ai/adea/issues/544)) ([1eedef4](https://github.com/adea-ai/adea/commit/1eedef483db0e68bd1f02ea1737a58b9a1402ffd))

## [0.39.0](https://github.com/adea-ai/adea/compare/v0.38.1...v0.39.0) (2026-09-22)


### Features

* **m12:** stream validator reconciliation, dispatchLocal, status push events, supervision live events, and managed-Pi manifest component ([#529](https://github.com/adea-ai/adea/issues/529)) ([8a37588](https://github.com/adea-ai/adea/commit/8a3758839d88f1011a844d3750c2e06b5d43d89d))

## [0.38.1](https://github.com/adea-ai/adea/compare/v0.38.0...v0.38.1) (2026-09-21)


### Bug Fixes

* **release:** stage the terminal sidecar bundle in the desktop asset lane ([#527](https://github.com/adea-ai/adea/issues/527)) ([f3cfd4b](https://github.com/adea-ai/adea/commit/f3cfd4ba56ba9fcf68d82eafd1e0934dfc0420c8))

## [0.38.0](https://github.com/adea-ai/adea/compare/v0.37.0...v0.38.0) (2026-09-21)


### Features

* **m12:** status watcher construction, managed Pi install lifecycle, packaged boot adoption, and visual-lane determinism ([#525](https://github.com/adea-ai/adea/issues/525)) ([833e598](https://github.com/adea-ai/adea/commit/833e5988abf25afc7485afb36847da8d2f0d0cdf))

## [0.37.0](https://github.com/adea-ai/adea/compare/v0.36.0...v0.37.0) (2026-09-21)


### Features

* **m12:** local consolidation — Dev Runtime supervision, streams, hunk staging, retention GC, and packaged wiring ([#522](https://github.com/adea-ai/adea/issues/522)) ([6fc16ec](https://github.com/adea-ai/adea/commit/6fc16ecf3e6411a1e220e436d8393871766d5b19))

## [0.36.0](https://github.com/adea-ai/adea/compare/v0.35.0...v0.36.0) (2026-09-19)


### Features

* **shell:** git worktree lifecycle service (M12 [#397](https://github.com/adea-ai/adea/issues/397)) ([#517](https://github.com/adea-ai/adea/issues/517)) ([18f776b](https://github.com/adea-ai/adea/commit/18f776b62df2ca108a84e43bac2c68686ea45726))

## [0.35.0](https://github.com/adea-ai/adea/compare/v0.34.0...v0.35.0) (2026-09-19)


### Features

* **terminal:** integrated terminal runtime — Bun PTY, sidecar, transport, replay, UX ([#396](https://github.com/adea-ai/adea/issues/396)) ([#518](https://github.com/adea-ai/adea/issues/518)) ([8e1b274](https://github.com/adea-ai/adea/commit/8e1b274b53eae2d3fd932e76311a42dba0d07bac))

## [0.34.0](https://github.com/adea-ai/adea/compare/v0.33.0...v0.34.0) (2026-09-19)


### Features

* **dev-view:** port the Zeron appearance composition ([#425](https://github.com/adea-ai/adea/issues/425)) ([#516](https://github.com/adea-ai/adea/issues/516)) ([4b36777](https://github.com/adea-ai/adea/commit/4b3677719a090269c099d032f79cde85f3ee0296))

## [0.33.0](https://github.com/adea-ai/adea/compare/v0.32.0...v0.33.0) (2026-09-18)


### Features

* **dev-view:** browser & devices lanes, ports, annotation, and emulators ([#422](https://github.com/adea-ai/adea/issues/422)) ([#514](https://github.com/adea-ai/adea/issues/514)) ([c9de59b](https://github.com/adea-ai/adea/commit/c9de59b30097877108ef98bc0f8e20c648f6aea5))

## [0.32.0](https://github.com/adea-ai/adea/compare/v0.31.1...v0.32.0) (2026-09-18)


### Features

* **desktop:** local harness discovery and RuntimeConnection inventory (M10 [#30](https://github.com/adea-ai/adea/issues/30)) ([#512](https://github.com/adea-ai/adea/issues/512)) ([efa7e19](https://github.com/adea-ai/adea/commit/efa7e194214b86baf2e34e8f08d84e2ebc138eb7))

## [0.31.1](https://github.com/adea-ai/adea/compare/v0.31.0...v0.31.1) (2026-09-18)


### Documentation

* **dev-view:** standing rule — donor visual composition is the visual spec ([#509](https://github.com/adea-ai/adea/issues/509)) ([428f247](https://github.com/adea-ai/adea/commit/428f247b7bf03fd0102100bb311fa2f60fd2c75c))

## [0.31.0](https://github.com/adea-ai/adea/compare/v0.30.0...v0.31.0) (2026-09-18)


### Features

* **shell:** supervise the bundled local component stack (M10 [#185](https://github.com/adea-ai/adea/issues/185)) ([#499](https://github.com/adea-ai/adea/issues/499)) ([c141126](https://github.com/adea-ai/adea/commit/c141126912ad99855da20c123acafc2bc968cd17))

## [0.30.0](https://github.com/adea-ai/adea/compare/v0.29.0...v0.30.0) (2026-09-18)


### Features

* **desktop:** authenticate the shell command channel (M10 [#33](https://github.com/adea-ai/adea/issues/33) / M12 M1 slice) ([#503](https://github.com/adea-ai/adea/issues/503)) ([f337664](https://github.com/adea-ai/adea/commit/f3376644057f3f0bc09de4e34202a44d6ec7aea6))

## [0.29.0](https://github.com/adea-ai/adea/compare/v0.28.0...v0.29.0) (2026-09-18)


### Features

* **dev-view:** M12.11 live appearance, App Library, and rail customization ([#425](https://github.com/adea-ai/adea/issues/425)) ([#504](https://github.com/adea-ai/adea/issues/504)) ([9026b56](https://github.com/adea-ai/adea/commit/9026b565b29cad1aa4bee34ba81cfe6b98a0c580))

## [0.28.0](https://github.com/adea-ai/adea/compare/v0.27.0...v0.28.0) (2026-09-18)


### Features

* **dev-view:** complete M12 shell slots, V2 layout migration, and pane moves ([#501](https://github.com/adea-ai/adea/issues/501)) ([85475af](https://github.com/adea-ai/adea/commit/85475af00503c6d0ad818f34d593af331bf32218)), closes [#395](https://github.com/adea-ai/adea/issues/395)

## [0.27.0](https://github.com/adea-ai/adea/compare/v0.26.20...v0.27.0) (2026-09-18)


### Features

* **dev-runtime:** M10 [#34](https://github.com/adea-ai/adea/issues/34) grants/roots/vault substrate ([#498](https://github.com/adea-ai/adea/issues/498)) ([3568bc9](https://github.com/adea-ai/adea/commit/3568bc9a55b9504c527b21596ee8fd92a750dd57))

## [0.26.20](https://github.com/adea-ai/adea/compare/v0.26.19...v0.26.20) (2026-09-18)


### Documentation

* **dev-view:** close M12 foundation gaps ([#494](https://github.com/adea-ai/adea/issues/494)) ([2b147a3](https://github.com/adea-ai/adea/commit/2b147a3b77395ca2919918f8e60eaccad51bab79))

## [0.26.19](https://github.com/adea-ai/adea/compare/v0.26.18...v0.26.19) (2026-09-18)


### Documentation

* **dev-view:** M12 parallel dispatch plan ([#495](https://github.com/adea-ai/adea/issues/495)) ([ee823f4](https://github.com/adea-ai/adea/commit/ee823f4ad7964b39bc8f856c9cd8d5bc37ecf9d6))

## [0.26.18](https://github.com/adea-ai/adea/compare/v0.26.17...v0.26.18) (2026-09-18)


### Bug Fixes

* complete fleet toolchain alignment ([#492](https://github.com/adea-ai/adea/issues/492)) ([6860f85](https://github.com/adea-ai/adea/commit/6860f8508ddbaf464e7342910ac46b242227ff47))

## [0.26.17](https://github.com/adea-ai/adea/compare/v0.26.16...v0.26.17) (2026-09-18)


### Maintenance

* adopt Code Foundry runtime v1.30.0 ([#488](https://github.com/adea-ai/adea/issues/488)) ([9ef9e12](https://github.com/adea-ai/adea/commit/9ef9e1252f9ea32dc24f654560d5c3134737c250))

## [0.26.16](https://github.com/adea-ai/adea/compare/v0.26.15...v0.26.16) (2026-09-17)


### Maintenance

* point config runtime_ref at v1.29.1 ([#486](https://github.com/adea-ai/adea/issues/486)) ([23b428b](https://github.com/adea-ai/adea/commit/23b428b8c493c87fd175d828d7581baa332dfd1c))

## [0.26.15](https://github.com/adea-ai/adea/compare/v0.26.14...v0.26.15) (2026-09-17)


### Maintenance

* align toolchain with fleet standard ([#484](https://github.com/adea-ai/adea/issues/484)) ([06df638](https://github.com/adea-ai/adea/commit/06df63811cd7ea0d364e78af963177aa28acf72d))

## [0.26.14](https://github.com/adea-ai/adea/compare/v0.26.13...v0.26.14) (2026-09-17)


### Maintenance

* standardize lint and format toolchain ([#482](https://github.com/adea-ai/adea/issues/482)) ([daa3922](https://github.com/adea-ai/adea/commit/daa392248d2d748f66e7af36a0c3e96587f27070))

## [0.26.13](https://github.com/adea-ai/adea/compare/v0.26.12...v0.26.13) (2026-09-17)


### Documentation

* **dev-view:** add CoW-first worktree materialization and dependency-template cache ([#397](https://github.com/adea-ai/adea/issues/397)/[#398](https://github.com/adea-ai/adea/issues/398)/[#424](https://github.com/adea-ai/adea/issues/424)) ([#479](https://github.com/adea-ai/adea/issues/479)) ([085d082](https://github.com/adea-ai/adea/commit/085d0826daec304d5f22ea544b1ba35e756bfcc5))

## [0.26.12](https://github.com/adea-ai/adea/compare/v0.26.11...v0.26.12) (2026-09-16)


### Documentation

* **dev-view:** stage remote RuntimeConnection certification into M14, after chat view ([#475](https://github.com/adea-ai/adea/issues/475)) ([#476](https://github.com/adea-ai/adea/issues/476)) ([e2b81d0](https://github.com/adea-ai/adea/commit/e2b81d03b40013f2f7ceb57bde4daaef4ea4ee56))

## [0.26.11](https://github.com/adea-ai/adea/compare/v0.26.10...v0.26.11) (2026-09-16)


### Documentation

* **dev-view:** return computer use and macOS permissions to M12 scope per owner ([#471](https://github.com/adea-ai/adea/issues/471), [#472](https://github.com/adea-ai/adea/issues/472)) ([#473](https://github.com/adea-ai/adea/issues/473)) ([c00b4fc](https://github.com/adea-ai/adea/commit/c00b4fc996a2f578d572a9696a005b1581488006))

## [0.26.10](https://github.com/adea-ai/adea/compare/v0.26.9...v0.26.10) (2026-09-16)


### Documentation

* **dev-view:** complete M12 contract, donor manifest, and plan boundaries ([#469](https://github.com/adea-ai/adea/issues/469)) ([6eca0b2](https://github.com/adea-ai/adea/commit/6eca0b2e59da21a60119cab0d667e4ca67e62915))

## [0.26.9](https://github.com/adea-ai/adea/compare/v0.26.8...v0.26.9) (2026-09-16)


### Performance

* **web:** thread/search intent prefetch, persistence singleton, switch affordance ([#467](https://github.com/adea-ai/adea/issues/467)) ([8edc122](https://github.com/adea-ai/adea/commit/8edc122810b5cb625d311fb26e8b334af7eefdfb))

## [0.26.8](https://github.com/adea-ai/adea/compare/v0.26.7...v0.26.8) (2026-09-16)


### Performance

* **web:** channel-intent prefetch and router-owned deep links ([#465](https://github.com/adea-ai/adea/issues/465)) ([05ff094](https://github.com/adea-ai/adea/commit/05ff094eeadb4b6f468896065cac76ca00ad0f32))

## [0.26.7](https://github.com/adea-ai/adea/compare/v0.26.6...v0.26.7) (2026-09-16)


### Performance

* **web:** shared event stream, bounded scroll cache, lazy images ([#462](https://github.com/adea-ai/adea/issues/462)) ([0e69c50](https://github.com/adea-ai/adea/commit/0e69c5004a10093e74b443e4ca8425c06be3217d))

## [0.26.6](https://github.com/adea-ai/adea/compare/v0.26.5...v0.26.6) (2026-09-16)


### Performance

* **web:** trim zod locales, dead CSS, and deep-link param consumption ([#461](https://github.com/adea-ai/adea/issues/461)) ([dd21dee](https://github.com/adea-ai/adea/commit/dd21dee17c60178b5d800513adc8abbdc6014218))

## [0.26.5](https://github.com/adea-ai/adea/compare/v0.26.4...v0.26.5) (2026-09-16)


### Performance

* **web:** transcript placeholder data + client bundle budget ([#459](https://github.com/adea-ai/adea/issues/459)) ([53d6167](https://github.com/adea-ai/adea/commit/53d61673086b67a667b400e34f409c4cec23e408))

## [0.26.4](https://github.com/adea-ai/adea/compare/v0.26.3...v0.26.4) (2026-09-16)


### Performance

* **web:** solid-ux audit follow-ups ([#457](https://github.com/adea-ai/adea/issues/457)) ([2a8b24b](https://github.com/adea-ai/adea/commit/2a8b24b54a7956fcc5064942a077c399f22d6e37))

## [0.26.3](https://github.com/adea-ai/adea/compare/v0.26.2...v0.26.3) (2026-09-16)


### Maintenance

* **web:** solid-first rendering and loading audit ([#455](https://github.com/adea-ai/adea/issues/455)) ([6f629ea](https://github.com/adea-ai/adea/commit/6f629ea24eb58aeb564b60500f927e783138b24f))

## [0.26.2](https://github.com/adea-ai/adea/compare/v0.26.1...v0.26.2) (2026-09-16)


### Bug Fixes


## [0.26.1](https://github.com/adea-ai/adea/compare/v0.26.0...v0.26.1) (2026-09-15)


### Bug Fixes

* **web:** de-gate the Plugins dialog for guest sessions ([#451](https://github.com/adea-ai/adea/issues/451)) ([15ff7eb](https://github.com/adea-ai/adea/commit/15ff7eb9b8858808e236cdcb6f42e50aafd72f74))

## [0.26.0](https://github.com/adea-ai/adea/compare/v0.25.17...v0.26.0) (2026-09-15)


### Features

* **dev-view:** add M12 foundation shell ([#447](https://github.com/adea-ai/adea/issues/447)) ([c6f8a32](https://github.com/adea-ai/adea/commit/c6f8a327fdaeb7a2b3764e4ccd8cef7e7dd12f57))

## [0.25.17](https://github.com/adea-ai/adea/compare/v0.25.16...v0.25.17) (2026-09-15)


### Bug Fixes

* **auth:** repair dot damage in pasted email addresses ([#445](https://github.com/adea-ai/adea/issues/445)) ([73e971b](https://github.com/adea-ai/adea/commit/73e971bd9e1ef5aa6080d9a2626ab016300ecef9))

## [0.25.16](https://github.com/adea-ai/adea/compare/v0.25.15...v0.25.16) (2026-09-15)


### Bug Fixes

* **auth:** whitelist the email charset so pasted invisibles can never fail sign-in ([#443](https://github.com/adea-ai/adea/issues/443)) ([b0b17b2](https://github.com/adea-ai/adea/commit/b0b17b21c0fbc5cc31a839a6f1191f0b92a314fc))

## [0.25.15](https://github.com/adea-ai/adea/compare/v0.25.14...v0.25.15) (2026-09-15)


### Bug Fixes

* **web:** stream marketplace catalog reads through the worker unparsed ([#441](https://github.com/adea-ai/adea/issues/441)) ([84e79b4](https://github.com/adea-ai/adea/commit/84e79b4e4c21a5864d58db27aa7d087fc8fdea64))

## [0.25.14](https://github.com/adea-ai/adea/compare/v0.25.13...v0.25.14) (2026-09-15)


### Maintenance

* **lint:** enforce design-system tokens via @shadcn/lint and zero-warning oxlint ([#439](https://github.com/adea-ai/adea/issues/439)) ([f28080b](https://github.com/adea-ai/adea/commit/f28080b460d2ca2995910939a866cf76573cea56))

## [0.25.13](https://github.com/adea-ai/adea/compare/v0.25.12...v0.25.13) (2026-09-15)


### Documentation

* **dev-view:** define M12 implementation contract ([#437](https://github.com/adea-ai/adea/issues/437)) ([1b911c2](https://github.com/adea-ai/adea/commit/1b911c280d8fdc717eb2eedb574ff0d2c1593da0))

## [0.25.12](https://github.com/adea-ai/adea/compare/v0.25.11...v0.25.12) (2026-09-14)


### Maintenance

* **release:** free runner disk space before the desktop build ([#435](https://github.com/adea-ai/adea/issues/435)) ([0a01362](https://github.com/adea-ai/adea/commit/0a01362f7713342e3af7b39427e26bf73dec3c72))

## [0.25.11](https://github.com/adea-ai/adea/compare/v0.25.10...v0.25.11) (2026-09-14)


### Bug Fixes

* **desktop:** extract updates with the bundle's own zig-zstd, not a PATH zstd ([#433](https://github.com/adea-ai/adea/issues/433)) ([ab4242f](https://github.com/adea-ai/adea/commit/ab4242feca93015da5e9d293ef2a05198c1d3bc0))

## [0.25.10](https://github.com/adea-ai/adea/compare/v0.25.9...v0.25.10) (2026-09-14)


### Bug Fixes

* **auth:** accept email addresses carrying invisible Unicode characters ([#431](https://github.com/adea-ai/adea/issues/431)) ([05b7f9c](https://github.com/adea-ai/adea/commit/05b7f9cf2339d11b1babe979e7420e41673352d4))

## [0.25.9](https://github.com/adea-ai/adea/compare/v0.25.8...v0.25.9) (2026-09-14)


### Bug Fixes

* **release:** consume the prebuilt Agent Sim engine pack instead of a clone ([#428](https://github.com/adea-ai/adea/issues/428)) ([1118085](https://github.com/adea-ai/adea/commit/111808592d5a2e3aa375a9d0fa91c81051207527))

## [0.25.8](https://github.com/adea-ai/adea/compare/v0.25.7...v0.25.8) (2026-09-14)


### Bug Fixes

* **workspace-ui:** offer sign-in instead of a retry loop for guest plugin browsing ([#427](https://github.com/adea-ai/adea/issues/427)) ([09ccf9c](https://github.com/adea-ai/adea/commit/09ccf9c4c074f5501077cdba56d02d8025e064c7))

## [0.25.7](https://github.com/adea-ai/adea/compare/v0.25.6...v0.25.7) (2026-09-14)


### Bug Fixes

* **desktop:** report failed updates instead of silently doing nothing ([#420](https://github.com/adea-ai/adea/issues/420)) ([c4f6e92](https://github.com/adea-ai/adea/commit/c4f6e92d7292119766b2ece05c39cc7f0dd010a2))

## [0.25.6](https://github.com/adea-ai/adea/compare/v0.25.5...v0.25.6) (2026-09-14)


### Bug Fixes

* **desktop:** ship the app icon, resolve guest marketplace sessions, guard the sim pack ([#416](https://github.com/adea-ai/adea/issues/416)) ([dc0c395](https://github.com/adea-ai/adea/commit/dc0c395dc374909bb9db11e1cdb5a9485391ed7b))

## [0.25.5](https://github.com/adea-ai/adea/compare/v0.25.4...v0.25.5) (2026-09-14)


### Documentation

* **perf:** record the verified slim-update numbers ([#414](https://github.com/adea-ai/adea/issues/414)) ([c8c5cbb](https://github.com/adea-ai/adea/commit/c8c5cbbf4d9278d18f2063f19132f8f6423ee006))

## [0.25.4](https://github.com/adea-ai/adea/compare/v0.25.3...v0.25.4) (2026-09-14)


### Bug Fixes

* **release:** publish both hash fields so v0.25.2-era shells keep self-updating ([#412](https://github.com/adea-ai/adea/issues/412)) ([2ff44bb](https://github.com/adea-ai/adea/commit/2ff44bbb819c669b34e0b2c2f3b1e49c9d582d67))

## [0.25.3](https://github.com/adea-ai/adea/compare/v0.25.2...v0.25.3) (2026-09-14)


### Bug Fixes

* **release:** hash the CEF framework before the slim staging removes it ([#409](https://github.com/adea-ai/adea/issues/409)) ([27ebcc3](https://github.com/adea-ai/adea/commit/27ebcc3c9d5ddee97857274184ef1594f0d41406))


### Performance

* **desktop:** gate slim updates on the runtime hash, not just CEF ([#411](https://github.com/adea-ai/adea/issues/411)) ([fe2d7f0](https://github.com/adea-ai/adea/commit/fe2d7f0799794568289e237ad74e204c4228e5cd))

## [0.25.2](https://github.com/adea-ai/adea/compare/v0.25.1...v0.25.2) (2026-09-14)


### Performance

* **desktop:** slim self-updates — app layer only when CEF is unchanged ([#407](https://github.com/adea-ai/adea/issues/407)) ([49406f1](https://github.com/adea-ai/adea/commit/49406f1ee65c5db75245c67d57eda340730151bf))

## [0.25.1](https://github.com/adea-ai/adea/compare/v0.25.0...v0.25.1) (2026-09-13)


### Bug Fixes

* **desktop:** clear handoff when installing with no signed update pending ([#406](https://github.com/adea-ai/adea/issues/406)) ([ba78deb](https://github.com/adea-ai/adea/commit/ba78deb2abe53a8d9280f25d10d6fb4f318a13d5))
* **release:** pass the update signing key into the staging step ([#403](https://github.com/adea-ai/adea/issues/403)) ([8347814](https://github.com/adea-ai/adea/commit/834781421639f65b1a50891ec635748a431f6016))
* **release:** verify the signed update feed instead of banning it ([#405](https://github.com/adea-ai/adea/issues/405)) ([334d763](https://github.com/adea-ai/adea/commit/334d7636be650fc7d866d1db00ad023d54463aae))

## [0.25.0](https://github.com/adea-ai/adea/compare/v0.24.0...v0.25.0) (2026-09-13)


### Features

* **desktop:** signed in-app auto-update for the Electrobun shell ([#401](https://github.com/adea-ai/adea/issues/401)) ([931a915](https://github.com/adea-ai/adea/commit/931a915e376e24660d9f597aa4fb6cb1e5dee031))

## [0.24.0](https://github.com/adea-ai/adea/compare/v0.23.3...v0.24.0) (2026-09-13)


### Features

* **desktop:** same-origin cloud proxy, Agent Sim mount, live update check ([#392](https://github.com/adea-ai/adea/issues/392)) ([f4dbb9c](https://github.com/adea-ai/adea/commit/f4dbb9ccae24eed1ce097a529965006bbb060b06))

## [0.23.3](https://github.com/adea-ai/adea/compare/v0.23.2...v0.23.3) (2026-09-13)


### Bug Fixes

* **release:** build and verify real desktop artifacts in the release lane ([#388](https://github.com/adea-ai/adea/issues/388)) ([5c9d82d](https://github.com/adea-ai/adea/commit/5c9d82d8907b0077d247df3c2d80b2a377878dc4))
* **release:** check the staged set for updater manifests, not the electrobun dir ([#390](https://github.com/adea-ai/adea/issues/390)) ([bd29c8e](https://github.com/adea-ai/adea/commit/bd29c8e306f759f2fe6eb1feccd9da2f96ea8228))
* **release:** read the payload listing through herestrings, not pipes ([#391](https://github.com/adea-ai/adea/issues/391)) ([2d3dfd4](https://github.com/adea-ai/adea/commit/2d3dfd403e096a1add81784f9c75702e5e998e0d))

## [0.23.2](https://github.com/adea-ai/adea/compare/v0.23.1...v0.23.2) (2026-09-13)


### Maintenance

* **repo:** drop dead Next build directories from the boundary walkers ([#386](https://github.com/adea-ai/adea/issues/386)) ([085951b](https://github.com/adea-ai/adea/commit/085951b45ae965125174f5724c08e4a918a9870f))

## [0.23.1](https://github.com/adea-ai/adea/compare/v0.23.0...v0.23.1) (2026-09-13)


### Bug Fixes

* **ci:** wire the visual and route regression gates for M9 ([#384](https://github.com/adea-ai/adea/issues/384)) ([15c8f0e](https://github.com/adea-ai/adea/commit/15c8f0ef4190beb80b5ce7588fb1aec07f2dae87))

## [0.23.0](https://github.com/adea-ai/adea/compare/v0.22.2...v0.23.0) (2026-09-13)


### Features

* **ui:** migrate the UI stack to SolidJS on TanStack Start (M6) ([#380](https://github.com/adea-ai/adea/issues/380)) ([5102661](https://github.com/adea-ai/adea/commit/5102661cf5cb00b2a7bce9cb818f209ed288c750))


### Bug Fixes

* **workspace-ui:** restore cached-channel transcripts and split dialog chunks ([#383](https://github.com/adea-ai/adea/issues/383)) ([89aafbd](https://github.com/adea-ai/adea/commit/89aafbd05bd39b26cb22c150f4555106450dc3f1))


### Documentation

* **build:** settle Vite vs Bun with M7 measurements (decision 0008) ([#382](https://github.com/adea-ai/adea/issues/382)) ([fd3f5e2](https://github.com/adea-ai/adea/commit/fd3f5e2e9eff6c429e97194f90df162c199a875b)), closes [#304](https://github.com/adea-ai/adea/issues/304)

## [0.22.2](https://github.com/adea-ai/adea/compare/v0.22.1...v0.22.2) (2026-09-13)


### Maintenance

* **deps:** bump the github-actions group with 2 updates ([#375](https://github.com/adea-ai/adea/issues/375)) ([5345b81](https://github.com/adea-ai/adea/commit/5345b81caa77be4a23e004c8c3527388e0b28bf5))

## [0.22.1](https://github.com/adea-ai/adea/compare/v0.22.0...v0.22.1) (2026-09-13)


### Bug Fixes

* **web:** keep TLS verification on for loopback Worker checks ([#377](https://github.com/adea-ai/adea/issues/377)) ([0f2ff96](https://github.com/adea-ai/adea/commit/0f2ff96b0778ca5c0869cd582e49884336309e4a))

## [0.22.0](https://github.com/adea-ai/adea/compare/v0.21.2...v0.22.0) (2026-09-13)


### Features

* **desktop:** M5 closeout — browser-lane decision (M5.1) and shell benchmark scope (M5.2) ([#373](https://github.com/adea-ai/adea/issues/373)) ([ad6d832](https://github.com/adea-ai/adea/commit/ad6d8323449cd62c631215bb37f90ff605695e0a))


### Maintenance

* **deps:** bump the npm-dependencies group with 4 updates ([#376](https://github.com/adea-ai/adea/issues/376)) ([211c594](https://github.com/adea-ai/adea/commit/211c5941d7ba1f4cab468e9af418ca7d60495280))

## [0.21.2](https://github.com/adea-ai/adea/compare/v0.21.1...v0.21.2) (2026-09-12)


### Maintenance

* **test:** share the lane transport retry and document the node list bound ([#367](https://github.com/adea-ai/adea/issues/367)) ([ad9f07e](https://github.com/adea-ai/adea/commit/ad9f07e23c07e10abde113a3fdcf61efaeaa72c1))

## [0.21.1](https://github.com/adea-ai/adea/compare/v0.21.0...v0.21.1) (2026-09-12)


### Maintenance

* **web,db:** close the runtime-node and stream follow-ups ([#365](https://github.com/adea-ai/adea/issues/365)) ([2d3311c](https://github.com/adea-ai/adea/commit/2d3311c78d613b9b9f0995c487f6f73ebb25bdc3))

## [0.21.0](https://github.com/adea-ai/adea/compare/v0.20.1...v0.21.0) (2026-09-12)


### Features

* **db,web:** RuntimeNode identity, pairing, and host credentials ([#363](https://github.com/adea-ai/adea/issues/363)) ([ac831d4](https://github.com/adea-ai/adea/commit/ac831d49db19868347ab7198a7e19a8ca5fb15d0))

## [0.20.1](https://github.com/adea-ai/adea/compare/v0.20.0...v0.20.1) (2026-09-12)


### Bug Fixes

* **web:** end workspace event streams when the session itself is revoked ([#361](https://github.com/adea-ai/adea/issues/361)) ([aaf9e64](https://github.com/adea-ai/adea/commit/aaf9e6488e9da73ccc748f59fdf506a9544fe727))

## [0.20.0](https://github.com/adea-ai/adea/compare/v0.19.0...v0.20.0) (2026-09-12)


### Features

* **web:** authenticated workspace event stream and realtime cache integration ([#359](https://github.com/adea-ai/adea/issues/359)) ([db186be](https://github.com/adea-ai/adea/commit/db186be6c9a2f57769ae3fa2d373546c96684fdd))

## [0.19.0](https://github.com/adea-ai/adea/compare/v0.18.5...v0.19.0) (2026-09-12)


### Features

* **db:** durable workspace event log with per-workspace sequences and publication records ([#357](https://github.com/adea-ai/adea/issues/357)) ([4fe594f](https://github.com/adea-ai/adea/commit/4fe594f4e3db843449da72bf5c57ff8ee7cc9f6e))

## [0.18.5](https://github.com/adea-ai/adea/compare/v0.18.4...v0.18.5) (2026-09-12)


### Tests

* **web:** repair the workspace E2E gate and run its flow specs in CI ([#355](https://github.com/adea-ai/adea/issues/355)) ([15c4049](https://github.com/adea-ai/adea/commit/15c40492fe7b58c759153eb78a275362d80a6215))

## [0.18.4](https://github.com/adea-ai/adea/compare/v0.18.3...v0.18.4) (2026-09-12)


### Documentation

* **contributing:** name the required checks and why the shell one always runs ([#353](https://github.com/adea-ai/adea/issues/353)) ([3f0ede0](https://github.com/adea-ai/adea/commit/3f0ede0f3b47f4983c9afb91ca3e1167080f86ae))

## [0.18.3](https://github.com/adea-ai/adea/compare/v0.18.2...v0.18.3) (2026-09-12)


### Maintenance

* **ui:** burn down the theme-color baseline and drop the dead shell capability list ([#350](https://github.com/adea-ai/adea/issues/350)) ([0ab42f0](https://github.com/adea-ai/adea/commit/0ab42f0ed17a1bd476832e4854b3fa01184f9710))

## [0.18.2](https://github.com/adea-ai/adea/compare/v0.18.1...v0.18.2) (2026-09-12)


### Maintenance

* **ci:** report the desktop shell check on every pull request ([#349](https://github.com/adea-ai/adea/issues/349)) ([9c57cf6](https://github.com/adea-ai/adea/commit/9c57cf6904afdb526129ac6a09fe6960505f283c))

## [0.18.1](https://github.com/adea-ai/adea/compare/v0.18.0...v0.18.1) (2026-09-12)


### Documentation

* **ui:** per-module specs with a router, and CSS custom properties as the only color surface ([#347](https://github.com/adea-ai/adea/issues/347)) ([9f83b2c](https://github.com/adea-ai/adea/commit/9f83b2cf4b978bbf432b1bcf8778130dd52570cf))

## [0.18.0](https://github.com/adea-ai/adea/compare/v0.17.0...v0.18.0) (2026-09-12)


### Features

* **desktop:** versioned preferences, restored window geometry, and one capability snapshot ([#345](https://github.com/adea-ai/adea/issues/345)) ([94d29ac](https://github.com/adea-ai/adea/commit/94d29acdf3f8f6c66b56653c34980b3c31bb981e))

## [0.17.0](https://github.com/adea-ai/adea/compare/v0.16.0...v0.17.0) (2026-09-12)


### Features

* **desktop:** typed boot pipeline, IPC contract gate, and single cloud origin ([#343](https://github.com/adea-ai/adea/issues/343)) ([e058e1d](https://github.com/adea-ai/adea/commit/e058e1d5caba21233fadc22d0543e247da93016a))

## [0.16.0](https://github.com/adea-ai/adea/compare/v0.15.3...v0.16.0) (2026-09-12)


### Features

* Agent Sim engine loader with entitlement gate, UI styling parity, and width-independent sidebar flow ([#339](https://github.com/adea-ai/adea/issues/339)) ([4aef105](https://github.com/adea-ai/adea/commit/4aef105004ba926de5540362f01938a1c1a7885d))

## [0.15.3](https://github.com/adea-ai/adea/compare/v0.15.2...v0.15.3) (2026-09-12)


### Maintenance

* **code-foundry:** upgrade runtime to v1.28.14 ([#340](https://github.com/adea-ai/adea/issues/340)) ([c8c4dc1](https://github.com/adea-ai/adea/commit/c8c4dc185cd623230506ceefdbce0aa441e06d51))

## [0.15.2](https://github.com/adea-ai/adea/compare/v0.15.1...v0.15.2) (2026-09-11)


### Bug Fixes

* **ci:** align CodeQL Rust shards across both lanes and bump runtime to v1.28.8 ([#328](https://github.com/adea-ai/adea/issues/328)) ([f37101d](https://github.com/adea-ai/adea/commit/f37101d6e51091b34d04f9b4976d373b6f6ebb48))

## [0.15.1](https://github.com/adea-ai/adea/compare/v0.15.0...v0.15.1) (2026-09-11)


### Documentation

* drop stale framework env prefixes from the README ([#329](https://github.com/adea-ai/adea/issues/329)) ([0eac845](https://github.com/adea-ai/adea/commit/0eac845d82bc45bd23df5d7c35400e76e59827bd))

## [0.15.0](https://github.com/adea-ai/adea/compare/v0.14.1...v0.15.0) (2026-09-11)


### ⚠ BREAKING CHANGES

* **web:** complete the TanStack Start migration and remove Next.js ([#324](https://github.com/adea-ai/adea/issues/324))

### Features

* **web:** complete the TanStack Start migration and remove Next.js ([#324](https://github.com/adea-ai/adea/issues/324)) ([ee87314](https://github.com/adea-ai/adea/commit/ee873143143e6113a2e222fe806fc3db39eb0927))


### Bug Fixes

* **auth:** explain sign-in failures and keep deep links through sign-in ([#325](https://github.com/adea-ai/adea/issues/325)) ([c08e2d8](https://github.com/adea-ai/adea/commit/c08e2d8f18a93001e3a8605372220dc09e839858))

## [0.14.1](https://github.com/adea-ai/adea/compare/v0.14.0...v0.14.1) (2026-09-10)


### Maintenance

* **code-foundry:** upgrade runtime to v1.28.4 ([77e1c50](https://github.com/adea-ai/adea/commit/77e1c5072db62c4258673a9afbbf67e15e8684b3))

## [0.14.0](https://github.com/adea-ai/adea/compare/v0.13.2...v0.14.0) (2026-09-09)


### Features

* integrate marketplace Agent Plugins plans ([#316](https://github.com/adea-ai/adea/issues/316)) ([6e96731](https://github.com/adea-ai/adea/commit/6e9673191929ec17a631593285b2ddfadcbaea33))


### Bug Fixes

* **ci:** preserve Bun context for Cloudflare deploys ([#318](https://github.com/adea-ai/adea/issues/318)) ([dd91256](https://github.com/adea-ai/adea/commit/dd9125650cdc1083fb7d11453b935d7736cbc204))

## [0.13.2](https://github.com/adea-ai/adea/compare/v0.13.1...v0.13.2) (2026-09-08)


### Maintenance

* **ci:** upgrade Code Foundry to v1.9.11 ([#314](https://github.com/adea-ai/adea/issues/314)) ([c0c65b3](https://github.com/adea-ai/adea/commit/c0c65b39967f7311d443b41cac3dd0ef13bc661d))

## [0.13.1](https://github.com/adea-ai/adea/compare/v0.13.0...v0.13.1) (2026-09-08)


### Maintenance

* **code-foundry:** upgrade to v1.5.0 ([#312](https://github.com/adea-ai/adea/issues/312)) ([6b4f58a](https://github.com/adea-ai/adea/commit/6b4f58a9aa8bf67704b769ec398d94605b6f2700))

## [0.13.0](https://github.com/adea-ai/adea/compare/v0.12.1...v0.13.0) (2026-09-07)


### Features

* **packages:** publish @adea-ai/spatial-protocol and add registry metadata ([#298](https://github.com/adea-ai/adea/issues/298)) ([dc4b0e8](https://github.com/adea-ai/adea/commit/dc4b0e8d08ad5d4b14221185638969f613d9cd6d))


### Bug Fixes

* **ci:** pin generated callers to the adopted v1.4.1 runtime ([#300](https://github.com/adea-ai/adea/issues/300)) ([8ed999d](https://github.com/adea-ai/adea/commit/8ed999d365534e622ffdefd1a4cf306db63befc4))
* **publish:** resolve workspace: ranges from workspace manifests ([#299](https://github.com/adea-ai/adea/issues/299)) ([e36170e](https://github.com/adea-ai/adea/commit/e36170e9241371b1d35ce9febd1d62fc1f420e65))


### Maintenance

* **code-foundry:** upgrade runtime to v1.4.1 ([#296](https://github.com/adea-ai/adea/issues/296)) ([11b95fb](https://github.com/adea-ai/adea/commit/11b95fbaceaf29d88e4bd6811a09b6f535650370))

## [0.12.1](https://github.com/adea-ai/adea/compare/v0.12.0...v0.12.1) (2026-09-07)


### Maintenance

* **ci:** upgrade code-foundry runtime to v1.3.1 and migrate to oxlint/oxfmt ([#292](https://github.com/adea-ai/adea/issues/292)) ([0a3b113](https://github.com/adea-ai/adea/commit/0a3b113c8f45a9f6bab4a94a4f6d71a871846df6))

## [0.12.0](https://github.com/adea-ai/adea/compare/v0.11.0...v0.12.0) (2026-09-07)


### Features

* **web:** show an early-access notice for accounts outside the allowlist ([#290](https://github.com/adea-ai/adea/issues/290)) ([f9c696a](https://github.com/adea-ai/adea/commit/f9c696ac828f80acd364ce95e4a7f09656fbcc49))

## [0.11.0](https://github.com/adea-ai/adea/compare/v0.10.17...v0.11.0) (2026-09-06)


### Features

* **web:** gate workspace access behind an account email allowlist ([#288](https://github.com/adea-ai/adea/issues/288)) ([4ebfd2c](https://github.com/adea-ai/adea/commit/4ebfd2c4868a4b3f2c20194ae5a068d1a92bf7bd))

## [0.10.17](https://github.com/adea-ai/adea/compare/v0.10.16...v0.10.17) (2026-09-06)


### Documentation

* **desktop:** update the update-channel reference to GitHub Releases ([#286](https://github.com/adea-ai/adea/issues/286)) ([c27ed94](https://github.com/adea-ai/adea/commit/c27ed94226f49285f4f544cbf565fbfa4d140b07))

## [0.10.16](https://github.com/adea-ai/adea/compare/v0.10.15...v0.10.16) (2026-09-06)


### Maintenance

* **ci:** serve desktop updates directly from GitHub Releases ([#284](https://github.com/adea-ai/adea/issues/284)) ([8e47b2c](https://github.com/adea-ai/adea/commit/8e47b2c28340c206606b362f8a5cb29f486c42af))

## [0.10.15](https://github.com/adea-ai/adea/compare/v0.10.14...v0.10.15) (2026-09-06)


### Bug Fixes

* **ci:** verify the updater channel at the R2 source of truth ([#282](https://github.com/adea-ai/adea/issues/282)) ([012996a](https://github.com/adea-ai/adea/commit/012996a1477d883fb11df4b9d780151fc92d267f))

## [0.10.14](https://github.com/adea-ai/adea/compare/v0.10.13...v0.10.14) (2026-09-06)


### Maintenance

* **ci:** run the release pipeline on GitHub-hosted runners ([#280](https://github.com/adea-ai/adea/issues/280)) ([d0e457f](https://github.com/adea-ai/adea/commit/d0e457fee00dd7a371da4e194f372d570cb51fac))

## [0.10.13](https://github.com/adea-ai/adea/compare/v0.10.12...v0.10.13) (2026-09-06)


### Maintenance

* **security:** restore designer entry stubs after history purge ([d4a071c](https://github.com/adea-ai/adea/commit/d4a071c4632a9d32bc16fb8fae3c0c76f17893fa))

## [0.10.12](https://github.com/adea-ai/adea/compare/v0.10.11...v0.10.12) (2026-09-06)


### Maintenance

* **ui:** drop prop catalog and three from published package ([#277](https://github.com/adea-ai/adea/issues/277)) ([f6a2a66](https://github.com/adea-ai/adea/commit/f6a2a660aef51e118b55a11dee8a15923303e0c8))

## [0.10.11](https://github.com/adea-ai/adea/compare/v0.10.10...v0.10.11) (2026-09-06)


### Maintenance

* **ci:** upgrade code-foundry runtime to v1.0.4 ([#275](https://github.com/adea-ai/adea/issues/275)) ([154ddef](https://github.com/adea-ai/adea/commit/154ddefbf232cd745ab84a61d79e424cc28c20c3))

## [0.10.10](https://github.com/adea-ai/adea/compare/v0.10.9...v0.10.10) (2026-09-06)


### Maintenance

* **deps:** pin typescript below 7.x in dependabot ([#272](https://github.com/adea-ai/adea/issues/272)) ([5c24b5f](https://github.com/adea-ai/adea/commit/5c24b5f6fe721c4b6178a6c8b0ddd56064d3aa33))

## [0.10.9](https://github.com/adea-ai/adea/compare/v0.10.8...v0.10.9) (2026-09-06)


### Bug Fixes

* **auth:** rename desktop credential headers and prefixes to adea ([#264](https://github.com/adea-ai/adea/issues/264)) ([7774506](https://github.com/adea-ai/adea/commit/7774506c9ff18818813c9b8a48fe946d2eab5935))
* **ci:** fetch asset pack unconditionally in release matrix ([#237](https://github.com/adea-ai/adea/issues/237)) ([6d98a4a](https://github.com/adea-ai/adea/commit/6d98a4aee575ccb0956936d8731e66ca34bfb62d))
* **ci:** repair lanes while hosted minutes are paused ([#238](https://github.com/adea-ai/adea/issues/238)) ([5a07437](https://github.com/adea-ai/adea/commit/5a0743765cff9ce83f9abcf2f8726d78fa385d8e))
* **ci:** restore tailwind engine, pin capacitor, stabilize e2e ([#269](https://github.com/adea-ai/adea/issues/269)) ([70811ca](https://github.com/adea-ai/adea/commit/70811caf258abd5ec90f2c48a93570fc24bf0277))
* **e2e:** retry designer navigation when the default-scene redirect aborts it ([#232](https://github.com/adea-ai/adea/issues/232)) ([41a42aa](https://github.com/adea-ai/adea/commit/41a42aa1accc9a7c1e8626aa839c7c6912091bc2))
* **packages:** ship built dist in published tarballs ([#252](https://github.com/adea-ai/adea/issues/252)) ([a7eebac](https://github.com/adea-ai/adea/commit/a7eebacb7d25b39f3742cce7607fed10cc16cf35))


### Documentation

* add missing package READMEs and refresh manifest note ([#265](https://github.com/adea-ai/adea/issues/265)) ([30d0b04](https://github.com/adea-ai/adea/commit/30d0b04d287914a07e5146763ecc3f77c87625e0))
* **adr:** lock repository topology, naming, and visibility ([#240](https://github.com/adea-ai/adea/issues/240)) ([7180829](https://github.com/adea-ai/adea/commit/7180829cf2dd5c9ec4d86d3d743b2e94065288d4))
* describe shell/engine split in runbooks ([#255](https://github.com/adea-ai/adea/issues/255)) ([fa28510](https://github.com/adea-ai/adea/commit/fa28510a4ccdf1620a28a83588b5c41bc09b7531))
* follow hyperdrive rename to adea-db ([#262](https://github.com/adea-ai/adea/issues/262)) ([9dcd5e1](https://github.com/adea-ai/adea/commit/9dcd5e1e96557ef147499ad4d4dbb29ee5e7104f))


### Maintenance

* **assets:** harden private pack boundary ahead of open-source plan ([#239](https://github.com/adea-ai/adea/issues/239)) ([8dffc6c](https://github.com/adea-ai/adea/commit/8dffc6c678520a97b7555c3d1e8a9b70a612e4cf))
* **assets:** move binary art to the private adea-ai/assets pack ([#234](https://github.com/adea-ai/adea/issues/234)) ([ffeeb12](https://github.com/adea-ai/adea/commit/ffeeb12a3ebcf64b653d5365e5bc3f886f2eb10c))
* **brand:** rename user-visible Agent HQ strings to Adea ([#257](https://github.com/adea-ai/adea/issues/257)) ([bb68ae0](https://github.com/adea-ai/adea/commit/bb68ae06534e63dfc3312a6addb768454de7fd65))
* **ci:** retrigger worker build after ASSETS_READ_TOKEN provisioning ([#235](https://github.com/adea-ai/adea/issues/235)) ([ce865ca](https://github.com/adea-ai/adea/commit/ce865ca40df3b6aa5952a1836fc484fa11d40a96))
* **ci:** sync code-foundry runtime to v1.0.2 ([#241](https://github.com/adea-ai/adea/issues/241)) ([e875b15](https://github.com/adea-ai/adea/commit/e875b15206b63ef170fa08927450040ca3706e18))
* **ci:** upgrade code-foundry runtime to v1.0.0 ([#236](https://github.com/adea-ai/adea/issues/236)) ([d8014df](https://github.com/adea-ai/adea/commit/d8014df21d78cd520b5c724c8700ad54de424a95))
* **cloudflare:** follow account subdomain to adea-ai.workers.dev ([#260](https://github.com/adea-ai/adea/issues/260)) ([b170930](https://github.com/adea-ai/adea/commit/b17093011dcb6f1c97b8927f9290facc4566370d))
* **cloudflare:** rename worker agent-hq-web to adea-web ([#253](https://github.com/adea-ai/adea/issues/253)) ([6001294](https://github.com/adea-ai/adea/commit/600129453f2301c089b06789c9087cefbc993323))
* **env:** rename AGENT_HQ_* environment contract to ADEA_* ([#254](https://github.com/adea-ai/adea/issues/254)) ([a5b3ade](https://github.com/adea-ai/adea/commit/a5b3adeba52495178d251be0a09ef8e12248cb44))
* **identity:** migrate app identifiers from agent-hq to adea ([#263](https://github.com/adea-ai/adea/issues/263)) ([d7816ea](https://github.com/adea-ai/adea/commit/d7816ea5bf1e6607756e99a79f319787bc3781ff))
* **infra:** point updater channel at adea-desktop-updates bucket ([#259](https://github.com/adea-ai/adea/issues/259)) ([7a51dff](https://github.com/adea-ai/adea/commit/7a51dfffe1f1276b43cfc39cb92365c1d224efd7))
* **infra:** publish updater channel to adea bucket ([#261](https://github.com/adea-ai/adea/issues/261)) ([2f81744](https://github.com/adea-ai/adea/commit/2f8174438537f4f28f2c3943c4a407c7f847a401))
* **infra:** rename release runner labels and state to adea ([#258](https://github.com/adea-ai/adea/issues/258)) ([849ef26](https://github.com/adea-ai/adea/commit/849ef26e3c4263a9c3bca32ba312758c28688bbb))
* **packages:** drop provenance until hosted runners return ([#247](https://github.com/adea-ai/adea/issues/247)) ([64ed61c](https://github.com/adea-ai/adea/commit/64ed61ca317f89b91919d261aabef5deb56460ac))
* **packages:** move workspace scope to [@adea-ai](https://github.com/adea-ai) ([#245](https://github.com/adea-ai/adea/issues/245)) ([e1a89fa](https://github.com/adea-ai/adea/commit/e1a89fab099abc288662cf6b3142c79f704be441))
* **packages:** publish moat-free shared packages to npm ([#244](https://github.com/adea-ai/adea/issues/244)) ([15bb770](https://github.com/adea-ai/adea/commit/15bb770401b81776731740cc58e2fe6a6c9a8105))
* **packages:** retry version check on publish races ([#251](https://github.com/adea-ai/adea/issues/251)) ([8e385ef](https://github.com/adea-ai/adea/commit/8e385ef15174d3f7f832d0cbd1f01e83d6647779))
* **packages:** run publish lane on paused-billing runners ([#246](https://github.com/adea-ai/adea/issues/246)) ([97ea45d](https://github.com/adea-ai/adea/commit/97ea45d4bc30da871e011ef6b85b4af1c9d55f75))
* **packages:** tolerate concurrent publish wins ([#250](https://github.com/adea-ai/adea/issues/250)) ([521a167](https://github.com/adea-ai/adea/commit/521a1673d7eaf861fc104ef877322cb1d71ccf3d))
* **packages:** unmark shared packages private for npm publish ([#249](https://github.com/adea-ai/adea/issues/249)) ([cc82fce](https://github.com/adea-ai/adea/commit/cc82fcef932b13ac37b57dbc817579ad17e5b0c2))
* **packages:** use real setup-node pin in publish lane ([#248](https://github.com/adea-ai/adea/issues/248)) ([326ec2d](https://github.com/adea-ai/adea/commit/326ec2d80bbf7e8b817d23326c468c4dbf8418e4))
* point repo slug at adea-ai/adea ([#256](https://github.com/adea-ai/adea/issues/256)) ([6f0c067](https://github.com/adea-ai/adea/commit/6f0c067ab494c2f507dbee3b83a7abf252280ba2))
* prune vercel references (cloudflare-only deploys) ([#243](https://github.com/adea-ai/adea/issues/243)) ([5941f6e](https://github.com/adea-ai/adea/commit/5941f6ec2c35aa46c18934ea084a4cf9a7b6a407))
* **release:** serve desktop updater channel from Cloudflare R2 ([#233](https://github.com/adea-ai/adea/issues/233)) ([558f982](https://github.com/adea-ai/adea/commit/558f9822e3d59c19d3ec11fcd1fe7374482fa697))
* **sim:** cut the engine out of adea into agent-sim ([#242](https://github.com/adea-ai/adea/issues/242)) ([f7f75a6](https://github.com/adea-ai/adea/commit/f7f75a6433cb246b6dfcafa8bd51b0a901195e46))

## [0.10.8](https://github.com/adea-ai/agent-hq/compare/v0.10.7...v0.10.8) (2026-09-05)


### Bug Fixes

* **ci:** define extract_appimage outside the AND-list in runner Dockerfile ([#227](https://github.com/adea-ai/agent-hq/issues/227)) ([f91e5c3](https://github.com/adea-ai/agent-hq/commit/f91e5c3cbe77b3d53bb5e87d9cd60676ba1afcc0))
* **ci:** keep native smoke from dirtying the worktree ([#228](https://github.com/adea-ai/agent-hq/issues/228)) ([e79cb03](https://github.com/adea-ai/agent-hq/commit/e79cb03685ff214f13617422c8930785d29584e7))
* **ci:** resolve release-please scope through the symlink ([#230](https://github.com/adea-ai/agent-hq/issues/230)) ([2b63777](https://github.com/adea-ai/agent-hq/commit/2b63777c6c8da17d19be1546fe578616556a2fd9))
* **ci:** run pinned release-please with node plus NODE_PATH locally ([#229](https://github.com/adea-ai/agent-hq/issues/229)) ([f76d0d9](https://github.com/adea-ai/agent-hq/commit/f76d0d95684e8c855e587a57f948bd46c505ceb2))


### Maintenance

* **ci:** unblock local billing-pause workflow ([#226](https://github.com/adea-ai/agent-hq/issues/226)) ([3b50955](https://github.com/adea-ai/agent-hq/commit/3b50955a4587a3ea4eb0fa9cf47a65fb3dda1259))
* enforce owner-exempt review policy via required check ([#213](https://github.com/adea-ai/agent-hq/issues/213)) ([9f954d6](https://github.com/adea-ai/agent-hq/commit/9f954d698e65a241422dedde081b6969db8a6407))
* stage branch ruleset definitions for future activation ([#214](https://github.com/adea-ai/agent-hq/issues/214)) ([a0f95aa](https://github.com/adea-ai/agent-hq/commit/a0f95aa2e6ed6b6d48083845032f5b2f9a9d037a))

## [0.10.7](https://github.com/adea-ai/agent-hq/compare/v0.10.6...v0.10.7) (2026-09-05)


### Tests

* **e2e:** stop pinning the About dialog to a stale app version ([#224](https://github.com/adea-ai/agent-hq/issues/224)) ([1bf8345](https://github.com/adea-ai/agent-hq/commit/1bf834500616a55ad8a2b49d34a21f6556c2138e))

## [0.10.6](https://github.com/adea-ai/agent-hq/compare/v0.10.5...v0.10.6) (2026-09-05)


### Maintenance

* remove Vercel deployment target; Workers is canonical ([#222](https://github.com/adea-ai/agent-hq/issues/222)) ([5746fe4](https://github.com/adea-ai/agent-hq/commit/5746fe424fdb961c28abb919a63fb311072ac2c9))

## [0.10.5](https://github.com/adea-ai/agent-hq/compare/v0.10.4...v0.10.5) (2026-09-05)


### Bug Fixes

* **ci:** build workspace dependencies before the OpenNext worker build ([3d726c1](https://github.com/adea-ai/agent-hq/commit/3d726c1c7e8b88258264bd324c4d8cac8d76d784))

## [0.10.4](https://github.com/adea-ai/agent-hq/compare/v0.10.3...v0.10.4) (2026-09-05)


### Maintenance

* **ci:** validate Workers Builds with corrected root directory ([7992c7f](https://github.com/adea-ai/agent-hq/commit/7992c7fde950f350a0ad562bb07dc8cc21811c8d))

## [0.10.3](https://github.com/adea-ai/agent-hq/compare/v0.10.2...v0.10.3) (2026-09-05)


### Maintenance

* **ci:** validate Workers Builds after root directory fix ([c9f944a](https://github.com/adea-ai/agent-hq/commit/c9f944a6dbea9a1b1c50af30ac3b186984b15d8b))

## [0.10.2](https://github.com/adea-ai/agent-hq/compare/v0.10.1...v0.10.2) (2026-09-05)


### Maintenance

* **ci:** validate Workers Builds root directory fix ([830c2f7](https://github.com/adea-ai/agent-hq/commit/830c2f7e4573bdbb9c5fc811798d1de5580691cc))

## [0.10.1](https://github.com/adea-ai/agent-hq/compare/v0.10.0...v0.10.1) (2026-09-05)


### Maintenance

* **ci:** validate Workers Builds trigger configuration ([af42d3c](https://github.com/adea-ai/agent-hq/commit/af42d3c35807fdba015f315c081a41cc757fcd28))

## [0.10.0](https://github.com/adea-ai/agent-hq/compare/v0.9.0...v0.10.0) (2026-09-05)


### Features

* **ci:** pink-binder-style Workers Builds trigger for agent-hq-web ([400a473](https://github.com/adea-ai/agent-hq/commit/400a473572cce12c1c01ae7e19e8fb8ec35c4286))

## [0.9.0](https://github.com/adea-ai/agent-hq/compare/v0.8.3...v0.9.0) (2026-09-05)


### Features

* **agents:** complete M2.2 persistent Agent domain and APIs ([#13](https://github.com/adea-ai/agent-hq/issues/13)) ([db02f4b](https://github.com/adea-ai/agent-hq/commit/db02f4b15b00b4e9392950272be81f30b041e229))
* **artifacts:** complete M2.5 metadata and reference model ([#84](https://github.com/adea-ai/agent-hq/issues/84)) ([f471f85](https://github.com/adea-ai/agent-hq/commit/f471f8557de3150e216b34b3f5389fcc978733eb))
* **assets:** flatten character asset layout ([59b839a](https://github.com/adea-ai/agent-hq/commit/59b839a3ec61e5da9fab8801372d4c9d1e490d45))
* **assets:** merge new character and interior libraries ([61b45a1](https://github.com/adea-ai/agent-hq/commit/61b45a17635a0573f34394bd6d80475937402edb))
* **assets:** separate architecture assets ([18a7266](https://github.com/adea-ai/agent-hq/commit/18a72661b1275d56f523e5aa20f7ffa8838e1192))
* **characters:** integrate modular character library ([04919f1](https://github.com/adea-ai/agent-hq/commit/04919f12ac383edf99f9075644211edd4c67433e))
* connect workspace rail and plugin marketplace ([8e914fc](https://github.com/adea-ai/agent-hq/commit/8e914fcc6aebf9ca45867a6d34c403ed42ec69f0))
* **conversations:** complete M2.4 canonical conversation APIs ([#15](https://github.com/adea-ai/agent-hq/issues/15)) ([0176a18](https://github.com/adea-ai/agent-hq/commit/0176a18ebef15f5f9ffb907213b7d25a9ecb0387))
* **desktop:** add encrypted local content authority ([#184](https://github.com/adea-ai/agent-hq/issues/184)) ([99b4c16](https://github.com/adea-ai/agent-hq/commit/99b4c169b93eade10ba29c15e3c2464c2227fce7))
* **interior:** organize props into functional categories ([8cb4c62](https://github.com/adea-ai/agent-hq/commit/8cb4c62a34f9c4e0475cced4da08dd09d980d061))
* **interior:** split broad prop categories ([17eb428](https://github.com/adea-ai/agent-hq/commit/17eb428e2334610f01761f0d3e47cda29fe27737))
* **marketplace:** consume verified registry through control plane ([91eede7](https://github.com/adea-ai/agent-hq/commit/91eede73a4c5c21ad05cee20d179e067e3a61ea5))
* **marketplace:** consume verified registry through control plane ([3eb7d38](https://github.com/adea-ai/agent-hq/commit/3eb7d381dccdc7c4833b6828fae734f9e782ee5e))
* **rooms:** complete M2.1 room domain and APIs ([#12](https://github.com/adea-ai/agent-hq/issues/12)) ([4aea862](https://github.com/adea-ai/agent-hq/commit/4aea8622d0129031152627a327fda99e932ad61e))
* **rooms:** import latest standalone room assets ([7069d79](https://github.com/adea-ai/agent-hq/commit/7069d79a97b48bdc850cee5e9ab3cf94d872b2cc))
* **scene-shell:** add standalone character designer ([00506ba](https://github.com/adea-ai/agent-hq/commit/00506ba74efe5d51cc37ce6c760a138f3c6079eb))
* synchronize Codex plugin marketplace ([e68623a](https://github.com/adea-ai/agent-hq/commit/e68623ad2c8347cca3a915be9d2d0c5f7110cce3))
* **tasks:** complete M2.3 durable Task domain and APIs ([#14](https://github.com/adea-ai/agent-hq/issues/14)) ([d2d6979](https://github.com/adea-ai/agent-hq/commit/d2d697992de8ddff06795b881551660e8f6009ec))
* **web:** build conventional workspace shell ([#16](https://github.com/adea-ai/agent-hq/issues/16)) ([bc96c6b](https://github.com/adea-ai/agent-hq/commit/bc96c6befaffae56c8a319734050fb7e2daa755d))
* **web:** Hyperdrive-first DB resolution with per-request clients ([fee8da3](https://github.com/adea-ai/agent-hq/commit/fee8da325f7edec4e04965310bff92e3dd4f6177))
* **web:** OpenNext Cloudflare Workers scaffolding ([f0c2535](https://github.com/adea-ai/agent-hq/commit/f0c253582c7d49a13b9c71ab6a57860b1ac8a475))
* **web:** Workers-safe scene editor route and Cloudflare runbook ([d6d5faa](https://github.com/adea-ai/agent-hq/commit/d6d5faaf9d0b78113adb973ded2d35e88cf67e55))
* **workspace-ui:** add account menu and grouped settings ([27028b0](https://github.com/adea-ai/agent-hq/commit/27028b038ffa5369afbddbc45e81821327e2ba72))
* **workspace-ui:** refine agent hq about menu ([f46e85e](https://github.com/adea-ai/agent-hq/commit/f46e85ebddbd116e03e420c0a7261bbc05e387b4))
* **workspace:** add search and read state ([#195](https://github.com/adea-ai/agent-hq/issues/195)) ([a856974](https://github.com/adea-ai/agent-hq/commit/a856974590f490360e164af76aacec25659b7446))
* **workspace:** complete M2 product polish ([#196](https://github.com/adea-ai/agent-hq/issues/196)) ([c3c2c67](https://github.com/adea-ai/agent-hq/commit/c3c2c67f9ef0ab92d414be2ed8839c86cf592098))


### Bug Fixes

* **desktop:** declare characters workspace dependency ([9e0701a](https://github.com/adea-ai/agent-hq/commit/9e0701afbec8b4e116b8f3dd2c280d383516d9c5))
* **desktop:** declare characters workspace dependency ([b6895c2](https://github.com/adea-ai/agent-hq/commit/b6895c290c19300927f9aa9c9c55b09940d7d959))
* **marketplace:** harden registry consumer contract ([47f6484](https://github.com/adea-ai/agent-hq/commit/47f6484e1f2b77b4e92b910ec485e46a94311384))
* **release:** install rpm tooling in linux runner ([#190](https://github.com/adea-ai/agent-hq/issues/190)) ([fd0f27c](https://github.com/adea-ai/agent-hq/commit/fd0f27c52f86c7c6584c04df1692f0f85ba0d6fa))
* **release:** limit local cargo parallelism ([#181](https://github.com/adea-ai/agent-hq/issues/181)) ([9a7f235](https://github.com/adea-ai/agent-hq/commit/9a7f2350f62809a9cc26631cd1eda80d57970a6d))
* **release:** serialize cargo in emulated linux fallback ([#183](https://github.com/adea-ai/agent-hq/issues/183)) ([ce5c40d](https://github.com/adea-ai/agent-hq/commit/ce5c40de20dedfaac56eba571d78cdbe8a881cbf))
* **release:** serialize local desktop builds ([#182](https://github.com/adea-ai/agent-hq/issues/182)) ([36a09fe](https://github.com/adea-ai/agent-hq/commit/36a09fec0796ff3e7193806414913dc28e3c3991))
* **release:** skip flaky Linux RPM bundle ([#191](https://github.com/adea-ai/agent-hq/issues/191)) ([ddd1b75](https://github.com/adea-ai/agent-hq/commit/ddd1b756db0861b503a7b02ea3e461537032238c))
* **ui:** align shared workspace surfaces ([9ee6ffd](https://github.com/adea-ai/agent-hq/commit/9ee6ffdc6835c68bd5100cfcdecf0dd6060b420f))
* **ui:** align shared workspace surfaces ([fed8864](https://github.com/adea-ai/agent-hq/commit/fed886400a8d9e3bc006b6388ef11584726c8dbe))
* **web:** defer auth client outside secure contexts ([94de419](https://github.com/adea-ai/agent-hq/commit/94de4190e09739db0be2501bc6ed15d6a7e5fbc6)), closes [#16](https://github.com/adea-ai/agent-hq/issues/16)
* **web:** generate Cloudflare types before build ([#212](https://github.com/adea-ai/agent-hq/issues/212)) ([bd049ab](https://github.com/adea-ai/agent-hq/commit/bd049ab293a90ff0757d1a180a69c5e8c37e3eb7))
* **workspace-ui:** align menus and expose app versions ([f670967](https://github.com/adea-ai/agent-hq/commit/f6709674f83ee48d6698885f9f15bffe8cb6de7b))
* **workspace:** connect chat and virtual room flows ([b166239](https://github.com/adea-ai/agent-hq/commit/b1662396823a69cd5d8bddfa6e56fde7c3c8b07a)), closes [#16](https://github.com/adea-ai/agent-hq/issues/16) [#196](https://github.com/adea-ai/agent-hq/issues/196)


### Performance

* **assets:** compress imported model libraries ([dfbf1cd](https://github.com/adea-ai/agent-hq/commit/dfbf1cdba6e0ea1a18d7671a5989e98b1b339014))
* **characters:** add compact runtime variants and preview studio ([#202](https://github.com/adea-ai/agent-hq/issues/202)) ([d17bdd4](https://github.com/adea-ai/agent-hq/commit/d17bdd44358edba3aba6e8c66544277da19ae89d))
* **characters:** compress reference assets and lazy-load tools ([7d71925](https://github.com/adea-ai/agent-hq/commit/7d71925852d407e3ddfe4a661ebf8a5d85fd24e4))


### Documentation

* reconcile Agent HQ architecture diagrams with canonical source ([2f84a80](https://github.com/adea-ai/agent-hq/commit/2f84a80cf4a7f1ce057568a705c4a032a74f0cce))


### Tests

* complete M1 integration suite coverage ([de95c06](https://github.com/adea-ai/agent-hq/commit/de95c06eb602da94a38094325232a2634f47c41c))
* **marketplace:** assert authenticated install payload ([94aeac7](https://github.com/adea-ai/agent-hq/commit/94aeac713b37a0e9fc58028d0c267b364efb209a))


### CI

* **db:** production migrate workflow for Cloudflare, adea dev roles ([28df828](https://github.com/adea-ai/agent-hq/commit/28df8289c481a015253939e7543ddfc1113e404e))


### Maintenance

* **assets:** add character source references ([d5b5bbf](https://github.com/adea-ai/agent-hq/commit/d5b5bbff32a6f8f019e8f49865f5ad31f6b46cc7))
* **ci:** upgrade Code Foundry to v0.39.0 ([#194](https://github.com/adea-ai/agent-hq/issues/194)) ([adbedcb](https://github.com/adea-ai/agent-hq/commit/adbedcb2ad2474528da64f0e9657dc9240733eb1))
* **deps:** bump the cargo-dependencies group ([#205](https://github.com/adea-ai/agent-hq/issues/205)) ([6776a5d](https://github.com/adea-ai/agent-hq/commit/6776a5d194beb8d44406fb2fa017baa0b9c0078c))
* **deps:** bump the github-actions group with 6 updates ([#204](https://github.com/adea-ai/agent-hq/issues/204)) ([bedaf6d](https://github.com/adea-ai/agent-hq/commit/bedaf6d525647f02da178f90a9ec79f2aca3627a))
* **deps:** bump the npm-dependencies group with 3 updates ([#206](https://github.com/adea-ai/agent-hq/issues/206)) ([c583a32](https://github.com/adea-ai/agent-hq/commit/c583a323be01e4ace69e57bc62f13761bf5ca760))
* standardize interior assets naming ([549257e](https://github.com/adea-ai/agent-hq/commit/549257e34259a4aa68cc80ce5f440c149a2e989f))
* **tooling:** update turbo to 2.10.12 ([8d5df3e](https://github.com/adea-ai/agent-hq/commit/8d5df3e5562dd25a4c85ec9e8767a0f61fca946a))
* update repository references from AndrewM-F to adea-ai ([1f77aea](https://github.com/adea-ai/agent-hq/commit/1f77aeafab3800a1acb60494aa114954d3fd0bb9))
* update repository references from AndrewM-F to adea-ai ([b553c32](https://github.com/adea-ai/agent-hq/commit/b553c32e82886ca17e6a7bfd38a12466e370cb92))
* update repository references from AndrewM-F to adea-ai ([5f3fe1c](https://github.com/adea-ai/agent-hq/commit/5f3fe1c8455053ca28ce1b32432894efaf987152))
* update repository references from AndrewM-F to adea-ai ([#207](https://github.com/adea-ai/agent-hq/issues/207)) ([5d23708](https://github.com/adea-ai/agent-hq/commit/5d23708169d3afdff2e09d75e6174650c091e5c2))

## [0.8.3](https://github.com/AndrewM-F/agent-hq/compare/v0.8.2...v0.8.3) (2026-08-28)


### Bug Fixes

* **hq:** support bundler scene exports ([#177](https://github.com/AndrewM-F/agent-hq/issues/177)) ([c122e2b](https://github.com/AndrewM-F/agent-hq/commit/c122e2ba3bae3f64bdb29f068855d8fdc295c0e7))
* **release:** run release-please with bun ([#179](https://github.com/AndrewM-F/agent-hq/issues/179)) ([9b30ef4](https://github.com/AndrewM-F/agent-hq/commit/9b30ef42e1ac74958eceaff4955dba4dbc7fff65))
* **ui:** normalize next-themes provider props ([#176](https://github.com/AndrewM-F/agent-hq/issues/176)) ([ef1715a](https://github.com/AndrewM-F/agent-hq/commit/ef1715a250854bdc08b6b6ab518b399052df7c07))


### Maintenance

* ignore local bun cache ([#178](https://github.com/AndrewM-F/agent-hq/issues/178)) ([49c1425](https://github.com/AndrewM-F/agent-hq/commit/49c14252326cc4fec40897d31c0587e3e4eeb684))

## [0.8.2](https://github.com/AndrewM-F/agent-hq/compare/v0.8.1...v0.8.2) (2026-08-26)


### Bug Fixes

* **release:** reconfigure stale macos runner ([#173](https://github.com/AndrewM-F/agent-hq/issues/173)) ([42184cc](https://github.com/AndrewM-F/agent-hq/commit/42184ccd14b508c6347cb5fb6ecdf45f098f9019))
* **release:** redact command errors ([#174](https://github.com/AndrewM-F/agent-hq/issues/174)) ([69955cd](https://github.com/AndrewM-F/agent-hq/commit/69955cdc189677e789b70e9bf63ce3f1274a81f2))

## [0.8.1](https://github.com/AndrewM-F/agent-hq/compare/v0.8.0...v0.8.1) (2026-08-26)


### Bug Fixes

* **release:** build desktop dependency graph ([#171](https://github.com/AndrewM-F/agent-hq/issues/171)) ([e824391](https://github.com/AndrewM-F/agent-hq/commit/e82439174729622089041b2f159fa598c29314ed))

## [0.8.0](https://github.com/AndrewM-F/agent-hq/compare/v0.7.2...v0.8.0) (2026-08-26)


### Features

* **desktop:** finalize workspace shell and persistent auth ([#169](https://github.com/AndrewM-F/agent-hq/issues/169)) ([ae16a8a](https://github.com/AndrewM-F/agent-hq/commit/ae16a8a15baf942727b3520b662f62397867bc47))


### Bug Fixes

* **release:** clean disposable local build state ([7dbfaf0](https://github.com/AndrewM-F/agent-hq/commit/7dbfaf04d84598a7fe730a396f66cce55fb89958))
* **release:** remove mac runner registration ([906d318](https://github.com/AndrewM-F/agent-hq/commit/906d318e196db2fab9ba37a9d87d503f6b651e4d))

## [0.7.2](https://github.com/AndrewM-F/agent-hq/compare/v0.7.1...v0.7.2) (2026-08-25)


### Bug Fixes

* **release:** isolate Windows cross-build output ([0f90ae8](https://github.com/AndrewM-F/agent-hq/commit/0f90ae83ddb608025db4cbec4b108e8d73b66ffe))

## [0.7.1](https://github.com/AndrewM-F/agent-hq/compare/v0.7.0...v0.7.1) (2026-08-25)


### Bug Fixes

* **release:** build desktop API client dependency ([12cb390](https://github.com/AndrewM-F/agent-hq/commit/12cb390f63b61b54b89b8893f4256c52006beb02))

## [0.7.0](https://github.com/AndrewM-F/agent-hq/compare/v0.6.11...v0.7.0) (2026-08-25)


### Features

* **workspace:** complete guest-first persistent workspace ([#160](https://github.com/AndrewM-F/agent-hq/issues/160)) ([f247d1d](https://github.com/AndrewM-F/agent-hq/commit/f247d1de31a9a0cd36ec2095e9e9029b525176a1))


### Bug Fixes

* **release:** persist macOS cargo build cache ([#158](https://github.com/AndrewM-F/agent-hq/issues/158)) ([e514c7d](https://github.com/AndrewM-F/agent-hq/commit/e514c7d36af33bff278731152c9c3333efe3b210))
* **release:** provision GNU tar for Pages uploads ([#159](https://github.com/AndrewM-F/agent-hq/issues/159)) ([9f1ce24](https://github.com/AndrewM-F/agent-hq/commit/9f1ce24f7420d27ff3362f508015627edf8c01a2))


### Tests

* **workspace:** cover optional guest persistence flow ([#161](https://github.com/AndrewM-F/agent-hq/issues/161)) ([c0ec609](https://github.com/AndrewM-F/agent-hq/commit/c0ec609480270a653d2d1b6f3efe9e7de66193e1))

## [0.6.11](https://github.com/AndrewM-F/agent-hq/compare/v0.6.10...v0.6.11) (2026-08-25)


### Bug Fixes

* **auth:** complete desktop browser sign-in ([ccfdc07](https://github.com/AndrewM-F/agent-hq/commit/ccfdc07f0f80edc5b647a68d83a138aeee790f58))
* **auth:** complete desktop callback UX ([#156](https://github.com/AndrewM-F/agent-hq/issues/156)) ([cbec3dd](https://github.com/AndrewM-F/agent-hq/commit/cbec3dd97b7138741c247be90ba6c1e9846690ca))

## [0.6.10](https://github.com/AndrewM-F/agent-hq/compare/v0.6.9...v0.6.10) (2026-08-25)


### Bug Fixes

* **release:** consume AppImage runtime flag ([e074a72](https://github.com/AndrewM-F/agent-hq/commit/e074a721602326f9e1bf7d445499992e8e8dfcc7))

## [0.6.9](https://github.com/AndrewM-F/agent-hq/compare/v0.6.8...v0.6.9) (2026-08-25)


### Bug Fixes

* **release:** isolate AppImage source tools ([ad5e988](https://github.com/AndrewM-F/agent-hq/commit/ad5e9886d9e8bec2d0289b941f323789517ffecd))

## [0.6.8](https://github.com/AndrewM-F/agent-hq/compare/v0.6.7...v0.6.8) (2026-08-25)


### Bug Fixes

* **release:** preserve AppImage launchers ([#149](https://github.com/AndrewM-F/agent-hq/issues/149)) ([9ec27b7](https://github.com/AndrewM-F/agent-hq/commit/9ec27b75a38cbc58926daee9b731b88a50a7a23c))

## [0.6.7](https://github.com/AndrewM-F/agent-hq/compare/v0.6.6...v0.6.7) (2026-08-25)


### Bug Fixes

* **release:** package AppImages without FUSE ([#147](https://github.com/AndrewM-F/agent-hq/issues/147)) ([af654f5](https://github.com/AndrewM-F/agent-hq/commit/af654f588ccbd7e8c824ba67b3e836c37b2a3326))

## [0.6.6](https://github.com/AndrewM-F/agent-hq/compare/v0.6.5...v0.6.6) (2026-08-25)


### Bug Fixes

* **release:** install Linux AppImage tools ([8eff9d4](https://github.com/AndrewM-F/agent-hq/commit/8eff9d4f24206f0b47a01a01e1e687c3cc62e398))

## [0.6.5](https://github.com/AndrewM-F/agent-hq/compare/v0.6.4...v0.6.5) (2026-08-25)


### Bug Fixes

* **release:** keep local runners alive for Linux builds ([08465a2](https://github.com/AndrewM-F/agent-hq/commit/08465a27afa99201050c247ce60f10cf03730869))


### Maintenance

* **release:** extend emulated Linux timeout ([5217abf](https://github.com/AndrewM-F/agent-hq/commit/5217abff461111441c1c1f43977ee49bc950cf74))
* **release:** limit emulated Linux build jobs ([01096e6](https://github.com/AndrewM-F/agent-hq/commit/01096e6747fe2d1a0f35a3c51b7171a7cd4a18a3))
* **release:** persist Linux build cache ([e2ef4cd](https://github.com/AndrewM-F/agent-hq/commit/e2ef4cdf8e82fb91818a16c94f7d19e4048d83c5))

## [0.6.4](https://github.com/AndrewM-F/agent-hq/compare/v0.6.3...v0.6.4) (2026-08-24)


### Bug Fixes

* **release:** install unzip in Linux runner ([#136](https://github.com/AndrewM-F/agent-hq/issues/136)) ([6c65402](https://github.com/AndrewM-F/agent-hq/commit/6c6540226c20b50f0be08f7dcab658095dd34dd0))
* **test:** use Metal for macOS browser gates ([6fd28da](https://github.com/AndrewM-F/agent-hq/commit/6fd28da4dfd1acfc23c3df421d3ac4b3c122447c))
* **web:** isolate desktop status bar layout ([495f4f4](https://github.com/AndrewM-F/agent-hq/commit/495f4f46448b7f994112ab8a77e189ee51e42ad2))

## [0.6.3](https://github.com/AndrewM-F/agent-hq/compare/v0.6.2...v0.6.3) (2026-08-24)


### Bug Fixes

* **release:** tolerate transient monitor failures ([#134](https://github.com/AndrewM-F/agent-hq/issues/134)) ([e01f480](https://github.com/AndrewM-F/agent-hq/commit/e01f48011f95a5381d027e6f99e02a7c6d476174))

## [0.6.2](https://github.com/AndrewM-F/agent-hq/compare/v0.6.1...v0.6.2) (2026-08-24)


### Bug Fixes

* **release:** derive desktop version from package ([#128](https://github.com/AndrewM-F/agent-hq/issues/128)) ([91cde97](https://github.com/AndrewM-F/agent-hq/commit/91cde971ba0bb8d341bee38ed608aefc76bb498b))
* **release:** harden local runner bootstrap ([#127](https://github.com/AndrewM-F/agent-hq/issues/127)) ([f634500](https://github.com/AndrewM-F/agent-hq/commit/f634500d38538423d2c0794c799800cc1e519348))
* **release:** keep desktop lockfile versioned ([#132](https://github.com/AndrewM-F/agent-hq/issues/132)) ([4619800](https://github.com/AndrewM-F/agent-hq/commit/4619800730651bfd4a423ed5e532c18414b01d98))

## [0.6.1](https://github.com/AndrewM-F/agent-hq/compare/v0.6.0...v0.6.1) (2026-08-24)


### Bug Fixes

* **release:** support transient local builders ([#125](https://github.com/AndrewM-F/agent-hq/issues/125)) ([963cb11](https://github.com/AndrewM-F/agent-hq/commit/963cb112d545601971b819e8aa18e428fd44230f))


### Maintenance

* **release:** shorten manual command ([#124](https://github.com/AndrewM-F/agent-hq/issues/124)) ([295b5c0](https://github.com/AndrewM-F/agent-hq/commit/295b5c0919cf246d064668baca60efe0ce79d9c1))

## [0.6.0](https://github.com/AndrewM-F/agent-hq/compare/v0.5.0...v0.6.0) (2026-08-24)


### Features

* **auth:** implement desktop authentication boundary ([#119](https://github.com/AndrewM-F/agent-hq/issues/119)) ([e88b365](https://github.com/AndrewM-F/agent-hq/commit/e88b365ce2b0098062f24477b578b275bab60a4b))


### Bug Fixes

* **release:** provide local validation context ([#123](https://github.com/AndrewM-F/agent-hq/issues/123)) ([76f265e](https://github.com/AndrewM-F/agent-hq/commit/76f265e276dda4ff138e2fa8edcb9b041405fca6))
* **release:** run manual release locally ([#121](https://github.com/AndrewM-F/agent-hq/issues/121)) ([1ff6d1c](https://github.com/AndrewM-F/agent-hq/commit/1ff6d1c0c23a7ce58a5dd6c3039dd9f89009275d))


### Tests

* **ci:** parallelize suites and enforce coverage ([#120](https://github.com/AndrewM-F/agent-hq/issues/120)) ([cda950c](https://github.com/AndrewM-F/agent-hq/commit/cda950cb2d63ea71278627224109b7ed96e0a793))


### Maintenance

* **ci:** add reversible billing pause ([#112](https://github.com/AndrewM-F/agent-hq/issues/112)) ([b52e9f3](https://github.com/AndrewM-F/agent-hq/commit/b52e9f308e4f07622b8a0deab208401820658b91))
* **ci:** upgrade Code Foundry to v0.38.0 ([#117](https://github.com/AndrewM-F/agent-hq/issues/117)) ([9aced70](https://github.com/AndrewM-F/agent-hq/commit/9aced70cc56c8ec4e7531afd27535b573129ceb7))
* **github:** apply live label metadata once ([#114](https://github.com/AndrewM-F/agent-hq/issues/114)) ([0119a18](https://github.com/AndrewM-F/agent-hq/commit/0119a188839c7b6bd934037764381c247af3452d))
* **github:** enable cleanup-triggered label update ([#115](https://github.com/AndrewM-F/agent-hq/issues/115)) ([22cfadb](https://github.com/AndrewM-F/agent-hq/commit/22cfadb80217b18493127a59071fd0dbe4cd1ef3))
* **github:** remove one-time label workflow ([#116](https://github.com/AndrewM-F/agent-hq/issues/116)) ([509da7b](https://github.com/AndrewM-F/agent-hq/commit/509da7b6e192d6cf4843f821bfe967b69401d930))

## [0.5.0](https://github.com/AndrewM-F/agent-hq/compare/v0.4.0...v0.5.0) (2026-08-24)


### Features

* **database:** add Drizzle persistence foundation ([#108](https://github.com/AndrewM-F/agent-hq/issues/108)) ([ca93090](https://github.com/AndrewM-F/agent-hq/commit/ca9309020769000b1ee439f138d297c4db941577))

## [0.4.0](https://github.com/AndrewM-F/agent-hq/compare/v0.3.4...v0.4.0) (2026-08-24)


### Features


## [0.3.4](https://github.com/AndrewM-F/agent-hq/compare/v0.3.3...v0.3.4) (2026-08-23)


### Bug Fixes

* **release:** publish private repo desktop updates ([#104](https://github.com/AndrewM-F/agent-hq/issues/104)) ([1edc2b1](https://github.com/AndrewM-F/agent-hq/commit/1edc2b129cb0d9117a3196a80f66eac638c9e7f2))

## [0.3.3](https://github.com/AndrewM-F/agent-hq/compare/v0.3.2...v0.3.3) (2026-08-23)


### Bug Fixes

* **release:** annotate desktop lockfile version ([#103](https://github.com/AndrewM-F/agent-hq/issues/103)) ([8ee99ff](https://github.com/AndrewM-F/agent-hq/commit/8ee99fff23cdc68c4ad4e0e24d50915c878f094f))
* **release:** sync desktop lockfile and formatting ([#101](https://github.com/AndrewM-F/agent-hq/issues/101)) ([6c1f9ee](https://github.com/AndrewM-F/agent-hq/commit/6c1f9ee0929bd1c50475a3cacb0f865eb29b561f))

## [0.3.2](https://github.com/AndrewM-F/agent-hq/compare/v0.3.1...v0.3.2) (2026-08-23)


### Bug Fixes

* **docs:** make label colors unique ([#99](https://github.com/AndrewM-F/agent-hq/issues/99)) ([6ea1cef](https://github.com/AndrewM-F/agent-hq/commit/6ea1cefb08dc56f040f46ccce7c18de285cf1e71))

## [0.3.1](https://github.com/AndrewM-F/agent-hq/compare/v0.3.0...v0.3.1) (2026-08-23)


### Documentation

* version architecture sources and label taxonomy ([#93](https://github.com/AndrewM-F/agent-hq/issues/93)) ([818f101](https://github.com/AndrewM-F/agent-hq/commit/818f101da154997558a8bb9121e9a2f7e9187070))


### Maintenance

* **ci:** pin Code Foundry v0.37.3 ([#97](https://github.com/AndrewM-F/agent-hq/issues/97)) ([207a8b4](https://github.com/AndrewM-F/agent-hq/commit/207a8b4cfe98ca542a63ca912de3080479c604c7))
* **ci:** update Code Foundry to v0.37.2 ([#95](https://github.com/AndrewM-F/agent-hq/issues/95)) ([421da5a](https://github.com/AndrewM-F/agent-hq/commit/421da5a08668f91e573f81c0b1e6f252cd97f947))

## [0.3.0](https://github.com/AndrewM-F/agent-hq/compare/v0.2.1...v0.3.0) (2026-08-23)


### Features

* **desktop:** add status bar, updater dialog, and HQ branding ([aa021b7](https://github.com/AndrewM-F/agent-hq/commit/aa021b70d80ee0e438194ea357ee89be9ef495fb))


### Bug Fixes

* **release:** use exact tags and production desktop URL ([ef530f0](https://github.com/AndrewM-F/agent-hq/commit/ef530f025bc10d9a7fcfeec559adc6277a2c5821))


### CI

* align Code Foundry merge policy ([#88](https://github.com/AndrewM-F/agent-hq/issues/88)) ([6fc4ccc](https://github.com/AndrewM-F/agent-hq/commit/6fc4cccc5b0f893d49e4f2be85c5746712f64c18))

## [0.2.1](https://github.com/AndrewM-F/agent-hq/compare/agent-hq-v0.2.0...agent-hq-v0.2.1) (2026-08-23)


### Bug Fixes

* include Tauri bundle icons ([c5636a7](https://github.com/AndrewM-F/agent-hq/commit/c5636a792163ea8da089cfc205180ca94c007d7a))
* run release version alignment in bash ([#80](https://github.com/AndrewM-F/agent-hq/issues/80)) ([b1a4435](https://github.com/AndrewM-F/agent-hq/commit/b1a4435321198cea2d989cd0a2c195676103a4d5))


### CI

* harden desktop releases and dependency updates ([8869f88](https://github.com/AndrewM-F/agent-hq/commit/8869f884fd1b89d9eeea3f23570fab65b368a8ca))

## [0.2.0](https://github.com/AndrewM-F/agent-hq/compare/agent-hq-v0.1.0...agent-hq-v0.2.0) (2026-08-23)


### Features

* **core:** add shared application contracts and state ([bcd4287](https://github.com/AndrewM-F/agent-hq/commit/bcd428794c570ad618300dfe3a7fb1f2758943dd))
* **core:** exercise shared data and state boundaries ([cdf1041](https://github.com/AndrewM-F/agent-hq/commit/cdf1041265a75871d13006548c69d4725daff1fa))
* **hq:** add bounded camera zoom controls ([44a4723](https://github.com/AndrewM-F/agent-hq/commit/44a47236dd471b26bf6d66e53d2bfe76d6f839df))
* **hq:** keep scenes on the ithappy asset boundary ([029ffe4](https://github.com/AndrewM-F/agent-hq/commit/029ffe483de25ba426670711bbd0cca4fa5e1f2f))
* **hq:** migrate spatial workspace runtime ([7a9315d](https://github.com/AndrewM-F/agent-hq/commit/7a9315d7b0886760257f5901c5f003bab3753a65))
* **hq:** move camera controls to workspace footer ([1405503](https://github.com/AndrewM-F/agent-hq/commit/140550394125ebee4dd0053918fd45eaa49e34b4))
* **hq:** move character selection into account drawer ([442bdd5](https://github.com/AndrewM-F/agent-hq/commit/442bdd5165d7fbf192f9dbb8afe9958648c5e55a))
* **hq:** move room designer to header actions ([9ca064d](https://github.com/AndrewM-F/agent-hq/commit/9ca064d328cc25997a47abc88a0716a38ca63647))
* **hq:** place room designer on secondary header row ([d22155b](https://github.com/AndrewM-F/agent-hq/commit/d22155b0015866d108e6be56b47f21479ea0692e))
* **hq:** restore unified workspace shell ([c5ab15c](https://github.com/AndrewM-F/agent-hq/commit/c5ab15c28b05dac14ef57c48c4284bfee3d4fcd8))
* **hq:** streamline scene controls and overlays ([df956ec](https://github.com/AndrewM-F/agent-hq/commit/df956ec17d9c70b027860c6229dc5e6384719977))
* initialize Agent HQ frontend workspace ([86f307a](https://github.com/AndrewM-F/agent-hq/commit/86f307a9fc7cecb1e2da9f35adb5483fa9d0e6b7))
* **platforms:** add desktop mobile shells and scene core ([8f86371](https://github.com/AndrewM-F/agent-hq/commit/8f863716f1f21537b58b28565ae88963e6b344ef))
* **platforms:** restore native shells and shared config ([6a4ce1c](https://github.com/AndrewM-F/agent-hq/commit/6a4ce1ca4f1e6efd3cd22459382ab5f4711aac54))
* **scene-editor:** restore perspective toolbar toggle ([4818a95](https://github.com/AndrewM-F/agent-hq/commit/4818a95e532eef857f70335e88befdf5fcd8f445))


### Bug Fixes

* **hq:** add breathing room to header selector row ([2c2e588](https://github.com/AndrewM-F/agent-hq/commit/2c2e588845a348f6b22b3f087f2eeb772f234df4))
* **hq:** add top spacing to selector row ([34fceb5](https://github.com/AndrewM-F/agent-hq/commit/34fceb5e89520b7235b5c95c446d4aabe3c4e2a9))
* **hq:** align road and interior scene surfaces ([a908349](https://github.com/AndrewM-F/agent-hq/commit/a908349715639754c2b6a44584a4bcc972e03cdb))
* **hq:** attach editor panels to tool triggers ([c3f9a07](https://github.com/AndrewM-F/agent-hq/commit/c3f9a073a11ecc69ff076b5c578a3f55f103fc02))
* **hq:** complete road sidewalk and wall finish ([7692127](https://github.com/AndrewM-F/agent-hq/commit/7692127108c45a92e22016e18e14bd898de0042e))
* **hq:** extend cement frontage through designer view ([b385530](https://github.com/AndrewM-F/agent-hq/commit/b385530f06c7eb553e1f7fbd2da94070f30b5df9))
* **hq:** frame full fence perimeter ([34ed51a](https://github.com/AndrewM-F/agent-hq/commit/34ed51a3aa155af2c238a676b795df7e4e3b3dd4))
* **hq:** frame street frontage below workspace bar ([603f77f](https://github.com/AndrewM-F/agent-hq/commit/603f77f70e7a6fd0374d8aa9c3eaf3c25bd062fd))
* **hq:** keep camera clear and close fence gate ([8c487a4](https://github.com/AndrewM-F/agent-hq/commit/8c487a4dd1849f4d82396d6fe23cbb88b9243fc8))
* **hq:** keep camera switches in the live scene ([82d7900](https://github.com/AndrewM-F/agent-hq/commit/82d7900649a0310a2c51584fca5cb07345062935))
* **hq:** keep map selectors left in header row ([e5fd68f](https://github.com/AndrewM-F/agent-hq/commit/e5fd68f5e796333e3d26180568ba71bac64fed3f))
* **hq:** raise exterior room walls ([1a6d40c](https://github.com/AndrewM-F/agent-hq/commit/1a6d40c61f1028b6bc3e15e3898485d6bb4b5fe0))
* **hq:** render walls and save editor changes ([5f722ce](https://github.com/AndrewM-F/agent-hq/commit/5f722cee50241b67117ea1f34e23d436b344a247))
* **hq:** restore centered scene framing and cement frontage ([502414a](https://github.com/AndrewM-F/agent-hq/commit/502414a9d24c9e7d611a8db2ed0fd2361c6645cf))
* **hq:** right align room designer with scene selectors ([bdede70](https://github.com/AndrewM-F/agent-hq/commit/bdede7074ce371195943edbfb2830141016ca80f))
* **hq:** stabilize scene loading callbacks ([7d9a2b7](https://github.com/AndrewM-F/agent-hq/commit/7d9a2b765d7eae9889292673028fd4d9700fbfdc))
* **hq:** use environment loading fallback ([51f5221](https://github.com/AndrewM-F/agent-hq/commit/51f5221b594b413d80356cdb4c5a93bce80dfb7d))
* resolve performance review comments ([a8d9b3a](https://github.com/AndrewM-F/agent-hq/commit/a8d9b3a70ca1651052c00f1f8fe36c3caf78edf2))
* **room-designer:** hide inactive reset action ([dafc1de](https://github.com/AndrewM-F/agent-hq/commit/dafc1de791dc3f925e6ac599cb445b574caced34))
* **scene-shell:** clean shared collider imports ([855ce46](https://github.com/AndrewM-F/agent-hq/commit/855ce46498bbef13d23451b4ff0d17d98ad0f231))
* **ui:** align room designer action variants ([b593c14](https://github.com/AndrewM-F/agent-hq/commit/b593c1405c79b1af79108d95bd489726f817a919))
* **ui:** keep touch actions focused on jump ([2682db3](https://github.com/AndrewM-F/agent-hq/commit/2682db34d12c535e5197adb690d1b29797918abe))


### Performance

* add measurable HQ runtime and validation gates ([fa2e36e](https://github.com/AndrewM-F/agent-hq/commit/fa2e36e7769af2cb57b353074e1caf704091b5e1))
* add scene load cancellation and asset budgets ([21044ac](https://github.com/AndrewM-F/agent-hq/commit/21044ac7b7844a1fec0f931646b1fb18aabb7004))
* **assets:** serve HQ materials as WebP ([58033b0](https://github.com/AndrewM-F/agent-hq/commit/58033b0a8e943556666fd108a263bcc51f90a83b))
* compress runtime character and landscape assets ([5d7e1fe](https://github.com/AndrewM-F/agent-hq/commit/5d7e1fedca322e072d849893948a7e33c1da9b50))
* **hq:** reuse scene materials ([a060e84](https://github.com/AndrewM-F/agent-hq/commit/a060e844ee147678f1e7fcc7464b48d90beccf6a))
* **hq:** scale client state and scene runtime ([e8fdadf](https://github.com/AndrewM-F/agent-hq/commit/e8fdadfd291930a33f756e29298143babef94362))
* instrument HQ runtime and validation gates ([69466a3](https://github.com/AndrewM-F/agent-hq/commit/69466a366024e7238282b917bcae5e889de976c2))
* **interior:** keep field runtime out of root entrypoint ([77c6b5e](https://github.com/AndrewM-F/agent-hq/commit/77c6b5e3ef9af7d3d09da26081cddc94cf8b1137))
* optimize HQ scene foundation ([93fc2cb](https://github.com/AndrewM-F/agent-hq/commit/93fc2cb25aa9fb30c86cbbd61a98a600c3acd0c5))
* restore native smoke builds and basis normal maps ([c3f2b66](https://github.com/AndrewM-F/agent-hq/commit/c3f2b6678d202bb32ec36a32e11098536df4b7e1))
* **scene-shell:** share room placement loading ([d40cb22](https://github.com/AndrewM-F/agent-hq/commit/d40cb22c2a545237f43ff76b88dfb22375f313f0))
* **scene:** defer props and remove api polling ([128b77e](https://github.com/AndrewM-F/agent-hq/commit/128b77e67f4fa6db3d889b9e2634b2445ae84994))
* **web:** isolate package validation schemas ([44a5f8f](https://github.com/AndrewM-F/agent-hq/commit/44a5f8f1599304d4bbc64f6ae38e8862b8b04c49))
* **web:** lazy load home ambient pets ([dd0c761](https://github.com/AndrewM-F/agent-hq/commit/dd0c761ce24044a9acf412999c4b13de52d5fa95))
* **web:** share grass perimeter and split UI imports ([76db328](https://github.com/AndrewM-F/agent-hq/commit/76db32816d4ade7d330374143353948aec57e7e1))


### CI

* enable Code Foundry and desktop releases ([#76](https://github.com/AndrewM-F/agent-hq/issues/76)) ([c45778f](https://github.com/AndrewM-F/agent-hq/commit/c45778f34bd8cb218bc6b66055b0fff64bcc5f90))


### Maintenance

* **agents:** add shadcn and threejs skills ([080203d](https://github.com/AndrewM-F/agent-hq/commit/080203d2ff43cc9331ffc5e8205cbb4088c704de))
* **assets:** move character assets into character package ([f0ff755](https://github.com/AndrewM-F/agent-hq/commit/f0ff75535083ff1cbdc6d33bf05ecab7280fe23d))
* **assets:** remove unused HQ rock texture ([c1048a0](https://github.com/AndrewM-F/agent-hq/commit/c1048a0e9a1dcc7491a3f4ab9d71db02c7c7233c))
* **characters:** own character runtime and catalogs ([898a98e](https://github.com/AndrewM-F/agent-hq/commit/898a98ecd6bed5bc5a83aa24fd2504f91641e63b))
* **deps:** update workspace dependencies ([20e115f](https://github.com/AndrewM-F/agent-hq/commit/20e115f7498c0a37b96317750c1d5b80cf5ea352))
* **dev:** configure Portless development routing ([f1d3ef9](https://github.com/AndrewM-F/agent-hq/commit/f1d3ef989de4915cb12afe2ba74dfffc48abf9ca))
* **hq:** promote scene editing controls ([b0ec54f](https://github.com/AndrewM-F/agent-hq/commit/b0ec54fc8e2301d4738d146b2a2ca70d6112e51d))
* **hq:** prune world-only runtime and rename model catalog ([b43246f](https://github.com/AndrewM-F/agent-hq/commit/b43246f86504ff57cbb385f1be9aa3e83b2b2d55))
* **hq:** remove unauthorized floorplan migration ([42c20b5](https://github.com/AndrewM-F/agent-hq/commit/42c20b5fbb7e1ae3b95dccd3d6c18c61ec39963e))
* **interior:** combine room prop and model packages ([3a5a05b](https://github.com/AndrewM-F/agent-hq/commit/3a5a05b09557c287968a8fcdf0900a9f9d195132))
* **interior:** organize room designer assets ([91fc6a5](https://github.com/AndrewM-F/agent-hq/commit/91fc6a51955111206171390829fcd6b1a7668d26))
* **landscape:** own exterior foliage and fences ([f51ab3b](https://github.com/AndrewM-F/agent-hq/commit/f51ab3b55aefc1cabf1b9b9c559eb3e76a0889f8))
* migrate skills to .agents/skills/ for team sharing ([#75](https://github.com/AndrewM-F/agent-hq/issues/75)) ([5c0ba16](https://github.com/AndrewM-F/agent-hq/commit/5c0ba164cbdf7e3501b40bbffbe74a2509bc9779))
* **pets:** own ambient animal assets and runtime ([4ca2a0a](https://github.com/AndrewM-F/agent-hq/commit/4ca2a0a4b0e3a68c1f8d12f1ddd16d0de221eebc))
* **release:** track interior package ([bc72bcf](https://github.com/AndrewM-F/agent-hq/commit/bc72bcf10dd84cc56cda492e0032728e5fc29de1))
* remove generated web agent instructions ([0817c66](https://github.com/AndrewM-F/agent-hq/commit/0817c669d2fd691dd1ce16f7e0de5429e517db57))
* remove legacy HQ surfaces and generated scaffolding ([1c53e5f](https://github.com/AndrewM-F/agent-hq/commit/1c53e5f1f669474c1ed27e3fb34e5a41bbbedbc6))
* remove stale web agent instructions ([86c1131](https://github.com/AndrewM-F/agent-hq/commit/86c113149bf5c048c5117fc929171f2173d1659b))
* remove unused scene compatibility props ([f3d785c](https://github.com/AndrewM-F/agent-hq/commit/f3d785c14e3fe402754c8f253f82ea4bf3b3f01e))
* rename scene field loader and document packages ([f3cff59](https://github.com/AndrewM-F/agent-hq/commit/f3cff594c1be7978143e960c1a35dbe1a940bc92))
* **repo:** align configuration and licensing ([75e1a3c](https://github.com/AndrewM-F/agent-hq/commit/75e1a3cd29e5a3ab620e337af50a0495cea8a1a0))
* **repo:** disable dependabot automation ([f2dbcc3](https://github.com/AndrewM-F/agent-hq/commit/f2dbcc31f1fe6895143cad8ec415968612c0c9c2))
* **repo:** initialize code-foundry baseline ([b8a5f58](https://github.com/AndrewM-F/agent-hq/commit/b8a5f58b04299588b60e6a1c446c41bfa870b378))
* **repo:** rename hq app to web ([e02870b](https://github.com/AndrewM-F/agent-hq/commit/e02870b227bc5753df9bf033c27533e743902e92))
* **runtime:** remove unused particle system ([3de2ad7](https://github.com/AndrewM-F/agent-hq/commit/3de2ad78312a2bea4de00770f6e5f4ff0ac9f13f))
* **runtime:** remove unused scene package ([c785259](https://github.com/AndrewM-F/agent-hq/commit/c785259bd7d3ae40e70796fa2ad0b8023affae53))
* **scene:** clarify editor query behavior ([f18aa19](https://github.com/AndrewM-F/agent-hq/commit/f18aa1903ce84c681730d8f463e7b922dc4b5483))
* **scenes:** combine HQ scene packages ([f997f5b](https://github.com/AndrewM-F/agent-hq/commit/f997f5bd0603530400bf2ec74254a9290dc1013c))
* **scenes:** consolidate HQ scene definitions ([1847944](https://github.com/AndrewM-F/agent-hq/commit/184794462102a1d3d50005d2f65c26afa13bd07e))
* **ui:** use shared Base UI buttons ([9c40c1e](https://github.com/AndrewM-F/agent-hq/commit/9c40c1e3357c678923f82fbcacb2138abb80aa3a))
* **web:** ignore generated Next type shim ([682b5a6](https://github.com/AndrewM-F/agent-hq/commit/682b5a69a30783cdc1a65079d6fc32f79f9fa8ed))
