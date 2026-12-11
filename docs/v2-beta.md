# MiniVault Beta (v2, view only)

> **Replaced (2026-12-11)** by the plan to release v2 as the real MiniVault through 1.2.8's "Get beta
> versions" (docs/v2-plan.md, phase 7). The view-only build (`--features beta`) still works but is
> not what will be released.

The first v2 build meant to be used: a Mac app that **only views** vaults. MiniVault 1.x keeps
doing all the work. It lies next to 1.x and never replaces it.

## How it is kept safe

| What | How |
|---|---|
| Own app | `MiniVault Beta.app`, id `se.minivault.beta`, version 2.0.0-beta.1. Settings and sign-in in `~/Library/Application Support/MiniVault Beta`, never 1.x's `MiniVault` folder. |
| Own vault copies | Clones go to `~/MiniVault Beta/<repo>`, always view only (no files downloaded) and marked `minivault.betaClone`. Any other folder, such as the one 1.x works in, is refused **before it is touched**: the mark is read from `.git/config` as a file. |
| Nothing written to GitHub | Built with the cargo feature `beta`. The core answers only reading methods (`READ_ONLY_METHODS` in `core/src/api.rs`); everything else gives `err.betaReadOnly`. Below that, `git push` and LFS lock/unlock are refused in `git.rs`, and every GitHub REST call except GET in `github.rs`. Presence and file summaries are never shared. |
| No updates | `checkUpdate` always answers "no update", so a 1.x release is never installed over the Beta. |
| Interface | A Beta banner on every page. View only is ticked and locked in Settings. The vault picker has no "Create" tab and no folder choice. |
| Links | `minivault://` is not registered, so links keep opening 1.x. |

The tests are in `src-tauri/core/tests/beta.rs`. They use a 1.x vault with a checked-out file and check the following:
- The Beta refuses that folder and leaves its Git settings unchanged.
- The Beta's own clone is view only.
- Every writing method is refused.
- After all that, the server's refs are unchanged.

## Building

```bash
cd src-tauri
npm run web
tauri build --config tauri.beta.conf.json --features beta --bundles app
node scripts/place-git.mjs
```

## Checklist for the first test (Mac)

1. Quit nothing: MiniVault 1.x may stay open.
2. Copy `MiniVault Beta.app` to Programs. The first start: right-click → Open (it is not notarised).
3. Sign in with GitHub in the Beta (its own sign-in; 1.x stays signed in).
4. Choose the vault and **Download vault**. It is placed in `~/MiniVault Beta/`. Do not move it into the 1.x folder.
5. Look around: Overview, Files, Structure, history, previews, comments, changes, activity, the command palette (⌘K), glass and density.
6. Try something that changes things, such as a check-out or a comment. The Beta should say it only views and that this is done in 1.x.
7. In 1.x: check that nothing changed and that no one sees you twice in Team.
8. Remove the Beta by deleting the app, `~/MiniVault Beta` and `~/Library/Application Support/MiniVault Beta`.

## Not in this Beta

- Windows.
- Writing to vaults.
- Updates.
- `minivault://` links.
- Notifications on click.
- SolidWorks.
- Moving settings over from 1.x.

These come with phase 7 (see v2-plan.md).
