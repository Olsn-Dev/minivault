# Changelog

All notable changes to MiniVault are listed here.

## [Unreleased]

### Added
- English and Swedish interface. The language follows the system language and can be changed in the app.
- Core: check out, check in (comment required), undo check-out, force unlock.
- Locks are released only after a successful upload, and interrupted check-ins are resumed automatically.
- Get latest stops and asks before overwriting local changes, and always makes a backup copy.
- History per file, and saving an older version as a copy.
- Revisions per file (A, B, C … skipping I, O, Q, S, X, Z) stored as Git tags.
- Download only selected folders.
- Bundled Git and Git LFS. Zip files for Windows (x64) and macOS (Apple silicon) built by GitHub Actions.
- Integration tests with two users against a local LFS test server.
