# Private synthetic Sim fixture

This is the original asset-free Canvas 2D fixture from Agent Sim #174 at source commit `c74618b69f6e25b3b4d40d6fd0a929151408ba52`. Its source SHA-256 and build tool are in `provenance.json`. The source and exporter were built before the commit's documentation-only correction; their bytes are unchanged at that commit. It is Adea proprietary test content, includes no third-party runtime or private asset pack, and does not represent a playable Sim or establish live acceptance.

The unmodified `engine.js` bytes are stored as `engine.txt` to keep formatters from rewriting the generated artifact. The integration test pins SHA-256 for all three files, verifies the fixture marker and version, and runs by default when its disposable PostgreSQL lane is active. `ADEA_SIM_FIXTURE_DIR` can select a normal fixture export containing `engine.js`; the same hashes and metadata are required. Never upload this fixture without separate authorization.
