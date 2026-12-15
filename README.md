<p align="center">
  <img src="assets/hero.png" alt="MiniVault: check out, check in and release SolidWorks files as a team. The app with its floating menu at the top, on a deep blue glow" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Olsn-Dev/minivault/actions/workflows/v2.yml"><img src="https://github.com/Olsn-Dev/minivault/actions/workflows/v2.yml/badge.svg" alt="Tests"></a>
  <a href="https://github.com/Olsn-Dev/minivault/releases/latest"><img src="https://img.shields.io/github/v/release/Olsn-Dev/minivault?label=latest&color=1B4372" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-4F95DB" alt="Platform: Windows and macOS">
  <img src="https://img.shields.io/badge/language-English%20%7C%20Svenska-4F95DB" alt="Languages: English and Swedish">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-9CC7F0" alt="License: MIT"></a>
</p>

<p align="center">
  <b>Check out, check in and release revisions of SolidWorks files as a team.</b><br>
  Your files live in a private GitHub repository. There is no server to set up, and nothing to install besides the app.
</p>

---

> [!NOTE]
> **MiniVault 2 is here.** The same app, rebuilt with Tauri and Rust so it is about five times smaller (around 25 MB on a Mac), and with a new look: a floating menu at the top with search first, calm cards and glass only on what floats. Your vaults, sign-in and settings carry over, 1.x and 2 can work in the same vault at the same time, and you can go back to 1.2.9 at any time. Everything is tested automatically with two users on Windows and macOS; testing with SolidWorks on Windows is ongoing. See the [roadmap](#roadmap).

## Contents

- [Why MiniVault?](#why-minivault)
- [What is new in 2](#what-is-new-in-2)
- [Features](#features)
- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Your files are safe](#your-files-are-safe)
- [FAQ](#faq)
- [Known limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Development](#development)

## Why MiniVault?

A small team, such as a student racing team, a project group or a small design office, needs the same thing as a large company: **two people must never edit the same file at the same time**, and you must be able to go back to an older version. Real PDM systems usually need a server, licenses and someone to look after them.

MiniVault does the simplest thing that works:

- 🔒 **Check-out with locks.** Only one person at a time can change a file, and everyone else can see who has it.
- 🕓 **Full history.** Every check-in is saved with a comment, and you can get any older version back.
- 🏷️ **Revisions A, B, C …** Mark the version that went to manufacturing.
- ☁️ **GitHub as storage.** A private repository, sign-in with your GitHub account, no server of your own.
- 🧪 **Google Drive storage (beta).** Optionally keep the file contents in a shared Google Drive folder, where each person's uploads use their own free Google storage.
- 📦 **Everything included.** Git and Git LFS ship with the app. You never need to open a terminal.
- 🌍 **English and Swedish.** The app follows your system language, and you can switch at any time.
- 💸 **Free.** Open source, built only with free tools.

## What is new in 2

- **A menu at the top with search first.** Press Cmd/Ctrl+K to find any file or action. Prefer the sidebar? Settings has a switch, and a background colour (a soft blue glow) you can turn off.
- **Smaller and faster.** Tauri and Rust instead of Electron: about 25 MB instead of 133 MB on a Mac.
- **A calmer design.** Solid cards, glass only on what floats, and status colours you can read at a glance: green when nothing waits, yellow for what is for you, orange for what needs attention.
- **Google Drive storage checks itself.** *Test connection* confirms that every version in the history is in the Drive folder, and sends missing ones again with one click.
- **An honest storage figure.** The GitHub LFS number says it is an estimate, with a link to GitHub's own.
- **Undo release, SolidWorks properties, PDF preview**, copy and move of several files at once, and to-dos for more than one person.
- **Better for the keyboard and screen readers:** every place has a name, the menu is one tab stop with arrow keys, and text reaches contrast 4.5:1.

The full list is in the [changelog](CHANGELOG.md).

## Features

| Feature | Status |
|---|---|
| Check out / check in (comment required) / undo check-out | ✅ Done |
| Status per file: available, checked out by me, checked out by someone else (with name) | ✅ Done |
| Files that are not checked out are read-only | ✅ Done |
| Get latest, never overwriting local changes without asking | ✅ Done |
| History per file, and save any older version as a copy | ✅ Done |
| Release revisions (A, B, C …) per file, stored as Git tags | ✅ Done |
| Lifecycle at a glance: *Released* or *Changed since rev B*, and a warning before checking out a released file | ✅ Done |
| Revisions follow a file when it is moved | ✅ Done |
| Export: released revisions as a package for suppliers (with `manifest.csv`), or a CSV list of all files | ✅ Done |
| **Structure** tab: every assembly as a tree of sub-assemblies, parts and drawings, read from the SolidWorks files themselves (no SolidWorks needed), with quantities, where-used and missing files | ✅ Done |
| Preview pictures from the SolidWorks files, small in the lists and large on click | ✅ Done |
| Checking out an assembly lets you pick which of its parts to check out too (none by default) | ✅ Done |
| Check in or release an assembly together with the changed or never-released files it uses, and its drawings | ✅ Done |
| Drawings show *Model changed since release* when a model they show has changed after the drawing was released | ✅ Done |
| Bill of materials as CSV, indented per level or summed per file | ✅ Done |
| **My check-outs** filter, and a reminder when you quit with files still checked out | ✅ Done |
| *Notify me* when a file someone else has checked out becomes available (system notification) | ✅ Done |
| **Ask for the file** from whoever has it checked out, and see who in the team is online (each person chooses what to share) | ✅ Done |
| Your own status (online, away, hidden) in the sidebar; away by itself on sleep, screen lock or 10 minutes idle | ✅ Done |
| Favorites, status filters (newer, modified, new, checked out by others) and sorting by column | ✅ Done |
| Hide and resize file list columns; a sidebar that folds to icons for narrow windows | ✅ Done |
| Report a bug or suggest an idea from the app (opens GitHub's issue form, filled in) | ✅ Done |
| Drag and drop files from Finder or Explorer | ✅ Done |
| Pictures in comments (paste a screenshot) | ✅ Done |
| `minivault://` links that open a file and its comments | ✅ Done |
| **Check** tab: missing references, duplicate names, out-of-date drawings, long check-outs and very large files; hide an issue for everyone with a reason | ✅ Done |
| **Activity** tab: who checked in, released, added, moved or deleted what, grouped by day | ✅ Done |
| Storage at a glance: how much of the GitHub LFS quota the vault uses, which files use the most, and warnings at 80 % and 95 % | ✅ Done |
| **Google Drive storage**: file contents in a shared Drive folder, history and locks on GitHub; switching there and back copies every version | 🧪 Beta |
| Check-in shows how much each file uploads; unchanged files are handed back without uploading anything | ✅ Done |
| Save points ("Save locally…") kept on your own computer only, restored from the history panel | ✅ Done |
| **Comments and to-dos** on files, change orders and check issues, shared with the team, and a **To-do** tab with everything that is left | ✅ Done |
| **Comments** tab with every comment in the vault (unread, mentions me, all), and markers for new comments | ✅ Done |
| *Copy diagnostics* in Settings for support, without tokens or passwords | ✅ Done |
| Dark mode (light, dark or follow the system) and a built-in guide for new users | ✅ Done |
| **Versions**: every check-in counts up, shown as *B.4* (revision B, fourth check-in since); moves do not count | ✅ Done |
| Part number, description and material read from the SolidWorks custom properties: in the file list, the search, the panel and the BOM | ✅ Done |
| **Reviews**: ask a colleague to review a file, approve or reject with a comment; optionally require an approved review before release | ✅ Done |
| **Change orders** (ECO-1, ECO-2 …) in the **Changes** tab: a reason, the files involved, release them together and close the order | ✅ Done |
| To-dos with a person and a due date, *For me* filter, @mentions and notifications | ✅ Done |
| Compare two versions of a file: previews, properties and references side by side | ✅ Done |
| Write *Version* and *Revision* into the file's custom properties at check-in and release, so title blocks show them (needs SolidWorks on Windows, off by default) | ✅ Done, not yet tested with SolidWorks |
| Export released drawings as PDF and models as STEP (needs SolidWorks on Windows) | ✅ Done, not yet tested with SolidWorks |
| **View only**: a computer that downloads no files but shows the list, structure, previews and history, and can comment and review | ✅ Done |
| Virtual folders (group the file list by assembly), tree lines and BOM columns in the structure | ✅ Done |
| Add files to an assembly in MiniVault only, and ignore missing references | ✅ Done |
| Files GitHub would refuse (too large) are stopped before they are added or checked in | ✅ Done |
| **Team**: invite people, withdraw invitations and remove access; protect released revisions with one click | ✅ Done |
| Force unlock (with a clear warning) | ✅ Done |
| Download only selected folders (saves bandwidth) | ✅ Done |
| Organize in folders: create folders, move and delete files | ✅ Done |
| Updates itself from inside the app, showing what is new first | ✅ Done |
| Survives network failures: a lock is released only after the upload succeeded | ✅ Done |
| English and Swedish interface | ✅ Done |
| Sign in with GitHub (device flow), one permission (`repo`), no keychain prompts | ✅ Done |
| Choose or create a private repository and a local folder | ✅ Done |
| File list with buttons, lock status refreshed every 30 seconds | ✅ Done |
| Open in SolidWorks (Windows) | ✅ Done, not yet tested with SolidWorks |

SolidWorks temporary `~$` files are ignored automatically. Lockable file types: `.sldprt`, `.sldasm`, `.slddrw`, `.step`/`.stp` and `.pdf` (any letter case).

## How it works

MiniVault uses [Git LFS](https://git-lfs.com) and its built-in **file locking** on an ordinary private GitHub repository. Every user signs in with their own GitHub account.

```mermaid
sequenceDiagram
    autonumber
    actor A as Anna
    participant GH as GitHub (private repo)
    actor B as Bertil
    A->>GH: Check out bracket.sldprt (lock)
    GH-->>B: Shown as "Checked out by Anna"
    B-xGH: Check out bracket.sldprt
    Note over B: Refused – the file is locked
    A->>A: Edits in SolidWorks
    A->>GH: Check in: upload the new version
    A->>GH: …and only then: release the lock
    B->>GH: Get latest
    GH-->>B: New version, read-only until Bertil checks it out
```

<details>
<summary><b>Technology at a glance</b></summary>

| Part | Choice |
|---|---|
| App | [Tauri 2](https://tauri.app) with a Rust core, and a React + TypeScript interface (MiniVault 1.x was Electron) |
| Git and Git LFS | A bundled Git, the same build GitHub Desktop uses ([dugite](https://github.com/desktop/dugite)), without Git Credential Manager |
| Locks | Git LFS locks (`lockable`) using GitHub's built-in lock service |
| Sign-in | MiniVault is a GitHub App: you choose on GitHub which repositories it may use, and it cannot reach any others. Device flow sign-in; the token lasts 8 hours and renews itself. "Remember me" keeps it in a file only your user account can read; otherwise it is kept in memory only |
| Updates | Checks GitHub Releases and verifies the download against `SHA256SUMS`. Installed copies run the next installer silently; zip copies swap the app folder. Then it restarts |
| Revisions | Annotated Git tags `rev/<file>/<letter>` |
| Languages | English and Swedish, chosen from the system language |
| Builds | GitHub Actions → Windows installers (Inno Setup) and zip files for Windows and Mac under [Releases](https://github.com/Olsn-Dev/minivault/releases) |

Everything happens on `main`. Users never see branches or commits, only files, comments and revisions.
</details>

## Getting started

### 1. Download

Get the file for your system under **[Releases](https://github.com/Olsn-Dev/minivault/releases/latest)**:

| System | File |
|---|---|
| Windows 10/11 (Intel or AMD) | `MiniVault-x.y.z-win-x64-setup.exe` |
| Windows 11 on ARM (for example Snapdragon laptops) | `MiniVault-x.y.z-win-arm64-setup.exe` |
| Mac with Apple silicon (M1 or later) | `MiniVault-x.y.z-mac-arm64.zip` |

For Windows there is also a zip (`…-win-x64.zip`, `…-win-arm64.zip`) if you would rather not install anything.

Intel Macs are not supported.

Already using 1.x? Just wait for the update bar, or turn on **Get beta versions** in Settings to try new versions early.

### 2. Open it the first time

The app is **not code-signed with a paid certificate**, so Windows and macOS show a warning the first time. You only have to do this once.

<details>
<summary><b>🪟 Windows</b></summary>

1. Double-click **MiniVault-x.y.z-win-x64-setup.exe** (or `win-arm64`).
2. If a blue box says *"Windows protected your PC"*: click **More info** → **Run anyway**.
3. Follow the installer. It needs no administrator rights: MiniVault is installed for you only,
   in `%LOCALAPPDATA%\Programs\MiniVault`, and gets a Start menu entry.

To remove it: **Settings → Apps → Installed apps → MiniVault → Uninstall**. Your vaults, files
and sign-in are left alone.

<details>
<summary>Using the zip instead</summary>

1. Right-click the zip → **Properties** → tick **Unblock** at the bottom → **OK**.
   *(Do this before extracting, or Windows may warn about every file.)*
2. Right-click → **Extract All…** to a folder of its own, for example `Documents\MiniVault`.
3. Double-click **MiniVault.exe**, and click **More info** → **Run anyway** if Windows asks.
</details>

> Do **not** put the app or your CAD files in a OneDrive folder. OneDrive and Git do not get along.
</details>

<details>
<summary><b>🍎 macOS</b></summary>

1. Double-click the zip and move **MiniVault** to your **Applications** folder.
2. Open MiniVault. macOS says it cannot be opened → click **Done**.
3. Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to MiniVault.
4. Confirm with your password or Touch ID and click **Open Anyway** again.

On Mac everything works except **Open in SolidWorks**, because SolidWorks is Windows-only.
</details>

### Updates

From version 0.1.1, MiniVault checks for new versions by itself. A yellow bar appears at the top when one is out: click **See what's new** to read the changes, then **Update and restart**. The download is checked against the published checksums before anything is replaced, and your vaults, files and check-outs are not touched. You can also click **Check for updates** at the bottom of the window.

On Mac, the app must be in a folder you can write to, such as **Applications** (not started straight from Downloads). On Windows, an installed MiniVault updates by running the next installer without any windows. If you use the zip, keep MiniVault in a folder of its own.

### 3. Sign in and choose a vault

1. Click **Sign in with GitHub**. A GitHub page opens and the code is already copied: paste it and approve MiniVault.
2. The first time, click **Choose repositories on GitHub**, install MiniVault on your account and pick the vault repositories (**Only select repositories**). MiniVault cannot see anything else. Joining someone else's vault? You only need to accept their invitation.
3. Choose your team's vault under **Connect to an existing vault**, or create a new one.
4. Choose a normal local folder (not OneDrive, Dropbox or iCloud) and click **Download vault**.

Setting MiniVault up for a team? The **[setup guide](docs/setup.md)** covers installing MiniVault on GitHub, creating the private repository, inviting members and the first day for a new user.

## Your files are safe

MiniVault is built to **never lose anyone's work**:

- **Nothing is overwritten without your permission.** If you have local changes that a new version would replace, MiniVault stops and asks. If you say yes, a backup copy is always made first.
- **A lock is released only after the upload succeeded.** If the network drops during a check-in, your change stays with you, the lock stays yours, and MiniVault retries, even after a restart.
- **No silent "everything is available".** If the server does not respond you see an error, not a list where every file looks free.
- **Older versions are saved as copies** and never replace your working file.

All of this is covered by [automated tests](test/vault.test.ts) in which two users work on the same vault, including simulated network failures. The tests run on both Windows and macOS for every change.

## FAQ

<details>
<summary><b>Does it cost anything?</b></summary>

MiniVault is free. Private repositories are free on GitHub, but **Git LFS has a free quota for storage and bandwidth**, counted against the owner of the repository. CAD files are large and every checked-in version is kept, so an active team can reach the quota. You can see your usage under *Settings → Billing* on GitHub. Tip: use **download only selected folders**, and consider starting a new vault for each new season or project.

As an alternative, an admin can switch the vault to **Google Drive storage** (beta) under *Settings → File storage*. The file contents then go to a shared Google Drive folder, and each person's uploads count against their own free Google storage (15 GB each) instead of the GitHub owner's LFS quota. It is a beta: do not rely on it for files you have no other copy of. See [docs/setup.md](docs/setup.md#google-drive-storage-beta).
</details>

<details>
<summary><b>Does everyone need a GitHub account?</b></summary>

Yes. Each person signs in with their own (free) account, which is how MiniVault knows who has checked out what. The owner of the vault invites the others.
</details>

<details>
<summary><b>Can people without access see our files?</b></summary>

No. Your CAD files live in your **private** repository. This repository only contains the source code of the app.
</details>

<details>
<summary><b>What if someone forgets to check in before going on vacation?</b></summary>

An admin of the vault can **force unlock** the file. MiniVault warns clearly, because the person who had it checked out can then no longer check in their changes. Their changes are not deleted from their computer. When GitHub does not let MiniVault release the lock itself, the person's own MiniVault is asked to release it instead: it does so the next time it runs, and only if the file has not been changed there.
</details>

<details>
<summary><b>Does it work with Inventor, Fusion or other CAD programs?</b></summary>

Locking works for any file with a lockable extension. MiniVault is tuned for SolidWorks, but the list of file types is easy to extend.
</details>

## Known limitations

- **Move files with care.** Assemblies and drawings refer to their parts by path. After moving parts with **Move…**, open and save the assemblies and drawings that use them, or move them together. Do not rename files outside SolidWorks; use *Pack and Go* if you have to.
- **Close the file in SolidWorks** before getting a new version of it. Windows does not let the app replace open files, and MiniVault tells you when that happens.
- The revision letter is stored in MiniVault and on GitHub, but is not written into the SolidWorks file properties or title block.
- References are read from SolidWorks 2015 and later files and matched to vault files **by file name** (the same folder first). If two files in the vault share a name, the closest one is used and marked *Several files have this name*. Older files show as *Could not be read*. Files you have not downloaded cannot be read, so their contents are not shown.
- Drawings have not yet been tested with many real SolidWorks drawings.
- Anyone who can push to the repository can release a revision. To stop revisions from being changed or deleted afterwards, or to choose who may release, use **Team → Protect** in the app (GitHub Pro, Team or Enterprise for private repositories) or see [Protect released revisions](docs/setup.md#5-protect-released-revisions-recommended).

## Roadmap

- [x] Core: locks, check-out and check-in, history, revisions, selective download
- [x] Integration tests with two users, running on Windows and macOS
- [x] Packaging with bundled Git and LFS, zip files built by GitHub Actions
- [x] Windows installer (per user, no administrator rights)
- [x] English and Swedish
- [x] Sign in with GitHub (device flow)
- [x] Choose or create a vault and a local folder
- [x] Interface: file list, buttons, automatic refresh
- [x] History and revisions in the interface
- [x] [Setup guide for teams](docs/setup.md)
- [x] Register the official OAuth app and publish the first release
- [x] GitHub App: choose which repositories MiniVault may use (0.3.0)
- [x] Update from inside the app, Windows on ARM, folders (0.1.1)
- [x] Released / changed status, revisions that survive moves, export packages
- [x] Structure tab, previews, where-used, bill of materials, activity, notifications (0.2.4)
- [x] Storage overview, intermediate versions, team invitations, revision protection (0.2.5)
- [x] Comments and to-dos, To-do tab, dark mode, built-in guide (0.4.0)
- [x] Versions, part numbers and properties in the BOM, reviews, change orders, compare (0.5.0)
- [x] Who is online, ask for a file, favorites, filters, drag and drop, pictures in comments, file links, vault check (1.0.3)
- [x] New look: sidebar, key figures and a calm light and dark theme (1.1.0)
- [x] Google Drive storage as a beta, with switching back to GitHub (1.2.0)
- [x] Comments on change orders and checks, a Comments tab, your own status, copy diagnostics (1.2.1)
- [x] Smaller and lighter app, narrow windows, columns, report from the app, steadier locks (1.2.2)
- [x] Release requests, release unchanged, also check in, "did you mean", name checks, test connection, settings tabs (1.2.3)
- [x] MiniVault 2: Tauri and Rust, a menu at the top, a calmer design, Drive check in Test connection (2.0.0)
- [ ] Safe moves that update references
- [ ] Testing with real users and SolidWorks on Windows
- [ ] Code-signed Windows builds, so Windows no longer warns on first start (apply for free open-source signing from [SignPath Foundation](https://signpath.org) once the project has a few more releases and users)

Have an idea or found a bug? [Open an issue](https://github.com/Olsn-Dev/minivault/issues/new/choose).

## Development

Requires [Node.js](https://nodejs.org) 24 or later.

```bash
git clone https://github.com/Olsn-Dev/minivault.git
cd minivault
npm install
npm test        # integration tests (two users against a local LFS test server)
npm start       # build and start the app (uses the MiniVault GitHub App; see docs/setup.md for your own)
npm run dev     # start against a fake GitHub, a local LFS server and a fake Google Drive, no account needed
npm run dev -- 2  # the same, with two windows for two test users
```

```
src/core/     Git and vault logic, no UI (fully testable)
src/i18n/     English and Swedish strings
src/main/     Electron main process (MiniVault 1.x)
src-tauri/    MiniVault 2: the Tauri app, and its Rust core in src-tauri/core
src/renderer/ User interface (React)
test/         LFS test server, fake GitHub, fake Google Drive, and integration tests
scripts/      build, dev server and image tools
docs/         setup guide
```

MiniVault 2 is built and tested with the workflows in `.github/workflows` (`v2.yml` runs the JavaScript and Rust tests on Windows and macOS); the plan and the design notes are in [docs/v2-plan.md](docs/v2-plan.md). To publish a version, push a tag: `v2.*` builds MiniVault 2 and any other `v*` tag builds 1.x. GitHub Actions then builds the Windows installers and the zip files and makes a draft release to publish. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before sending a change.

## License and trademarks

[MIT](LICENSE) © 2026 Alexander Olsen

MiniVault is an independent project and is not affiliated with Dassault Systèmes, Autodesk or GitHub. SOLIDWORKS is a trademark of Dassault Systèmes. Autodesk Vault is a trademark of Autodesk, Inc. GitHub is a trademark of GitHub, Inc.
