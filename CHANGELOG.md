# Changelog

All notable changes to MiniVault are listed here.

## [Unreleased]

## [0.1.0] - 2026-12-04

First release.

### Added
- Brutalist interface: thick black borders, hard shadows, bold condensed headings. Fonts are bundled so the app works offline: Anton and Space Mono (SIL Open Font License).
- Sign in with GitHub (device flow). The token is stored encrypted with the OS key store.
- Choose or create a private vault repository, and pick a local folder (with a warning for OneDrive, Dropbox and iCloud folders).
- Main window: file list grouped by folder, lock status refreshed every 30 seconds, and buttons for every action with clear dialogs.
- Banners for offline mode, check-ins waiting for upload, newer versions on the server and backup copies.
- `npm run dev`: runs the app against a fake GitHub and a local LFS server, with one or two windows.
- Setup guide for teams in `docs/setup.md`.
- English and Swedish interface. The language follows the system language and can be changed in the app.
- Core: check out, check in (comment required), undo check-out, force unlock.
- Locks are released only after a successful upload, and interrupted check-ins are resumed automatically.
- Get latest stops and asks before overwriting local changes, and always makes a backup copy.
- History per file, and saving an older version as a copy.
- Revisions per file (A, B, C … skipping I, O, Q, S, X, Z) stored as Git tags.
- Download only selected folders.
- Bundled Git and Git LFS. Zip files for Windows (x64) and macOS (Apple silicon) built by GitHub Actions.
- Integration tests with two users against a local LFS test server.
