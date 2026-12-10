# MiniVault v2 spike: Electron → Tauri 2

Date: 2026-12-10. Machine: Mac, Apple silicon (arm64). Compared version: 1.2.7.
Code: [`spike/tauri/`](../spike/tauri/). This is a measurement, not the port. Nothing in `src/` was changed, and the 1.x release flow is untouched.

## Summary

Mac arm64 (Windows numbers follow below):

| | Electron 1.2.7 | Tauri spike | Change |
|---|---|---|---|
| Download (`.zip`, electron-builder's own) | 132.7 MB | – | |
| Download (`.zip`, same `ditto` command for both) | 136.8 MB | **22.6 MB** | −83 % |
| Unpacked `.app` | 290 MB | **47 MB** | −84 % |
| Of which bundled Git + Git LFS (same `build/git` in both) | 40 MB | 40 MB | |
| Of which the app itself | 250 MB (Electron Framework 241 MB) | 6.5 MB (one binary) | |
| UI shell drawn (median of 5 starts)¹ | 1.42 s | 0.65 s | not comparable¹ |
| File list on screen (median of 5)¹ | 2.89 s | 2.63 s | −9 %, favours the spike¹ |
| Memory, physical footprint, all processes (median) | 208 MB (176–240) | **137 MB** (132–141) | −34 % |
| Memory, RSS, all processes (median) | 506 MB | **234 MB** | −54 % |

### Windows (GitHub Actions, `.github/workflows/v2-spike.yml`)

Both apps were built on the runner. Each was started 3 times with an empty userData (the sign-in screen; no vault, no sign-in) and measured 15 s after start over its whole process tree. Zips are made with `Compress-Archive` for both.

| | Electron x64 | Tauri x64 | Electron ARM64 | Tauri ARM64 |
|---|---|---|---|---|
| Zip (`Compress-Archive`) | 185.9 MB | **44.7 MB** (−76 %) | 182.1 MB | **42.2 MB** (−77 %) |
| electron-builder's zip | 175.4 MB | – | 170.8 MB | – |
| Unpacked folder | 406 MB | **99 MB** (−76 %) | 398 MB | **92 MB** (−77 %) |
| Of which bundled Git (MinGit) | 95 MB | 95 MB | 88 MB | 88 MB |
| Memory, private bytes (median) | 139 MB | **111 MB** (−20 %) | 147 MB | **117 MB** (−20 %) |
| Memory, working set (median) | 311 MB | 329 MB (+6 %) | 332 MB | 353 MB (+6 %) |
| Processes | 4 | 7 (app + WebView2) | 4 | 7 |

What this shows:
- **Size.** The saving holds on Windows: about −76 %. The Tauri binary is 4.8 MB. The bundled Git is now almost all of the app, so pruning MinGit further is the next size lever.
- **Memory is a smaller win on Windows.** Private memory is 20 % lower. The working set is a little higher, because WebView2's processes map the shared Edge runtime, which counts in the working set but is shared with Edge and other WebView2 apps.
- **Caveat.** These were measured on the sign-in screen, not with a vault open.

¹ The two start-up rows are not a fair comparison of Electron and Tauri.
- **The spike skips work.** Before 1.x replaces its loading spinner, `openVault` runs `configure()` (`git lfs install` plus 8 `git config` writes), then `restoreGoogle`, then `followStorage()`, which reads the board over the network. The spike's `openVault` returns at once, so most of the 0.65 s against 1.42 s gap is work the spike skips.
- **Polling cost.** Electron's times were polled over DevTools, which adds a little.
- **What is left to measure.** A fair runtime number is "first paint" with an empty userData for both apps. It was not measured.
- **Conclusion.** Start-up looks no slower in Tauri, but this spike does not show it to be faster.

**Recommendation: go**, with the conditions listed at the end. The size goal holds, and with a big margin. Earlier we guessed that Electron made up about 60 % of the app. It is in fact 86 % (250 of 290 MB). Once Electron is gone, the bundled Git (40 MB) is most of what is left. The unchanged React UI ran in WKWebView on the first try, and it filled the file list of a real vault with the same 103 files and the same lock states as 1.x.

## What the spike is

- `spike/tauri/` is a Tauri 2.13 app. Its bundle id is `se.minivault.spike`, its name is "MiniVault Spike", and it registers no `minivault://` scheme. That keeps it apart from the installed app; shipping v2 needs the real id `se.minivault.app`.
- **The UI is unchanged.** `prepare-web.mjs` copies `index.html`, `renderer.js`, `styles.css` and `logo-mono.svg` from the normal `npm run build` output in `dist/`.
- **`bridge.js` replaces Electron's preload.** Tauri injects it as an initialization script. It builds `window.minivault` from `API_METHODS`, which is read from `src/shared/api.ts` at build time, so the seam stays single-sourced.
  - Ported methods go to a single Rust command, `mv(method, args)`.
  - Every other method returns a correctly shaped empty default and is logged once.
- **Rust (about 720 lines)** implements `appInfo`, `currentUser`, `knownVaults`, `openVault`, `closeVault` and `status`:
  - `status` is a faithful port of `Vault.status()`: fetch, the LFS locks API, `ls-files`, dirty files, files newer on the server, pending uploads, ahead/behind, revisions from `rev/` tags, changed since revision, version counts from one `git log` pass, blobs, sizes, the journal, sparse folders, view-only and interrupted rebase. It also includes display names of lock owners.
  - Git runs with the same environment as dugite and `git.ts`: `GIT_EXEC_PATH`, `GIT_CONFIG_SYSTEM`, `GIT_TEMPLATE_DIR` and the `GIT_CONFIG_*` block. The token is sent as an extra header through the environment, credential helpers are off and `GIT_CONFIG_GLOBAL` points to userData.
  - The app reads a userData folder (`settings.json`, `session.json`) in the 1.x formats. It writes nothing and never renews the token. The folder is `MINIVAULT_USER_DATA`, or else a "MiniVault Spike" folder of its own; it never opens the installed app's folder by itself.
- **Bundled Git.** `place-git.mjs` copies `build/git` into the `.app` with `ditto`, which keeps git-core's 148 symlinks, then re-signs the app ad hoc as electron-builder does.
- **Release profile:** `opt-level="s"`, `lto=true`, `codegen-units=1`, `panic="abort"`, `strip=true`.

### Build

```bash
npm run build                      # repository root: the UI in dist/
node scripts/prune-git.mjs         # build/git
cd spike/tauri && npm install
PATH="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH" npm run build
```

The first build downloads about 390 crates and takes about 75 s on this Mac. Building from a folder synced with iCloud Desktop failed in electron-builder's `codesign` with "resource fork, Finder information, or similar detritus not allowed". Both apps were therefore built in a temporary folder outside Desktop. CI does not have this problem.

## How it was measured

- Both apps ran on a copy of userData and a copy of a real team vault (103 files, 70 MB). In the copy:
  - Presence was off.
  - `remote.origin.pushurl` and `lfs.url` pointed to invalid hosts, so nothing could be pushed, locked or unlocked on GitHub.
  - Reading the locks and fetching worked as usual.
  - Nothing was written to the vault's repository; every commit there during the test was made by a teammate.
  - Even so, later measurements (the Windows runs, the port's parity tests) must not use a real team vault or a real sign-in at all. Use the fake GitHub/LFS servers in `test/`, a throwaway vault, and an empty `MINIVAULT_USER_DATA`.
- **Start-up:** measured from process spawn to two DOM states:
  - "UI shell drawn": `#root` has content and no loading spinner.
  - "File list on screen": the first `table tbody tr` exists.
  - Electron was read through the DevTools protocol, polled every 20 ms. Tauri was read with a `MutationObserver` in the bridge, which reports `Date.now()` back through IPC.
  - Each app was started 5 times and the median is reported. Every start did a real `fetch` and read the locks from GitHub, so "file list on screen" is mostly network time. In the spike, `status` itself took 1.1–1.8 s.
- **Memory:** measured 8 s after the file list appeared, with `footprint` and `ps` summed over all processes of the app:
  - Electron: the main process and its helpers.
  - Tauri: its own process plus the `com.apple.WebKit.WebContent`, `GPU` and `Networking` XPC processes it started. These were found by diffing WebKit PIDs before and after the launch, since they are children of launchd, not of the app.
  - Typical split, Electron: main 91 MB, GPU helper 63 MB, renderer 79 MB, utility 7 MB.
  - Typical split, Tauri: app 31 MB, WebContent 78 MB, GPU 22 MB, Networking 6 MB.
- **What is not equal.** The spike does less than 1.x while the vault opens: no board or comments fetch, no presence, no previews, no structure, no update check, no Google. So its memory and time are lower bounds. 1.x's extra work runs concurrently and mostly after the list, so the "file list on screen" time is comparable. Previews (images in the WebView) will add a few MB in v2 as well.
- **The size numbers are exact.** Both bundles hold the same pruned `build/git`.
- **The binary could be smaller still.** Cargo's own strip step failed on this toolchain (`rust-objcopy` aborted), so the 6.8 MB binary still has symbols. Running `strip` by hand brings it to 4.8 MB.

## WebKit (WKWebView) compared with Chromium

The Files view was captured in both apps at the same window size (1180 × 760). The screenshots are not in this repository because they show a private team vault.

Most of what differs comes from the stubs, not from WebKit:
- The missing items are previews, To-do/Activity/Check badges, team avatars, the storage gauge and the person's status.
- Layout, fonts, colours, the dark theme, the sidebar, the table, status pills, the filter chips and `@container` queries all render the same.

**Engine differences:**

1. **Confirmed: `<select>` is drawn as a native macOS pop-up button in WebKit**, with ⌃⌄ arrows. The theme and language selects in the sidebar show it most. `styles.css` never sets `appearance`, and Chromium draws its own chevron. Fix: `appearance: none` plus a background chevron, so both engines look alike.
2. **Seen, cause unconfirmed: table column widths differ.** In Chromium the table was wider than the view, with the Version column off-screen. In WebKit all columns fit. Electron's view also held data the spike stubs out (previews, the storage tile), so this may come from content rather than the engine. Compare with the same data before drawing conclusions.
3. **Seen: scrollbar corner.** Chromium shows an unstyled white scrollbar corner. Style `::-webkit-scrollbar-corner`.
4. **Expected, not verified: scrollbars.** WKWebView is expected to show macOS overlay scrollbars where Chromium applies the `::-webkit-scrollbar` styling.
5. **Expected, not verified: IPC under the page's CSP.** `index.html` has `default-src 'self'`, which blocks Tauri's `ipc://` transport, so IPC is expected to fall back to `postMessage`. It worked. Adding `connect-src 'self' ipc: http://ipc.localhost` should allow the direct path.
6. **Expected: localStorage starts empty.** It lives in Chromium's LevelDB in userData. Favorites, read marks and column widths are lost once unless they are migrated (see below).
7. **Electron screenshots go stale.** Chromium stops painting a window that is hidden behind others, so a window capture of Electron shows an old frame. Electron's picture was therefore taken through DevTools.

Nothing in the UI code had to change for it to run.

**Unexplained, possibly a 1.x issue.** Once, the Electron 1.2.7 build stayed on its loading spinner for more than 15 s when started right after the spike. A second start worked. It was not investigated.

## What worked

- The unchanged UI, the API seam and the `Result<T>` shapes carried over as they are. The `API_METHODS` list is exactly the IPC surface Tauri needs.
- Running the bundled Git from Rust with dugite's environment worked the first time, Git LFS included. Plain `std::process::Command` is enough; no Git library is needed.
- Reading 1.x's userData files in place works, so v2 and a rollback to 1.x can share them.
- The `status` port gives the same files, lock states and counts as 1.x on the same vault.
  - At first the spike showed 14 files checked out by others where 1.x showed 10. That was a teammate checking in between the two runs.
  - A second run, a minute later, matched exactly.

## What was hard, or will be

- **Token refresh.** Refresh tokens rotate. An app that renews the token from a copy of `session.json` signs the other app out. The v2 port must keep `TokenKeeper`'s rule of one renewal at a time, and it must write `session.json` in the same format. During this spike, the Electron baseline renewed the token in its copy, and the renewed file was copied back to the real userData.
- **Background painting.** Chromium does not paint hidden windows. This does not matter for v2, but it does matter for screenshot tooling.
- **Signing and iCloud Desktop:** see "Build" above.
- **Parts with no direct Tauri equivalent.** These need their own Rust code or a plugin:
  - Menu bar commands (`minivaultMenu`): Tauri menu API.
  - File links `minivault://`: the deep-link plugin. On Windows the scheme is registered at start, as today.
  - Single instance: plugin.
  - Notifications: plugin.
  - Open and save dialogs: dialog plugin.
  - Clipboard: plugin.
  - `shell.openExternal` and show in folder: opener plugin.
  - Lock, sleep and idle detection (`powerMonitor`, used for auto-away): a few platform calls.
  - Dropped files' full paths (`webUtils.getPathForFile`): Tauri's drag-drop event gives the paths.
  - Shrinking preview images (`nativeImage`): the `image` crate.
- **The Drive transfer agent** today runs as Node through `ELECTRON_RUN_AS_NODE`. In Rust, the app binary can serve as the agent itself (for example with `--drive-agent`). That is simpler, but it is new code.
- **SolidWorks.** The PowerShell bridge and the OLE reading of `.SLDPRT` files (previews, references, properties) need a port, with the `cfb` crate for the compound file format. Windows testing with SolidWorks is required.
- **Windows.** Tauri uses WebView2, which Windows 10 and 11 have (Evergreen). The spike builds and starts on Windows x64 and ARM64 (see the Windows table). The Rust side needs dugite's Windows layout for Git (`cmd\git.exe`, `ucrt64`/`clangarm64`). That is written, but no vault was opened on Windows.

## The update path to v2 (constraints, not built)

All of these look doable. None is blocked by Tauri:

- **Same bundle and asset names.** Use the same `se.minivault.app` bundle id, `productName: MiniVault`, and the zip and `SHA256SUMS` names (`MiniVault-<version>-<os>-<arch>.zip`). The 1.x updater swaps the whole `.app` folder or the Windows folder, so the different binary inside does not matter.
  - Check one detail: 1.x on Windows starts `MiniVault.exe` after the swap. Set Tauri's main binary name to `MiniVault`.
- **Updater.** Port `src/main/updater.ts` and `src/core/update.ts` (SHA256SUMS check, swap, restart). Tauri's own updater is not used, because it needs a signing private key.
- **userData.** Keep using `~/Library/Application Support/MiniVault` and `%APPDATA%\MiniVault`: `settings.json`, `session.json`, `gitconfig`, the Google files and `updates/`, all in the same formats. Tauri's default app-data folder would be named after the identifier, so the path must be set explicitly, as the spike does.
- **localStorage migration.** Simplest is a 1.x release before v2 that mirrors the renderer's localStorage keys into a JSON file in userData. v2 reads that file once. The alternative is reading Chromium's LevelDB from Rust.
- **Rollback.** Since v2 writes only the 1.x files in the 1.x formats, a downgrade keeps working. Only state that lives in the WebView would be split between the two.

## Estimate of the full port

**Scope:** `src/main` plus `src/core` (main 1,381 lines, vault 2,602, notes 797, github 465, drive 403 plus agent, structure 365, update 346, solidworks 227 plus bridge 249, and smaller files), about 8,600 lines of TypeScript. The spike's `status` port came out at about 1.5–2× the TypeScript line count. The full core is roughly 13,000–16,000 lines of Rust.

**Effort, in the way this project is built.** 1.x went from its first commit to 1.2.7 in seven days (2026-12-04 to 2026-12-10, 23 releases). Porting is faster than writing it the first time:
- The behaviour is already decided and tested.
- The UI is reused unchanged.
- `test/` already has the fake servers.

The spike's `status` port, one of the hardest parts of `vault.ts`, took about an hour and matched 1.x on the first run.

**A realistic estimate is 1–2 weeks:**
- About a week to port.
- A few days for Windows CI builds, testing with SolidWorks on a Windows PC, and running v2 and 1.x side by side on a throwaway vault.

The slow parts are verification and the safe rollout, not writing code.

For comparison, the traditional estimate for one developer writing all of it by hand:

| Part | Effort |
|---|---|
| Shell: bridge, IPC, menus, dialogs, deep links, single instance, notifications, power events | 1–1.5 weeks |
| Git/LFS layer and `Vault` (check-out/in, get latest, repair, release, snapshots, history, …) | 3–4 weeks |
| Board (`notes.ts`), GitHub API, sign-in (device flow, `TokenKeeper`), presence | 1.5–2 weeks |
| Structure, SolidWorks reading and the PowerShell bridge, previews | 1.5–2 weeks |
| Google Drive storage and transfer agent | 1 week |
| Updater, userData compatibility, localStorage migration, build/CI for 3 targets | 1–1.5 weeks |
| Tests: port the `test/` suite (fake GitHub/LFS/Google servers) to drive the Rust core; parity check against 1.x; Windows + SolidWorks testing | 2–3 weeks |
| **Total** | about 11–15 weeks for one person working by hand |

The existing fake servers in `test/` are plain HTTP, so they can stay in Node and serve the Rust tests too. That keeps the parity check honest. v2 ships only when it has full parity with the latest 1.x.

## Recommendation

**Go.** The size drops by 84 % on Mac (download about 23 MB instead of 133 MB) and by 76 % on Windows (about 45 MB instead of 175 MB). Memory drops by a third to a half on Mac and by a fifth on Windows, and the UI carries over unchanged. Start-up is not slower, but a fair speed comparison is still to be made.

Conditions:
1. Done for size: Windows x64 and ARM64 save about 76 %, and private memory drops by 20 %. Still to do: the fair "first paint" start-up number, and memory with a vault open. Use the fake servers and an empty userData, never a real vault or sign-in.
2. Fix the small WebKit differences (`<select>` appearance, scrollbar corner, and the table widths once their cause is confirmed) in 1.x's CSS first, so both engines look the same and the UI really stays shared.
3. Ship the localStorage mirror in a 1.x release well before v2.
4. Port in the order of the table, and keep 1.x releasing from `main` until v2 has full parity.
