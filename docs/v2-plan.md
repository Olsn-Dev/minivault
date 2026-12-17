# MiniVault v2: the port to Tauri and Rust

v2 is the same app with a new engine. The UI (`src/renderer`, `src/i18n`) stays unchanged. Everything behind `window.minivault` (`src/shared/api.ts`, 114 methods) is ported from TypeScript to Rust, one 1.x module at a time, with the same behaviour and the same file formats. The spike that led here is in [v2-spike.md](v2-spike.md).

1.x stays on `main` and keeps shipping. v2 lives on the `v2` branch until it has full parity.

## Rules while v2 is built

- **Separate identity.** Development builds are "MiniVault v2 dev" (`se.minivault.v2dev`). Their settings folder is `<app data>/MiniVault v2 dev`. The code refuses 1.x's own folder (`core/src/paths.rs`), so a v2 build never reads or changes the installed app's settings or sign-in.
- **Fake servers only.** Tests run against the fake servers in `test/`, never the real GitHub, Git LFS or Google.
- **Same formats as 1.x.** `settings.json`, `session.json` and the Google files must be byte for byte what 1.x writes, so that going back to 1.x works (`core/tests/stores.rs`).
- **Nothing on `main` changes.** The `v2` workflow runs only on this branch.

## Layout

| Path | What | 1.x counterpart |
|---|---|---|
| `src-tauri/core/` | `minivault-core`: everything that is not the window. No Tauri, so its tests build fast. | `src/core`, non-window parts of `src/main` |
| `src-tauri/src/` | The Tauri shell: the window, and the bridge that gives the UI `window.minivault`. | Window code in `src/main/main.ts`, `preload.ts` |
| `src-tauri/core/tests/` | Rust tests against the fake GitHub (`test/serve-fakes.ts` starts it). | `test/*.test.ts` |

Methods not yet ported answer with a harmless default in `src-tauri/src/bridge.js`, and are logged once.

## Run it

```bash
cd src-tauri
cargo test -p minivault-core      # the core against the fake servers
npm ci && npm run web             # needs `npm run build` in the repository first
cargo run                         # the app; set MINIVAULT_GITHUB_WEB etc. as scripts/dev.ts does
```

Set `MINIVAULT_V2_TRACE=1` to print every ported call.

## Phases

| Phase | Steps | Status |
|---|---|---|
| 0. Groundwork | `v2` branch, project layout, dev identity and settings folder, CI on the branch, Rust tests against the fake servers | Done |
| 1. Foundation | Git (`git.ts`), settings and stored files (`settings`, `config`, `token-store`, `google-store` formats), sign-in and token renewal (`github.ts`, `token-keeper.ts`), the rest of the GitHub client (repositories, team, rulesets) | Done (Mac, Windows x64 and ARM64) |
| 2. The vault (`vault.ts`) | Open, clone, close; status and file list; get latest and Repair; check out and lock; check in; revisions and history; small helpers | Done (the parts listed below wait for phases 3–5) |
| 3. Working together | Board, comments, presence, own status (`notes.ts`); assemblies and STEP (`structure.ts`) | Done (the parts listed below wait for phases 4–5) |
| 4. Storage and integrations | Google Drive storage (`drive.ts`, `google.ts`); the Drive transfer agent as a Rust program; SolidWorks bridge and previews | Done (the SolidWorks bridge must still be tried on Windows with SolidWorks) |
| 5. The app shell | Window, menu, file dialogs, notifications, single instance, links; the SHA256SUMS updater | Done (the scheme, single instance and notification clicks wait for the real identity in phase 7) |
| 6. The UI in WebKit | CSS fixes (needs before/after screenshots and approval); a 1.x release that moves localStorage preferences into a file | |
| 7. Release | Parity list (all 116 methods, with 1.2.8's); real name and id; update chain from 1.2.8 and the way back; release as a pre-release through 1.2.8's beta choice | Ready except the release itself (see below) |

## Phase 1 notes

- **Checked on Mac:**
  - The 24 core tests pass.
  - 1.x's own typecheck and tests still pass on this branch.
  - The app signs in through the Rust core against the fake GitHub and lists repositories.
  - The window follows the light/dark setting.
- **Checked on Windows (CI):** the core tests on x64 and ARM64, so dugite's Windows Git layout works.
- **Not yet checked on Windows:** hiding the console window of `git.exe`, the locale lookup, opening URLs and the clipboard (they need the app running there).

- **Ported API methods:** `appInfo`, `setLanguage`, `setTheme`, `setTutorialSeen`, `setWriteProperties`, `setSharing` (settings part), `currentUser`, `startSignIn`, `waitSignIn`, `cancelSignIn`, `openSignInPage`, `openInstallPage`, `signOut`, `listRepos`, `listOrgs`, `createRepo`, `knownVaults`.
- **On purpose different from 1.x:**
  - Keys in `settings.json` that v2 does not know are kept, not dropped. A later 1.x setting then survives a trip through v2.
  - The system language for the first start is read from macOS's AppleLanguages or Windows' LocaleName, instead of Electron's `getPreferredSystemLanguages`.
- **Left for later phases:**
  - Sharing presence after `setSharing` (done in phase 3).
  - Finding the Google client secret (phase 4).
  - `setMyStatus` (done in phase 3).
  - The menu refresh after `setLanguage` (phase 5).

## Phase 2 notes

- **Ported so far:** `folderWarning`, `setupVault`, `openVault`, `closeVault`, `forgetVault`, `status`. They cover cloning (full, chosen folders, view only), opening, configuring, the lock list and the whole file list.
- **Checked against 1.x:** `core/tests/vault.rs` has 1.x's own `Vault` build a vault through `test/serve-fakes.ts`. That vault has non-ASCII names, locks, revisions, newer versions, local changes and new files. The test then compares v2's status with 1.x's, file by file and field by field, for the owner, a full clone, a partial clone and a view-only clone. The order of the list is compared too.
- **Also ported:** `getLatest`, `newerOf`, `updateFiles`, `repairVault`.
- **Checked against 1.x:** `core/tests/get_latest.rs` does each step in a copy driven by 1.x and in one driven by v2 (`vault-call` in `test/serve-fakes.ts`), and compares the results and the file list. It covers:
  - a stop for local changes, then overwriting with a backup;
  - updating single files before opening;
  - replaying own check-ins, and a conflict that is undone;
  - repairing an interrupted rebase.
- **Check-out and check-in ported:** `checkout`, `checkin`, `resumeUpload`, `undoCheckout`, `forceUnlock`, `addFiles`.
- **Checked against 1.x:** `core/tests/checkin.rs` compares answers and refusals with 1.x. It also lets v2 and 1.x work in the same vault, each getting what the other checks in, with the same file list. It covers an upload or unlock that fails and is finished later.
- **Revisions and history ported:** `history`, `release`; `saveVersion`, `exportRevisions` and restoring a version in the core.
  - `release` reads the review requirement and the reviews from the board branch (read-only) and refuses unapproved versions, as 1.x does.
  - `saveVersion` and `exportRevisions` need save and folder dialogs (phase 5) before the UI can call them; the CSV manifest comes with them.
  - `versionInfo` needs the SolidWorks reader (phase 4).
- **Checked against 1.x:** `core/tests/revisions.rs` compares history (labels, revisions, a moved file), the refusals of releasing, the review requirement, exported revisions and saved versions (the same bytes).
- **Folders, moving and deleting ported:** `createFolder`, `moveFiles` (revisions follow the file), `deleteFiles` (with a backup), `folders`, `setFolders`.
- **Checked against 1.x:** `core/tests/folders.rs` compares the refusals and checks that 1.x sees what v2 did, including the carried-over revision tags.
- **Small helpers ported:** `activity`, `storage`, `cleanLocal`, `saveSnapshot`, `snapshots`, `restoreSnapshot`, `deleteSnapshots`, `setViewOnly`, `releaseUnchanged`, `testConnection`.
- **Checked against 1.x:** `core/tests/helpers.rs` covers the activity list, storage use, cleaning local copies, intermediate versions (1.x reads v2's) and the view-only switch.
- **50 of the 114 methods are ported.** The rest belong to later phases:
  - phase 3: the board;
  - phase 4: Drive, SolidWorks and structure;
  - phase 5: dialogs, opening files, the updater and the menu.
  - The team methods are wired with the board work.
- **Left for the SolidWorks bridge:**
  - writing version and revision into SolidWorks files at check-in;
  - making checked-out files writable in an open SolidWorks.
- **Left for phase 3:** sharing file summaries before view-only removes the files and after a check-in or release; when GitHub refuses a forced unlock (#5), asking the owner's MiniVault to release the file.
- **Left for later phases:**
  - Following Google Drive storage, and putting files back after a failed Drive download (phase 4).
  - Sharing summaries and presence (phase 3).

## Phase 3 notes

- **Part 1, the board (done):** comments and to-dos with pictures, file requests and release requests, reviews, change orders, added files and ignored references, hidden issues, vault settings, presence and own status, display names, and the team methods (`team`, `invite`, `removeMember`, `cancelInvitation`, `protectRevisions`). The board is written exactly as 1.x writes it, and tests check both ways that each version reads what the other wrote, and that both refuse the same things. `release` reads the review requirement through the new board code. A forced unlock that GitHub refuses (#5) now asks the owner's MiniVault to release the file. The shell shares presence every 2 minutes and says goodbye on exit and when the vault is closed.
- **Part 2, the structure (done):** the SolidWorks reader (`solidworks.ts`), `buildStructure` (`structure.ts`), the cache of read files and previews in `.git/minivault` (same format and names as 1.x, so both use it), previews, out-of-date drawings, and file summaries on the board. Summaries are shared after opening, check-in and release, and before view-only removes the files. Tests check that the reader and the structure give exactly what 1.x gives, and that each version reads the other's summaries.
  - v2 shares previews in summaries as PNG (200, 150 or 100 pixels wide, at most 48 KB); 1.x shares JPEG. Both read either.
  - Sorting by name follows ICU's root order closely, not exactly: JavaScript's `localeCompare` uses the computer's language, so 1.x does not sort the same everywhere either.
  - The bill of materials, the totals and the grouping by assembly in `structure.ts` stay in the interface, which still runs them. `exportBom` and `exportList` save with a dialog (phase 5).
- **Left for phase 5:** away when the computer is idle or locked (the shell must watch for it; `set_auto_away` is ready), and the last opened file in presence (comes with opening files).

- **1.x bug found by the comparison tests:** `requestReview` for a file that is not on the server is accepted in 1.x. Without `--verify`, `git rev-parse` prints the name back, so 1.x stores that name as the version. v2 gives `err.notOnServer`, which is what 1.x's code meant to do. Fix it in 1.x too.

## Phase 4 notes

- **Part 1, Google Drive storage (done):** the Drive client (`drive.rs`: folders, sharing, quota, resumable uploads in chunks that go on after a dropped connection, downloads checked against their SHA-256), the Git LFS transfer agent (`drive_agent.rs`), Google sign-in (`google.rs`, device flow, drive.file only) and the 11 Drive methods. The vault follows the storage the board names when it is cloned, opened and when the board is read, puts this computer's files back after a download from Drive fails half-way, and turns the agent's errors into MiniVault's own messages.
  - The agent is MiniVault itself, started by Git LFS as `MiniVault --drive-agent --config <file>`; it opens no window. The agent settings are the same file as 1.x writes (`.git/minivault-drive.json`, private to the user), so a vault set up by one version works with the other. Tests also build it as `minivault-drive-agent`.
  - Tests run only against the fake Drive and the fake Google sign-in in `test/fake-drive.ts`, and check both ways that each version downloads what the other uploaded to the same folder, and that nothing goes to GitHub LFS.
  - The Google client secret is read as in 1.x: from the environment in development, else from the developer's own client file. It is never shown or copied.
- **Part 2, the SolidWorks bridge (done, not yet tried with SolidWorks):** `sw_bridge.rs` runs 1.x's PowerShell script (the same text, checked by a test) for writing properties, making files writable in an open SolidWorks after a check-out, and exporting PDF and STEP. Check-in and release write version and revision into SolidWorks files when the user turned it on, as 1.x does; a test with the same stand-in writer in both versions checks that the files, the answers and the commit messages are the same. Exporting runs with `exportRevisions` (phase 5, it needs a folder dialog). **Must be tried on Windows with SolidWorks before release.**

## Phase 5 notes

- **Part 1, the updater (done):** `update.rs` (releases, notes, SHA256SUMS, verified download, 1.x's install scripts word for word) and `updater.rs` (where the app is, unpacking, handing over to the script or the Windows installer). Same file names as 1.x. Tests compare it with 1.x's functions and download from a local server. **Until phase 7 it installs nothing** (`updater::RELEASED` is false, so every build is a development build); the version 2.0.0-dev sees no 1.x release as newer anyway.
- **Part 2, dialogs, files and exports (done):** `chooseFolder`, `chooseFiles`, `saveVersion`, `exportRevisions` (with PDF and STEP through the SolidWorks bridge on Windows), `exportList`, `exportBom`, `openFile`, `showInFolder` and `openBackup`. Dialogs come from `tauri-plugin-dialog`, attached to the window and shown from the IPC worker thread. The CSV files, the Excel separator and the bill of materials are compared with 1.x's own functions; the bill of materials and its totals now run in Rust (`export.rs`).
  - The Excel separator comes from a list of languages and regions that write 1,5 (1.x asks the JavaScript engine); the test checks it against 1.x for 40 locales.
  - The locale is the system's first language (AppleLanguages on macOS); 1.x uses the regional format. They differ only when someone runs one language with another country's number format.
- **Part 3, help, links and the window (done):** `diagnostics` (with the 20 latest errors, as 1.x keeps them), `reportIssue`, `focusWindow`, `takeLink` and `copyLink`. Links, redacting secrets, the issue link and the message lookup are compared with 1.x's functions; 1.x's redacting rules use look-aheads that Rust's regex lacks, so they are done by hand, backtracking included. The message texts are read from `src/i18n/en.ts` and `sv.ts` themselves, so there is still one copy of each text.
  - **Left for phase 7, on purpose:** registering the `minivault:` scheme and keeping to one running copy. The development build must not take links meant for the installed MiniVault. Until then a link reaches v2 only when MiniVault v2 dev is started with it.
  - **Part 4, the menu bar (done):** `setMenuState` builds the macOS menu as src/main/menu.ts does (labels from the dictionaries, rebuilt only when the language or state changed); clicks go to the UI through `window.minivaultMenu`. Zooming is done in the shell since Tauri has no ready-made zoom items. All 114 methods are now in Rust.
  - **Part 5, notifications and away (done):** `window.Notification` is replaced in bridge.js and shown through tauri-plugin-notification from Rust. Away when idle for 10 minutes or when the screen is locked, checked every 30 seconds (`idle.rs`, plain system calls, compiled and run on all three platforms in CI).
    - **Differs from 1.x for now:** clicking a notification does not open the file (that needs UNUserNotificationCenter on macOS and an installed app id on Windows: phase 7). Locking counts within 30 seconds rather than at once, and going to sleep is not told to the team (the app cannot share anything while asleep, and 1.x goes back to online on wake anyway). The development build shows notifications as Terminal on macOS.
    - **For the user to try, never a test:** the first notification makes macOS ask for permission.
  - **Was left (now done above):** notifications (the first one asks macOS for permission; the user answers that, never a test), and away when the computer is idle or locked.

## Phase 6 notes

- **Comparing:** `node src-tauri/scripts/side-by-side.ts` starts 1.x (Electron) and v2 next to each other against the same fake servers, signed in as bertil in a test vault, each with its own temporary settings folder.
- **First comparison (the file list):** the same layout, text and colours. The one difference seen: `<select>` boxes (theme and language in the sidebar, and every other select) get WebKit's up/down arrows instead of Chromium's chevron.
  - **Superseded 2026-12-11:** the user wants v2 to get a new design of its own (1.x keeps its look), so phase 6 is now the redesign below.
  - **Earlier proposal:** `appearance: none` with a drawn chevron in `src/renderer/styles.css`, so both engines show the same arrow. Tried only in the generated v2 web folder so far.
- **The new design (v2 only), steps 1–2 (approved):** glass only on what floats above the content (menus, the sidebar, the action bar); tables, lists and forms stay solid. A soft colour field behind the window gives the glass something to frost. The action bar floats over the lists, which scroll underneath it (its height is measured into `--actionbar-h`, so the last rows stay reachable). Solid fallbacks for reduced transparency, more contrast and no blur. Both steps are one block at the end of `src/renderer/styles.css`, plus one ref in `VaultView.tsx`.
  - **Still to check:** narrow windows, the narrow sidebar, the other tabs and dialogs, Windows (WebView2).
- **More glass and colour (step 2b), and a glass level:** approved. Settings → This computer has a slider from 1 (almost solid) to 11 (Super glass, with a light reflection); 6 is the standard look. One CSS variable `--gl` drives the glass and the colour field; the level is kept in localStorage.
- **Overview tab (v2 only):** first in the sidebar; the app still starts on Files. Tiles for what needs me, my check-outs, newer on server, problems in Check and open changes; bars for reviews and change orders; who is online; my work queue (to-dos for me, reviews I am asked to do, requests for files I hold, mentions); recent activity. Built only from data the vault view already loads.

## Releasing v2 as a beta (agreed 2026-12-11)

1. **A 1.x release** with a "Get beta versions" setting. 1.x's own updater (`src/core/update.ts`) already skips GitHub pre-releases, so people who do not opt in never get a beta. The same release writes the localStorage data (favourites, columns and so on) to a file v2 can read. Check that version parsing accepts `2.0.0-beta.1`. This touches the 1.x release flow, so it needs the user's yes.
2. **Phase 7 in v2:** the real name and id (`se.minivault.app`), v2's own updater with the same beta choice, importing the 1.x data, keeping the sign-in and the vault list, a Windows install that 1.x's updater can swap to (it looks for the same exe name, or runs the setup), and a way back to 1.x.
   - **Built on `dev-1.2.8` (53b4951, 2026-12-11, not released):** versions compare by semver (`2.0.0-beta.1 < 2.0.0-beta.2 < 2.0.0`); Settings → This computer → Get beta versions (`betaUpdates` in settings.json); with it on, the newest pre-release *with a file for this system* is offered. Two new API methods v2 must port: `setBetaUpdates(on)` and `keepLocalData(data)`, and `appInfo` gets `betaUpdates`. 1.x writes `local-data.json` (all of localStorage, as `{savedAt, version, data}`) to its data folder at start and right before an update installs. v2 reads it from **1.x's** folder (Electron's `MiniVault` userData), not its own.
3. **v2 as a GitHub pre-release:** only people who chose beta get it. When it has run well it becomes a normal release, and everyone moves to 2.0.

### Phase 7 status (2026-12-11): ready, nothing released

Done locally on the `v2` branch, with nothing downloadable. Tested on this Mac: everything except the real-id build itself, which is only built and run on GitHub's runners (CI below), never on a computer with MiniVault installed. Until the branch is pushed and CI has run, the real build, the Windows installer over 1.2.8 and the link hand-over are prepared but not yet proven:

- **The real identity** (cargo feature `real-id`, `src-tauri/tauri.release.conf.json`): MiniVault, `se.minivault.app`, binary `MiniVault`, version 2.0.0-beta.1, 1.x's settings folder (`<appData>/MiniVault`). Development and Beta builds keep their own folders and refuse 1.x's. One copy at a time (`src-tauri/src/instance.rs`), `minivault://` through the macOS `Opened` event (scheme in `identity/Info.plist`) and on Windows registered in HKCU at start. Only the real build installs updates.
- **1.2.8 merged in:** semver, Get beta versions, `setBetaUpdates`, `keepLocalData`. When the window opens, v2 takes a `local-data.json` that 1.x wrote (once per copy), never its own.
- **The update chain:** `src-tauri/scripts/package.mjs` makes the files under the names 1.2.8 looks for (`MiniVault-<v>-mac-arm64.zip`, `-win-<arch>.zip`, `-win-<arch>-setup.exe`, `SHA256SUMS`). The installer keeps 1.x's AppId and removes 1.x's Electron files. `scripts/update-chain-mac.ts` runs 1.2.8's own update code against a fake release list: v2 is offered only with beta versions on, then checked, unpacked and swapped in with its signature and git intact.
- **The way back:** a v2 beta with beta versions turned off is offered the newest normal release ("Go back to 1.2.8"). `core/tests/read_by_1x.rs` runs 1.x's own readers on what v2 writes (settings, GitHub and Google sign-in).
- **Same folder:** `core/tests/same_folder.rs`: 1.x and v2 take turns in one vault folder (work in progress, a check-in waiting for its upload, undo, get latest).
- **CI** (`.github/workflows/v2.yml`, `v2` branch only, read-only, no secrets, nothing uploaded): core tests, then the real build on macOS, Windows x64 and ARM64: identity, release files, 1.2.8's update code (Mac), 1.2.8's public installer followed by v2's (Windows), start, link hand-over, uninstall.

Known limits:

- A Windows copy **unpacked from the zip** (not installed) is not updated to v2: 1.2.8 refuses a new folder without 1.x's Electron files (`update.folder`), safely, and the person installs v2 by hand. Installed copies update normally. **Decided 2026-12-14:** the zip stays (1.2.8's updater uses it), and the release notes say that a copy unpacked from the zip installs v2 with the installer.
- Going back to 1.x keeps settings, sign-in and vaults, but window choices made in v2 (favourites and so on) are not carried back: 1.x still has its own from before.
- v2 needs WebView2 on Windows (part of Windows 11 and of Edge on Windows 10). **Decided 2026-12-14:** the installer carries Microsoft's WebView2 bootstrapper (downloaded by `package.mjs` from Microsoft) and runs it silently only when WebView2 is missing. Not yet tried on a computer without WebView2.
- The SolidWorks bridge still has to be tried on Windows with SolidWorks. Never launch the real-id build on a computer with MiniVault installed: it uses the same id and sign-in.

Left for the release itself (needs the user's yes): a release workflow for v2 tags (today's `release.yml` builds 1.x with Electron), then a GitHub **pre-release** `v2.0.0-beta.1` with the packed files.


## Wanted in v2 (from the user, 2026-12-11; all 14 done, in 2.0.0-beta.1)

UI changes need screenshots and the user's approval before they are pushed.

1. **Reconnecting reuses the folder (must):** choosing a folder that already is a clone of the same repo opens it as it is, instead of cloning a new copy inside it (seen in 1.x). A target inside another vault is refused, and the dialog shows the final path before connecting.
2. **To-dos for several people:** a to-do can be assigned to more than one person.
3. **Files referenced from outside the vault:** when a SolidWorks file being checked in references parts outside the vault, MiniVault warns and makes it easy to bring those files in.
4. **PDF preview.**
5. **A nicer Structure tab:** for example a mind-map-like view of assemblies and their parts.
6. **Resizing the window:** the layout handles every window size better.
7. **Remember the window:** size and position are kept between starts.
8. **Copy and move several files:** select several files and copy or move them in one go.
9. **Better folder handling:** smoother folder work overall, and new folders downloaded automatically when they are under a size limit.
10. **"Checked out by me" and its buttons:** clearer, with colours for each status.
11. **Scroll bars only while scrolling:** no scroll bar showing all the time; it appears when the user scrolls (or hovers the edge) and fades away after. On macOS this is the system behaviour once the custom `::-webkit-scrollbar` styling in `styles.css` is removed, and it then also follows the system setting (people who chose "always show" keep them). Windows (WebView2) shows them always by default, so there the thumb is transparent until the area is scrolled or hovered.
12. **Coloured icon tiles (agreed 2026-12-14):** each sidebar icon (Overview, Files, Structure, To-do, Comments, Changes, Activity, Check, Team, Settings, Guide, Switch vault) sits on its own small rounded tile in a colour of its own, like the sidebar of System Settings on macOS: for example blue for Files, green for Check, orange for To-do. The glyph is white on the tile; the tile has a faint top highlight so it fits the glass sidebar, but it is not glass itself (glass on 18 px line icons turns to noise, and Apple keeps glass for bars and panels, not single icons). Colours must not clash with the status colours (green fine, orange attention, red problem, blue mine); a selected tab keeps its tile and gets the existing highlight. Works the same on Windows. Icons elsewhere (buttons, menus) stay as line icons in the text colour. Screenshots in light and dark, and the user's approval, before anything is pushed.
13. **SolidWorks properties from MiniVault (issue #12, with the user's change):** right-click a file and choose **Properties** to see and edit its SolidWorks custom properties (Ritningsnummer, Projektnamn, Utgåva, Konstruerad av, Massa and so on) from MiniVault; and, as #12 asks, a mapping in Settings so vault fields (revision, who checked it in, release) can fill chosen properties on check-in or release. Writing goes through the SolidWorks bridge on Windows, only into a file checked out by me, and the dialog shows what will change before it is written. Must be tested later on Windows with SolidWorks before it ships; reading properties already works.
14. **A simpler app (agreed 2026-12-14, all eight points approved by the user):** less on screen at once, the same things one click away.
    - **Search as an icon:** the filter box is a search icon until clicked (or Cmd/Ctrl+F), then opens; it stays open while it has text. (The user's own idea.)
    - **Fewer buttons in the top row:** keep Get latest and Add files; New folder, Folders… and Export… go into one "More" (…) menu.
    - **One filter menu instead of the row of filter buttons:** "Filter: All ▾" with the choices inside, and a small chip that shows an active filter with an ✕; Group by and Columns move into one "View" menu.
    - **The four figures only where they help:** on Overview and Files, not above every tab (To-do, Comments, Check and the others get the room).
    - **Row details on hover or selection:** links like "Ask for the file" under a status show when the row is hovered or selected, not on every row.
    - **A shorter sidebar bottom:** Team, Guide and Switch vault move into the menu behind your name; theme and language move into Settings.
    - **Updates as a dot, not a banner:** "can go back to 1.2.9" and similar notes become a dot on "Check for updates" instead of a bar across the window (real problems, like being offline, keep their banner).
    - **No repeated names:** the page title says "Files", not "Files team/demo"; the vault name is already in the sidebar.

## Planned for the next beta (from the user, 2026-12-14; done, in 2.0.0-beta.2)

2.0.0-beta.1 is published as a pre-release and works on the user's Mac (view only). Two wishes for
the next version; like every UI change they need screenshots in light and dark and the user's
approval before they are pushed.

### 15. A custom title bar (done: macOS as planned; on Windows the user chose to keep the system bar in the app's light or dark colour instead of a bar of our own)

Today the window has the system's grey title bar with "MiniVault", and the app's own background
starts under it, so the window looks like two pieces. The wish: the app's background and sidebar
reach the top edge, as in Finder, Notes or Linear.

- **macOS:** keep the system's window buttons and window behaviour, and only hide the bar:
  `titleBarStyle: "Overlay"`, `hiddenTitle: true` and the window buttons moved in with
  `trafficLightPosition` so they sit inside the sidebar's top corner. The menu bar stays at the top
  of the screen, as every Mac app has it.
- **Windows:** the system bar is replaced by our own: `decorations: false`, a 36 px bar drawn by the
  app with the menus (File, Vault, Actions, View, Help, the same items as `menu.rs`, in the app's
  own menu style), the vault name, and minimise, maximise and close. Windows 11's snap layouts (the
  menu on hovering maximise) need the maximise button to answer the system's hit test; check whether
  Tauri 2 offers it, and keep the system bar if it does not rather than lose snap layouts.
- **Both:** a drag area (`data-tauri-drag-region`) over the empty part of the top bar, double-click
  to zoom (macOS) or maximise (Windows), the page title and search placed so nothing sits under the
  window buttons, and full screen (where the buttons disappear) checked too.
- **Risks:** a drag area that swallows clicks on buttons; keyboard focus on the Windows window
  buttons; Windows' own accessibility (Narrator reads the bar); WebView2's resize border when
  `decorations` is off. Each is checked on Windows x64 and ARM64 in CI where possible and by hand.
- **Done when:** screenshots on Mac (light, dark, full screen, smallest window) and Windows (light,
  dark, maximised, snapped), and CI's start and link tests still green.

### 16. Better "super" glass (replaced by 17: the user rejected a see-through window)

Today's glass is CSS `backdrop-filter: blur(...) saturate(...)` on the sidebar, the action bar,
menus and the overlay (styles.css, "MiniVault 2 design, step 1"), with an extra reflection at the
"super" level. It reads as frosted glass because the blur is strong and the background behind it is
the app's own gradient, so there is little to see through.

What real (Liquid) glass has that ours lacks: what is behind stays sharp enough to recognise, the
edge bends the light (refraction), there is a bright specular rim, and the colour of what is behind
comes through. Options, from most to least real:

1. **Native window material behind the app** (macOS `NSVisualEffectView`, on macOS 26 also
   `NSGlassEffectView`; Windows 11 Mica or Acrylic), through the `window-vibrancy` crate or Tauri's
   window effects with a transparent window. The desktop and other windows then show through the
   sidebar for real. Only the window background can be native; panels inside the page stay CSS.
2. **Clearer CSS glass at the super level:** much less blur (4–8 px instead of 12–22 px), more
   saturation, a thin bright rim (inset highlights on the top and left edges) and a soft inner
   shadow on the opposite edges, and a lighter tint, so the background reads through.
3. **Refraction at the edges:** an SVG displacement filter used as `backdrop-filter: url(#lens)`.
   It works in Chromium (WebView2 on Windows) but not in WebKit (the Mac), so on the Mac it would
   be faked with a gradient rim. Only if 1 and 2 are not enough.

Plan: try 2 first (cheap, both systems), then 1 on the sidebar behind a setting, and compare
screenshots side by side with the user. Rules stay: never glass on glass, never an animated
backdrop-filter, solid surfaces with Reduce transparency and Increase contrast, text contrast at
least 4.5:1 on every background (check over a light and a busy desktop when the window is see-
through), and a check that scrolling the file list stays smooth on a slow Windows computer.

### 17–21. A clearer, glassier MiniVault (from the user, 2026-12-14; all done, in 2.0.0-beta.2)

Goal: MiniVault should feel like a modern Mac app, not a table in a window. Content floats in
glass modules, what you worked on last is one click away, what must be done by when is visible at a
glance, and the glass on the Mac is real, clear glass. Built in this order; each step shown as
screenshots (light and dark) before it is pushed.

17. **Liquid glass on the controls, not a see-through window** (changed by the user 2026-12-14
    after trying the system's real glass behind the window: the app must not be see-through).
    The window stays solid with today's colour field behind everything; buttons, chips, tabs, the
    figures, menus, the sidebar and the floating modules become liquid glass over that colour
    field: a clear fill, the colour behind seen through a light blur, a bright specular rim on the
    top edge, a soft inner shadow on the bottom edge, and a highlight that follows hover and press.
    The system's own NSGlassEffectView cannot be put on single parts of a web page, so this is
    done in CSS (an SVG lens filter for refraction where the web view supports it, Windows;
    a gradient rim on the Mac). Reduce transparency and Increase contrast give solid controls.
18. **Floating glass modules for every list** (Files, To-do, Comments, Changes, Activity, Check):
    each group (folder, assembly, person, day) is its own floating card with air between them,
    quiet rows inside. **A setting turns it off** (Settings → Appearance: "Floating modules"), which
    gives today's plain list.
19. **Recently opened**: the last files this person opened in this vault, kept on this computer.
    Only your own, never the team's (decided by the user 2026-12-14); one list per person and vault.
    Shown as preview cards at the top of Overview, first in the command palette (⌘K) before typing,
    and as a small foldable section in the sidebar.
20. **Miller columns in Structure**: as in Finder, assembly → sub-assemblies → parts → drawings;
    choosing an item opens the next column, the last column shows the preview, status and actions.
    The map stays as its own mode.
21. **Calendar for to-dos**: month, week and day views (the user's example: big date row, today
    marked, coloured blocks per day, a small month calendar beside it), in MiniVault's own colours
    and glass. To-dos with a due date appear on their day; dragging one to another day changes its
    due date; overdue ones are red. Optionally also reviews, changes and long check-outs.
    **Only MiniVault's own to-dos**: no Google or Outlook sync (decided by the user 2026-12-14). Its
    own tab in the sidebar under To-do, and on **Overview** a card "Due today" (and overdue) so
    what must be done today is seen first.

## Review: security, bugs, speed and design (2026-12-14)

**Status for 2.0.0-beta.2:**
- **Fixed:** security 1–4 and 7, and from 8 the picture types, the random token and the docs note
  (SECURITY.md and README already say what "Remember me" does); bugs 1–3; speed 1 for PDFs;
  design 1–3 and 5–7, and from 8 the quiet zero figures on Overview.
- **Left on purpose:** `sandbox` on the PDF frame (it turns off the built-in PDF viewer in
  WebView2; the page policy and the `mvfile:` protocol already limit it); `content-visibility`
  (it has no effect on table rows, so a long list needs a virtual list instead, if ever needed);
  previews through the protocol (they are small, 96 px); design 4 (sticky assembly headers: the
  Miller columns cover much of it, wait for feedback on beta.2) and the rest of 8.
- **Needs the user:** signing the app and the updates (5–6): keys or a SignPath application are
  the user's to create.
- **Needs Windows:** the SolidWorks bridge with SolidWorks, and the installer on a computer
  without WebView2.

The user asked for a read-through so that companies dare to use MiniVault. Nothing below is fixed
yet; each item is a task for a coming version.

**What is already good (checked):** no `innerHTML` anywhere in the window (React escapes all text,
so a comment or file name cannot run code); the GitHub token reaches Git through environment
variables (`GIT_CONFIG_*`), never the command line or a credential helper, so it is not in the
process list; tokens and secrets are removed from diagnostics and issue reports (`report::redact`);
the session file is written atomically with mode 0600; `minivault://` links only select a file
that is already in the list (owner and repo checked, nothing is opened or run); the SolidWorks
bridge and the Windows updater get their data from files and arguments, never from text pasted into
a script; updates come only from this repository's releases and are checked against SHA256SUMS;
`npm audit` finds 0 known vulnerabilities in the app's packages (both package.json files).

### Security (most important first)

1. **No Content Security Policy** (`tauri.conf.json` has `"csp": null`). Every API method is open to
   the window, so if text from a teammate or GitHub ever did run as code it could do everything the
   app can. React prevents that today; a CSP (`default-src 'self'; img-src 'self' data: blob:;
   frame-src blob:; script-src 'self'`) is the second lock. Check that the bridge script, previews
   and PDF frames still work.
2. **Opening a file runs it if it is a program.** `openFile` opens any file in the vault with the
   system, so an `.exe`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.lnk`, `.msi`, `.app` or `.command`
   checked in by someone (or by a stolen account) starts when a colleague double-clicks it. Ask
   first ("This is a program. Run it?") or refuse, and show such files with a warning icon.
3. **Paths from the window are not always checked to be inside the vault.** `openFile`,
   `showInFolder` and `pdfData` join the given path to the vault folder without the `inside()` check
   that `openBackup` has, so an absolute path or `..` would reach other folders. Only matters
   together with item 1, but every method that takes a path should go through one check.
4. **Release builds still obey the test variables** (`MINIVAULT_GITHUB_API`, `MINIVAULT_AUTH_PREFIX`,
   `MINIVAULT_UPDATE_API`, `MINIVAULT_GIT_REMOTE` and the others in `config.rs`). Someone who can set
   environment variables for the user could send the token or the update check to their own server.
   The real build (`real-id`) should ignore them.
5. **Updates are checked, but not signed.** SHA256SUMS sits in the same release as the files, so it
   catches a broken download but not a release replaced by someone who took over the GitHub account.
   Options: a signature (minisign/ed25519; the private key must be made and kept by the user, never
   by Claude), and two-factor sign-in plus a protected `v*` tag rule on GitHub, which cost nothing.
6. **Apps that are not signed.** Windows SmartScreen and macOS Gatekeeper warn, and many companies
   block unsigned programs. Free route for Windows: SignPath Foundation signs open-source projects
   for free. macOS notarisation needs Apple's paid developer account (against "keep it free"), so
   the Mac stays "right-click → Open" unless the user decides otherwise.
7. **Rust packages are not watched.** Dependabot covers npm and GitHub Actions but not Cargo
   (`src-tauri`); add it, and `cargo audit` (free) to the v2 CI. Also: the npm group in
   `dependabot.yml` is called `alla`; rename it `all` (English on GitHub).
8. **Smaller points:** `open_url` also allows `http://` (only `https://` is needed); the PDF frame
   has no `sandbox` attribute; pictures in comments use the `type` written by whoever posted them
   (accept only `image/jpeg` and `image/png`); the one-copy-at-a-time token is made with
   `RandomState` (use the system's random source); the session file keeps the token in plain text
   by the user's choice (no Keychain): for companies, say in the docs that "Remember me" off keeps it
   in memory only.

### Bugs and robustness

1. **One panic closes the whole app.** Release builds use `panic = "abort"`, and the core has about
   15 `unwrap()` on values that are expected to be there. None of them looked reachable with bad data
   in this read, but a future one would crash every user that opens the same vault. Catch panics at
   the `mv` command boundary (answer with an error instead) and keep `abort` only outside it.
2. **Every lock uses `lock().unwrap()`** (about 110 places). With the catch above, a panic while a
   lock is held would make every later call fail. Use `unwrap_or_else(|e| e.into_inner())` or
   `parking_lot`.
3. **The one-copy listener serves one start at a time** and reads a line without a size limit; a
   local program that connects and waits holds back link hand-over for up to 2 s per connection.
   Limit the line length and handle each start on its own thread.

### Speed

1. **PDFs and previews travel as base64 text through the API** (up to 60 MB for a PDF, which
   becomes about 80 MB of text, then is turned back into bytes in JavaScript). A Tauri custom
   protocol (`minivault-file://`) that streams the bytes would use far less memory and start faster.
2. **The file list draws every row.** With thousands of files, add `content-visibility: auto` with
   a fixed row height (cheap) or a virtual list (more work), as planned in design P5.
3. **The status refresh every 30 s** runs `git ls-files`, `status` and the lock list. Fine for
   today's vaults; measure on a vault with 10 000 files before optimising.

### Design: the parts in focus (the file list first)

Seen in the user's screenshot of 2.0.0-beta.1 (Files, grouped by assembly, dark). It works but looks
plain: every row says the same thing, and the eye has nowhere to go. Proposals, to be shown as
screenshots (light and dark) and approved before anything is pushed:

1. **Kind tiles instead of empty boxes.** Without a preview, the grey square says nothing. Show a
   small coloured tile with the kind (ASM, PRT, DRW, PDF, STEP) in the style of the sidebar tiles;
   the real preview replaces it when there is one.
2. **Status only when it says something.** "Available" on every row is noise. Show nothing (or a
   faint dot) for available files, and a clear chip only for "Checked out by me" (blue), "Checked
   out by Anna" (orange, with her initials), "Newer on server", "Changed" and "Only on this
   computer". The rows that need attention then stand out at once.
3. **A clearer version.** "–.1" reads like a typo. Show the revision as a letter badge (A, B) when
   released, and the version as "v1" in muted text, e.g. `A · v3` or just `v1`.
4. **Assembly groups as real headers.** Today the group band repeats the assembly's own row below
   it. Make the band the assembly itself (tile, name, number of parts, status) with a fold arrow,
   keep it in view while scrolling (sticky), and indent its parts slightly with a thin guide line.
5. **Quieter details.** "Used in 1" on every part moves into the hover text and the side panel
   (or shows only when a part is used in two or more assemblies); the file extension is shown
   muted after the name, so the part name reads first.
6. **Calmer table frame.** A lighter card (no heavy border, a hairline between rows instead of
   bands), a hover row with a soft tint, the selected row with a blue edge and tint, and a visible
   focus ring for the keyboard.
7. **Shorter filter hint.** "Shown as if each assembly had a folder of its own. Nothing is moved."
   becomes a chip "Grouped by assembly ✕" next to the filter; the long text goes into its hover text.
8. **The same treatment for the other focus areas:** the Overview figures (numbers that are 0 shown
   muted, the ones that need action in colour), the side panel header (preview large, the file's
   status and actions under it), and the empty states.

## New logo and app icon (from the user, 2026-12-14; done in the app, GitHub documentation at the v2 release)

The user's new mark: a steel cube inside a riveted ring, with a warm gold edge light. Two
versions, kept as originals in `docs/v2-assets/`: `new-logo-dark.webp` (dark tile) and
`new-logo-light.webp` (light tile), each 2000×2000. Only planned: nothing is built or replaced yet,
and the result needs screenshots and the user's approval like every UI change.

1. **App icon** (Dock, taskbar, installer, Finder): made from the new mark.
   - Files to replace: `src-tauri/icons/` (32×32, 128×128, 128×128@2x, `icon.png`, `icon.icns`,
     `icon.ico`), `build/icon.png` and `build/installer/icon.ico`; the spike's copies can stay.
   - The originals are raster images on a white canvas with a drawn tile, so the icon needs a
     transparent background cut to the tile (macOS draws no tile of its own for a non-Liquid-Glass
     icon; check that the corner radius and margin match macOS's grid, about 10 % margin), and
     every size made from the 2000 px original (`tauri icon` can generate the set from one PNG).
   - Which tile goes in the icon: the dark one (`new-logo-dark.webp`), chosen by the user 2026-12-14. macOS 26 can also show a light,
     dark and tinted icon from an Icon Composer file; that is a later option, not needed for v2.
   - Check at 16 and 32 px (taskbar, Finder list): the rivets and gold edge may turn to noise; a
     simplified small size (cube and ring only) may be needed.
2. **The logo in the app** (sidebar, sign-in, vault picker, guide): today `assets/logo-mono.svg`
   (used in `ui.tsx` Brand, `VaultView.tsx` sidebar, `Prefs.tsx` guide).
   - The new mark is a detailed raster image; at 24–32 px in the sidebar it needs either a small
     PNG/WebP at 2× and 3×, or a simplified SVG (cube in a ring) drawn from it. Recommended: an
     SVG for the small sizes, so it stays sharp and can follow light and dark; the full raster
     mark only where it is shown large (sign-in, about).
   - Light and dark: the light tile in the light theme, the dark one in the dark theme.
3. **GitHub documentation, at the v2 release** (not before): `README.md` banner
   (`assets/banner.png`) and any logo in `docs/`, `assets/logo.png`/`logo.svg`/`icon.svg`, and the
   release notes of `v2.0.0-beta.1`. 1.x keeps its icon until v2 is released, so people on 1.x
   are not confused.

Verification: the icon in the Dock and Finder (dev build `se.minivault.v2dev`, never the real
id on this Mac), the Windows installer and taskbar in CI or by the user, the logo in both themes
in the app, screenshots to the user before anything is pushed.

## 2.0.0-beta.5 (from the user, 2026-12-15)

Done and in the changelog (merged on `v2`, not released): the menu at the top with search first,
the calmer look (type scale, radii, shadows, solid cards, glass only on floating layers), the
toolbar only on Files and Structure, quieter To-do and Comments rows, contrast, and the keyboard
and screen reader fixes. Checked with impeccable critique (26 → 28 of 40, detector 5 → 0) and the
Apple HIG; screenshots 52–73 in `docs/v2-screens/`.

Built 2026-12-15 (tested in Rust against the fake Drive; the screens for Drive could not be taken
because the dev app has no Google vault, so the logic is covered by `tests/drive.rs` and the
steps by reading the code):
1. **Drive steps in Test connection** (`google`, `driveFolder`, `driveObjects`), only for vaults on
   Google Drive; the fix `fixDriveObjects` sends missing versions again from this computer.
   Restoring from Drive's trash was left out: the fake Drive cannot trash, and it is not known to
   work against real Google.
2. **Storage in GitHub LFS** labelled as an estimate, with `openGithubBilling` (the personal URL is
   from GitHub's docs; the organization URL is the usual `organizations/<org>/settings/billing`).

Open from the design pass: eight of nine places are icons only below 1500 px; Files still stacks
   figures, toolbar, filter and header; Windows and a measured contrast check across every surface.

## 2.0.1 to 2.0.3 (from the user, 2026-12-17): two optional modules, off by default

Source: a prompt the user got from Gemini. **Only planned here, nothing is built.** Two new
modules the user wants: (1) AI integration, (2) safe organizing of the vault with CAD reference
updates (SolidWorks first). They are spread over 2.0.1 to 2.0.3, see "Decisions" below; the fixes already listed (the beta.6 list: open items from 2.0.0, see "Still open" above and `v2-beta6-todo` in memory) go first in 2.0.1.

### The rule that comes first: opt-in, off, and nothing runs

- Three separate switches in Settings, This computer: **AI features**, **Vault organizer**,
  **SolidWorks reference updates**. All `false` on a new install and for everyone who updates.
  The existing "write version and revision into SolidWorks files" switch is already off by
  default; these follow the same pattern (`settings.rs`).
- With a switch off, its code does not start: no MCP server process, no network call to any model,
  no PowerShell/COM call to SolidWorks, no extra menu entries or tabs. MiniVault must work exactly
  as 2.0.0 does. A test checks the three defaults and that a `false` switch makes every related
  API method answer "not enabled" (like `err.betaReadOnly` does for the Beta).
- Local-only switches (like the layout and glass ones): they belong to the computer, not to the
  vault, so one person's choice never turns anything on for the team.

### Step 1 answered: what MiniVault is today

(From reading the code on 2026-12-17; the real analysis still has to be repeated when work starts.)

- **Stack:** Tauri 2, Rust core in `src-tauri/core`, React + TypeScript UI. Everything the UI does
  goes through one seam, `src/shared/api.ts` (`MiniVaultApi`), `API_METHODS` on the UI side and
  `METHODS` + dispatch in `src-tauri/core/src/api.rs`. A new module is new methods behind that seam.
- **Data:** the vault is an ordinary Git repository with Git LFS locks. Files and folders are real
  paths on disk. Revisions are annotated tags `rev/<file>/<letter>`; comments, to-dos, change
  orders, reviews and checks are small files in the repository (the "board", `vault.rs`/`board`);
  structure (BOM, where-used) is read from the SolidWorks files themselves (`structure.rs`,
  `solidworks.rs`), so it needs no SolidWorks. Settings are per computer (`settings.rs`,
  `local_data.rs`) or per vault (the board).
- **Moves today:** `move_files` (vault.rs) moves files in Git, revisions follow the file, and
  `docs/` + README already say: after a move, open and save the assemblies and drawings that use
  it. **That is the gap module 2 closes.**
- **SolidWorks today:** `sw_bridge.rs` + `sw_bridge.ps1` talk to the **installed** SolidWorks
  through COM, late-bound, from a small PowerShell script. No SolidWorks DLL is in the repository
  and none is needed: the script finds SolidWorks through its COM registration and falls back
  cleanly when it is not installed. So the answer to the prompt's question 3 is **yes, no
  proprietary DLLs, and we should not add `SolidWorks.Interop.*.dll` either**; keep the PowerShell
  late-binding approach (it also works on ARM Windows and needs no .NET build in CI).
  Document Manager API is out, as the prompt says (separate licence key).
- **SolidWorks calls, read from the SolidWorks 2025 type library on 2026-12-17** (Windows test, see
  "Windows test" below; names and argument types only, no descriptions, so what the flags mean is
  still unverified and must be tried on copies):
  - `ISldWorks.ReplaceReferencedDocument(BSTR ReferencingDocument, BSTR ReferencedDocument,
    BSTR NewReference) -> BOOL` exists. It is on `ISldWorks`, not on the document's extension.
  - **`MoveOrRenameDocument` does not exist** in this version (not on `ISldWorks`, `IModelDoc2`,
    `IModelDocExtension` or `IAssemblyDoc`). Use instead: `ISldWorks.MoveDocument(BSTR SourceDoc,
    BSTR DestDoc, VARIANT FromChildren, VARIANT ToChildren, long Option) -> long` for moves and
    `IModelDocExtension.RenameDocument(BSTR NewName) -> long` for renames (`HasRenamedDocuments()`
    tells if there are any).
  - Also useful: `ISldWorks.GetDocumentDependencies2`, `ISldWorks.SetMissingReferencePathName`,
    `IModelDocExtension.GetDependencies` / `ListExternalFileReferences2`, `IAssemblyDoc.ReplaceComponents2`.
  - **Lessons from the bridge for the updater:** late-bound calls with a null object argument fail
    (see the STEP bug); prefer methods with plain arguments, check every returned value, and do
    not rely on `GetActiveObject` finding SolidWorks (see 6.2 in the Windows test).

### Module 2: organize the vault, then keep references right

Build this first: it is useful without any AI, and the AI module then only *proposes* plans for it.

1. **A plan engine (no UI at first).** A plan is a list of steps (`create folder`, `move`, `rename`)
   computed from the current tree. `dry_run(plan)` returns a diff (before → after per file, what
   would break, what is skipped and why) and touches nothing. `apply(plan, approved_steps)` runs
   only the approved steps. Rust, in a new module next to `vault.rs`; unit tests on a fake vault
   like the existing `tests/`.
2. **Safety rules in the engine, not in the UI:**
   - Files that are **released** (have a revision tag) or **locked by someone else** are never
     moved by a plan: they show up in the diff as "skipped" with the reason.
   - A file must be checked out by me to change it. Updating references **edits the referencing
     assemblies and drawings**, so each of them must be checked out first. If any cannot be (locked
     by someone else), the step is refused before anything is changed.
   - One plan = one transaction: if a step fails, everything already done in that plan is rolled
     back (move files back, restore the saved copies) rather than leaving broken links.
   - A saved copy of every file the plan changes is kept first (the same backup mechanism as
     `new_backup_dir`).
3. **Undo.** A transaction log in the vault's local data (not in the repository): plan id, steps,
   backup folder, result. "Undo last reorganization" replays it backwards. Undo is only offered
   while nothing it touched has been changed again; otherwise it explains what stands in the way.
4. **A configurable naming standard** (for example a pattern with parts such as
   `<part number>-<description>`, with an example preview), stored per vault in the board so the
   whole team shares it. Used by the plan engine to suggest renames; without AI it still works
   as a "fix names that do not follow the standard" check next to the Check tab.
5. **Preview and approval UI:** a dialog with the diff, a checkbox per step (and "approve all"),
   skipped files greyed out with the reason. Nothing runs without the user's click.
6. **Reference handling behind an abstract `ReferenceUpdater`:** a small trait with
   `can_update()`, `plan(moves) -> changes`, `apply(changes)`, `rollback(changes)`.
   - `SolidWorksUpdater` (Windows, needs SolidWorks and its switch on): uses the bridge to update
     references in `.sldasm` / `.slddrw` when a `.sldprt` or sub-assembly moves or is renamed.
     Refuses and rolls back when SolidWorks is missing, a file is open in SolidWorks (never save a
     file with unsaved changes, the rule in `sw_bridge.rs`), or one reference cannot be updated.
   - `NoUpdater`: what everyone else gets (see next point).
   - Later: FreeCAD or others can implement the same trait.
7. **Virtual organizing** for people without SolidWorks integration: this builds on the virtual
   folders MiniVault already has ("group the file list by assembly"). The idea from the prompt, a
   fixed internal id per file plus display names and virtual folders kept in the database, is a
   **bigger change** than it looks: files in a Git repository are their paths, so a stable id
   would mean a mapping file in the board and the real files staying where they are. Treat it as
   an experiment inside module 2: first extend the existing virtual folders (shared in the board,
   shown in Files and Structure, no files moved, no references touched), and only then decide
   whether stable ids are worth the complexity. Real moves with `NoUpdater` must keep the warning
   MiniVault shows today.

### Module 1: AI integration (read-only first)

- **Provider:** any **OpenAI-compatible API**, set per computer: base URL, model name, and an
  optional key. Cloud services and local ones (Ollama, LM Studio) both work through the same
  setting. Keep it free ([[keep-it-free]] in memory): local models cost nothing, a cloud key is the
  user's own.
- **The key is stored like the sign-in token** (`token_store.rs`: a file only your user can read,
  never the OS keychain and never `safeStorage`, the standing rule).
- **A tool layer, not file access.** A small set of **read-only** tools on top of the existing
  API, each with a fixed input and output shape:
  - search parts and documents in plain language (over names, part numbers, descriptions,
    comments; the existing search is the base),
  - get the BOM and the assembly structure, and **impact analysis** (which assemblies and
    drawings use this part; `structure.rs` already has where-used),
  - suggest metadata and categories, summarise a file's revision history,
  - propose a plan for "Organize my vault" **as a plan object for the engine above**, never as
    actions.
  The AI can **never write to the file system or to Git**. Anything that changes a file goes
  through the plan engine, its dry run and the user's approval.
- **MCP:** expose the same tools as an MCP server so other AI clients can use them. A separate
  small process (a second binary next to the app), started **only** when the AI switch is on, local
  stdio only (no open network port), read-only first. The in-app assistant and MCP use the same
  tool layer, so there is one set of rules to test.
- **Privacy, to decide with the user before building:** with a cloud model, file names, part
  numbers and comments leave the computer. The Settings text must say that, and a "what will be
  sent" preview should be possible. Never send file contents, tokens or other people's names
  unless the user opts in. A local model sends nothing out.
- **Cost of mistakes:** model answers can be wrong; the UI labels AI suggestions as suggestions,
  and every result links to the real file or step it is about.

### Decisions (2026-12-17, the user asked for the plan to be reshaped as I think best)

1. **Three releases instead of one big one.** The riskiest thing here is writing into other
   people's CAD files, and it can only be tried on the user's Windows computer with SolidWorks.
   Everything that can be tested on a Mac and in the fake vaults goes out first.
   - **2.0.1:** the waiting fixes (the beta.6 list) + the three switches + the organizer core
     (plan, dry run, rules, undo, naming standard, preview UI) with **no** reference updating.
   - **2.0.2:** `SolidWorksUpdater` (references updated on move and rename) and the virtual
     folders extension. A test session on Windows is part of the release, not an afterthought.
   - **2.0.3:** AI and MCP, read-only tools, then plan proposals.
2. **Until the SolidWorks updater exists, the organizer refuses what it cannot do safely.** A file
   that other files reference (the structure already knows this: where-used) is **skipped** in the
   plan with "used by N files; turn on SolidWorks reference updates", not moved with a warning.
   Files nothing refers to (loose documents, STEP, PDFs, drawings nothing uses) and plain folder
   work can be organized in 2.0.1. This is stricter than today's manual move on purpose.
3. **The organizer is useful without AI and ships first.** In 2.0.3 the AI only *proposes* a plan
   object; the same engine, dry run and approval apply. No second path to the file system.
4. **Privacy default for cloud models:** only file names, part numbers and descriptions may be
   sent, never comments, people's names, tokens or file contents. Settings shows exactly what a
   request contains before the first use ("what will be sent"). A local model (Ollama, LM
   Studio) is the suggested first choice and sends nothing out.
5. **Virtual organizing with stable ids is postponed**, not promised: first extend today's shared
   virtual folders (2.0.2); only build ids if that turns out not to be enough.
6. **Undo is limited honestly:** it works while nothing the plan touched has changed since;
   otherwise it says what stands in the way. Undo never touches a file someone else has since
   checked out.

### Order inside each release and what is checked

**2.0.1**
1. **The fixes that are really left** (checked 2026-12-17; most of the old beta.6 list was done in
   2.0.0 and is not repeated here: window buttons centred, the top bar collapsing by its own width,
   the status colours, Test connection wording and list). They go first so the new modules do not
   hold them back:
   - **Windows test findings** (2026-12-17), see the section "Windows test" at the end; they come
     first because two of them are real bugs: STEP export fails, and the bridge can close a
     SolidWorks it did not start.
   - Top bar: a "More" menu for the least-used places, with their badges, instead of only
     collapsing labels.
   - Files page: it stacks figures, toolbar, filter and header; merge them into fewer rows.
   - Settings: the tab highlight is explained: the dialog is centred vertically and its height
     changes with the tab, so the tab row moves (74 px measured) and the pointer ends up over
     another tab, which gets the hover shade. Fix: a fixed height for the dialog, and a clearer
     "selected" look than hover.
   - Plural forms in Test connection and the storage texts (en and sv), checked in the app.
   - The organization billing link (`organizations/<org>/settings/billing`), verified with a real
     organization.
   - Google Drive with **two different Google accounts** (only the same account on two computers
     is tried): both must see the whole history; the `drive.file` scope is the open question.
   - Hardening from the external review that was left: a stricter CSP also in
     `tauri.conf.json` (the page already has one as a meta tag; needs a test that the app still
     talks to its core), and signed updates (today: SHA-256 over HTTPS only; needs a signing key).
2. Settings and the three off-by-default switches, with the test that "nothing runs when off".
3. Plan engine: dry run, skip rules (released, locked by someone else, referenced by other files),
   one-plan-one-transaction with rollback, transaction + undo log. Rust tests on a fake vault: a
   dry run changes nothing, a failing step rolls everything back, undo restores, skipped files are
   never touched.
4. Naming standard (per vault, in the board), the preview and approve dialog, `NoUpdater`.

**2.0.2**
5. `ReferenceUpdater` trait with `SolidWorksUpdater`; verify the SolidWorks calls first (see above);
   the plan then also moves referenced files, checking out every referencing file first and
   rolling back when anything fails. Tried on the user's Windows computer before release.
6. Extend the shared virtual folders.

**2.0.3**
7. Read-only tool layer, the in-app assistant, the MCP server, then "propose a plan".

Verification at the end of each release: MiniVault starts and works normally with all three
switches off; the tests above; a short note on how to turn each switch on and try it by hand.


## Windows test, 2026-12-17 (report from the user's Windows 11 computer)

Run by a Claude Code session on the user's Windows 11 Home computer (x64, WebView2 159, SolidWorks
2025 SP5) against `v2` at `6e01a5e`, with a dev build (`se.minivault.v2dev`), fake servers and
copies of SolidWorks files. Nothing in the repository was changed. The full report (Swedish), 29
screenshots, logs and the bridge test scripts are kept outside the repository in
`~/Projekt/MiniVault-windows-test-2026-12-17/` (Swedish, so not committed).

### What worked

- `npm ci`, `npm run build` and the debug build (1 min 16 s) on Windows. JS tests 106 of 108 passed
  (2 skipped, 0 failed). Rust tests: all files passed except three (below).
- **Top bar on Windows:** at about 1500, 1180 and 905 px nothing overlaps, the system window
  buttons sit right in the system frame (dark frame, no custom title bar), at 905 px the search
  becomes an icon and only the selected place keeps its label. Arrow keys move between places,
  Tab leaves the row, the context menu on a file row was whole and opened upward, the search icon
  did not jump on hover.
- **Light and dark** Overview, Files, Structure, Calendar, Changes, Check (and in dark also
  To-do, Comments, Activity) render cleanly. Background colour off and on works.
- **Test connection:** four green rows with times. The installer embeds and runs the WebView2
  bootstrapper only when WebView2 is missing (read, not run).
- **SolidWorks bridge** (copies only): finds SolidWorks, writes and reads back version and
  revision (7 s), saves a drawing as a valid one-page PDF (7.8 s), makes a read-only file
  writable (0.3 s), and refuses to save a file with unsaved changes in SolidWorks.

### Bugs found (not fixed yet), most important first

1. **STEP export fails** for parts and assemblies: `sw_bridge.ps1` passes
   `DispatchWrapper(null)` as export data to `Extension.SaveAs`, and PowerShell answers "the
   conversion is not valid" (InvalidCast). PDF works because it passes a real export object. Tried:
   `$null` and `Missing` (type mismatch), `UnknownWrapper` (same error); **`$doc.SaveAs3(target, 0,
   1)` works** (184 KB valid STEP AP203). Fix: use `SaveAs3` for anything but drawings-to-PDF. The
   script is shared word for word with 1.x (`src/main/solidworks-bridge.ts`, a test compares them),
   so **1.x has the same bug**; patching 1.x is a decision for the user (the rule is not to touch
   1.x or `main` unasked).
2. **The bridge can close a SolidWorks it did not start.** `GetActiveObject` only finds a
   SolidWorks started by a user. One started by automation (or running elevated) is not in the
   running object table, so the properties and export jobs create a new instance, hide it
   (`Visible = false`) and end with `ExitApp`, which closed the test instance with a document that
   had unsaved changes, without asking. The "writable" job silently does nothing in that case.
   Fix: before creating an instance, look for a `SLDWORKS` process; if one runs but cannot be
   reached, refuse with a clear message instead of starting a second one; never hide an existing
   instance; only `ExitApp` an instance the bridge started itself and only when nothing in it has
   unsaved changes. Not tried with SolidWorks running as administrator.
3. **A property written through the API does not set the "unsaved" flag** (`GetSaveFlag` stayed
   false), so the unsaved-changes guard cannot see an edit made that way; a property the user
   changed in SolidWorks itself probably does set it (not tried). Check before relying on it.
4. **Settings dialog height** moves the tab row, and the selected tab looks too much like hover
   (2.0.1 list above).
5. **The place icons in the top bar shift** each time the selected place changes, because the
   selected one shows its label and the row is centred again (40 to 60 px per move). It is hard to
   click several places in a row. Options for the user to choose: fixed slots for the icons with
   the label as a tooltip or on its own line, or keep the label and anchor the row to its left.
6. **Sorting of å, ä, ö differs from 1.x** on a Swedish computer. 1.x (Node, `sv-SE`) sorts them
   after z; 2.0 treats them like a and o (`locale_cmp` in `structure.rs`). It changes the order in
   the BOM, the structure and the file lists. **Recommended:** follow the app language: Swedish
   rules (å, ä, ö last) when the interface is Swedish, with a small fixed rule table in Rust (no ICU
   dependency), and make the export test independent of the computer's language.
7. **Tests:**
   - `export.rs` (indented BOM) depends on the computer's language (see 6).
   - `api.rs` (the vault methods through the API) expects no SolidWorks; with SolidWorks installed
     the check-out also runs the bridge's "writable" job (`solidWorksTried: true`). Needs a switch
     (an environment variable) that turns the bridge off in tests.
   - `github.rs` (token keeper "three callers, one renewal", line 202): failed (2 renewals instead
     of 1) only when the whole suite ran at once, passed four times alone. Look at whether it is a
     real race in the keeper, because the guarantee matters in the app.
8. **Dev tooling:** `side-by-side.ts` requires `electron` even with `MINIVAULT_SIDE_ONLY=v2`, which
   tries to download Electron's binary. Make the `require` lazy.

### Decided by the user (2026-12-17)

- **Zero is green** on every Overview tile (also "Checked out by me 0"): nothing waiting is good news.
- **STEP is fixed in 2.0.x only**, not in a 1.2.10. 1.x keeps the bug.
- **Top bar icons stop shifting:** option 1, fixed slots for the place icons with the name as a
  tooltip, **but the look must stay as close to today's as possible** (the user likes how it is
  now): same pill on the selected place, same sizes and spacing, same colours. When building,
  try first to keep the selected pill's label without moving the others (for example a fixed
  slot width that already fits the label at wide windows, and the tooltip only where it does not
  fit), and show the user screenshots of the options before choosing. The place keeps its
  accessible name either way.

### Not tried yet

The sidebar layout, the glass slider, compact density, To-do/Comments/Activity in light, a
window lower than 820 px with the context menu, yellow and red rows in Test connection and the
plural forms (the fake servers are healthy), a SolidWorks started as administrator, and the
installer itself (the zip is not updated to 2.0 by itself, see the changelog).
