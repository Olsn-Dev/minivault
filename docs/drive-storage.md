# Google Drive storage (MiniVault 2.0, prototype)

Status: phase 1 (plus switching back, the Google quota in the storage ring and the release
secret) on branch `v2-drive-storage`. Proven with tests against a fake Google Drive
(`test/drive.test.ts`) and in the dev app (`npm run dev -- 2`, which also starts a fake Google).
The app has the Google sign-in and a "File storage" section in Settings. It has not run
against real Google yet.

## Why

GitHub Free includes 1 GB of Git LFS storage and 1 GB of bandwidth a month for the whole
account. A SolidWorks team fills that quickly, and more costs money. Every Google account has
15 GB free. If file contents live in a Drive folder shared by the team, each person's uploads
count against **their own** 15 GB. MiniVault stays free.

## What moves and what stays

| Stays on GitHub | Moves to Google Drive |
| --- | --- |
| Git history: versions, messages, revisions and tags (small pointer files) | The contents of every file version (Git LFS objects) |
| Check-out locks (Git LFS locks API) | |
| The board branch `minivault-notes` (comments, reviews, requests, settings) | |
| Who has access (repository collaborators) | |

A vault keeps working exactly as in 1.x until an admin chooses **Switch to Google Drive
storage** (sv: "Byt till Google Drive-lagring"). Only people in such a vault need to sign in to
Google.

## How it works

### The vault's choice: `storage.json` on the board branch

```json
{ "kind": "google-drive", "folderId": "1AbC…", "setBy": "anna", "setAt": "2026-12-07T10:00:00Z" }
```

No file (or `"kind": "github-lfs"`) means GitHub LFS, as before. Everyone reads it with the board
(`Board.storage`), so the whole team follows the admin's choice. Written with
`Vault.setStorage()` / `Notes.setStorage()`.

### A Git LFS standalone custom transfer agent

`src/core/drive-agent.ts` (built to `dist/drive-agent.mjs`) is started by Git LFS and talks
its JSON-lines protocol on stdin/stdout (`init`, `upload`, `download`, `terminate`, with
`progress` and `complete` events). When a vault uses Drive, `Vault.configure()` sets:

```
lfs.standalonetransferagent            = minivault-drive
lfs.customtransfer.minivault-drive.path = <MiniVault's own executable>
lfs.customtransfer.minivault-drive.args = "<…/drive-agent.mjs>" --config "<vault>/.git/minivault-drive.json"
lfs.customtransfer.minivault-drive.concurrent = true
```

The agent runs with the bundled Node/Electron (`ELECTRON_RUN_AS_NODE=1` is set for Git in
`git.ts`), like the rest of `src/core`; nothing extra is installed. "Standalone" means Git LFS
never calls the GitHub LFS batch API for uploads or downloads, so no LFS storage or bandwidth
is used. Locks still go to GitHub's LFS locks API (`lfs.url` is unchanged), and
`lfs.locksverify` still checks them on push. Without `drive` in the vault options, these
settings and the config file are removed again.

### Objects in Drive

* One Drive folder per vault. One Drive file per LFS object, **named by its SHA-256 oid**.
* Upload: look the oid up in the folder (`files.list`, `name = '<oid>'`). If someone already
  uploaded it, skip. Otherwise do a resumable upload (`uploadType=resumable`) in 8 MiB chunks.
  After a dropped connection or a 5xx, ask Drive how much arrived (`Content-Range: bytes */N`)
  and go on from there.
* Download: find the oid, `files.get?alt=media`, stream it to `.git/lfs/tmp`, check the SHA-256
  and hand the path to Git LFS. Damaged content is refused.
* A missing object gives `err.driveObjectMissing` ("A file version (…) is missing from the
  vault's Google Drive folder…"). A Get latest that fails this way puts this computer's
  versions back, so no file is left half-updated.
* A full Drive gives a `quota` error. The check-in stays pending and the file stays checked
  out, so it can be sent again with `resumePending()`.

### Quota per person

In a folder in someone's **My Drive**, a file is owned by the person who uploads it and counts
against their quota, even inside a folder someone else shared. So the admin pays for nothing
the others upload. The fake Drive models this (`usage(login)`, `about.storageQuota`), and the
tests check it.

Do **not** use a Google shared drive. Shared drives need a paid Workspace plan, and the files in
them count against the organization, not against each person.

## Google sign-in

* Use the OAuth **device flow** ("TVs and Limited Input devices" client), like the GitHub sign-in:
  MiniVault shows a code, and the user approves it at google.com/device.
* Use only the **`drive.file`** scope. It is "non-sensitive", so Google's app verification is
  free and needs no security assessment. `drive` and `drive.readonly` are restricted scopes: they
  need a paid yearly security assessment (CASA), which goes against keeping MiniVault free.
* Tokens: the refresh token is kept the way the GitHub session is kept (in memory, or in a file
  with "remember me"), **never in the OS keychain or safeStorage**. The agent is a separate
  process, so the app writes only the short-lived access token (one hour) to a file the agent
  reads (`tokenFile` in `.git/minivault-drive.json`, mode 0600). The app renews it before it
  expires. After a 401 the agent reads the file once more. The agent never sees the refresh
  token or any client secret.

### How it is built (phase 1)

* `src/core/google.ts`: `GoogleAuth` does the device flow (`/device/code`, `/token`) and renews
  tokens. Google does not rotate refresh tokens, so the old one is kept. `invalid_grant` means
  "sign in again". This happens after 7 days while the app is in "Testing".
* `src/core/token-keeper.ts` renews both the GitHub token and the Google token.
* `src/main/google-store.ts`: `google-session.json` (the refresh token, only with "Remember me")
  and `google-access.json` (the access token the agent reads), both mode 0600 in MiniVault's
  settings folder. Without "Remember me", the access-token file is removed when MiniVault quits.
* The client secret: release builds carry it scrambled (see "Shipping the client secret"
  below). In development MiniVault reads the JSON file downloaded from Google Cloud: it looks
  at `MINIVAULT_GOOGLE_CLIENT_FILE`, then `google-client.json` in its settings folder, then
  `~/MiniVault-google/client_secret*.json`. The file must hold the client ID in
  `src/main/config.ts`.
* `VaultOptions.storageFor` + `Vault.followStorage()`: a clone reads `storage.json` before it
  downloads any file. An open vault follows it when it opens and every time the board is
  read, so the team switches when the admin does.
* Settings → File storage (`src/renderer/DriveStorage.tsx`) shows:
  * where the files are;
  * the Google sign-in, with the account and its own quota;
  * for admins, "Switch to Google Drive storage". This creates the folder, copies every
    version with progress, writes `storage.json` and switches this computer;
  * sharing the folder by Google e-mail, and opening the folder in Drive;
  * for admins of a Drive vault, "Switch back to GitHub storage" (`Vault.copyToGitHub()`:
    `git lfs fetch --all` through the agent, then `git lfs push --all origin` with the normal
    transfer, then `storage.json` back to GitHub LFS). The files stay in Drive as well.
* The storage ring, its label, the warning banner and the storage dialog show the person's
  Google quota for Drive vaults instead of the GitHub LFS figure.
* Errors from the agent come back as clear messages: not signed in to Google, Drive full,
  and object missing.

### Shipping the client secret

Decided by the owner (alternative A): the secret lives only in the GitHub Actions secret
`GOOGLE_CLIENT_SECRET` (set 2026-12-07). It is never in the repository.

* `scripts/build.mjs` reads `GOOGLE_CLIENT_SECRET` and puts it in the main-process bundle
  through esbuild `define` (`__MV_GOOGLE_CLIENT__`), scrambled by `scripts/scramble.mjs`:
  XOR with a random 32-byte key made for each build, then base64, reversed. The plain secret
  is never in any file of the app.
* `src/main/embedded-secret.ts` unscrambles it only in the main process, and only when a token
  request needs it (`GoogleEndpoints.clientSecret` is a function). The renderer and the Drive
  agent never get it.
* `.github/workflows/release.yml` fails the release if the plain secret is found anywhere in
  `dist` or `release`, and warns when the Actions secret is not set.
* Hardening of the packaged app (`electron-builder.yml`): no source maps are shipped, and the
  Electron fuses turn off `NODE_OPTIONS` and `--inspect`, turn on asar integrity checks and
  allow loading the app only from `app.asar`. `RunAsNode` must stay on: Git LFS starts the Drive
  agent with `ELECTRON_RUN_AS_NODE`.

Checked on 2026-12-07 with a local Mac arm64 package built with a made-up secret: the
selftest passes, the made-up secret is not found in plain text, the fuses read as above, and
the agent runs from inside `app.asar`.

This makes the secret hard to read, not impossible: anyone who runs the app can in the end
recover it. Google treats secrets of installed apps as not confidential, and with `drive.file`
someone who has it can only reach files that their own copy of the app created. If it leaks,
make a new secret for the client in Google Cloud, update the Actions secret and release again.

## Switching a vault (migration)

1. The admin signs in to Google. MiniVault creates the folder ("MiniVault – <vault>") and
   shares it (`permissions.create`, writer) with each member's Google e-mail. Members tell
   MiniVault their Google address. GitHub does not give it.
2. `Vault.copyToDrive()`: `git lfs fetch --all` from GitHub LFS (forced to the normal transfer),
   then upload every object that is not in the folder yet. It can be run again after an
   interruption. These first uploads count against the **admin's** quota.
3. `Vault.setStorage({ kind: 'google-drive', folderId })` writes `storage.json`.
4. Each computer reads the board, sees the new storage, asks the person to sign in to Google
   and pick the folder (see the risks below), and calls `vault.useStorage(config)`.
5. After a while, the old objects can be deleted from GitHub LFS. GitHub only allows that by
   deleting the repository's LFS objects in its settings, which takes care. This is not part
   of phase 0.

Check-ins that someone uploaded to GitHub LFS while the switch was going on are found by
running step 2 again.

## Tests (no real Google credentials)

* `test/fake-drive.ts`: the Drive v3 calls MiniVault uses (resumable `files.create`,
  `files.list` by name and parent, `files.get` with `alt=media`, `about.get` storageQuota,
  `permissions.create`), with ownership, quota per user, sharing, the `drive.file` rules, and
  a dropped connection on demand.
* `test/drive.test.ts`: two (three) users. A check-in goes to Drive and not to LFS (the batch
  API is never called). The other user gets latest from Drive. Locks still work through the
  LFS locks API. Uploads count against their uploader. A missing object gives a clear error and
  leaves files intact. A full Drive keeps the check-in pending. A resumable upload resumes. The
  agent's protocol is tested by talking to the process directly. An old LFS vault is migrated.
  A vault without `storage.json` behaves exactly as before.

## Risks and open questions

1. **`drive.file` and files from other people (the biggest open question).** With `drive.file`,
   an app sees only files it created for *this* user, plus files and folders the user picked
   for it in the Google Picker. Bertil's MiniVault did not create Anna's uploads. The fake
   Drive *assumes* that picking the shared folder in the Picker also gives access to
   everything inside it, now and later. This has to be tested against real Google first. If
   it is wrong, the options are:
   (a) each member picks the folder once, and MiniVault asks again when an object is hidden;
   (b) the Picker with multi-select over the folder's contents (clumsy);
   (c) the restricted `drive` scope, which needs a paid security assessment, so no.
   The Picker is a web component. MiniVault would show it in an Electron window with Google's
   JavaScript and an API key. The API key is not a secret, but it should be restricted to
   the Picker API.
2. **Do GitHub LFS locks still work when the LFS quota is exceeded?** The locks API is a
   separate endpoint from the batch API, and GitHub's documentation only says uploads and
   downloads are blocked. This needs a test on a real repository: fill the 1 GB, then lock,
   verify and unlock.
3. **Device flow scopes.** Google limits which scopes the device flow allows. `drive.file` is
   believed to be allowed. Check this with the real client.
4. **Client secret.** Google's token endpoint wants a `client_secret` even for "TVs and Limited
   Input devices" and desktop clients. Decided: shipped scrambled from an Actions secret (see
   "Shipping the client secret"). It can still be recovered by someone determined; the remedy
   is to rotate it.
5. **Someone deletes files in Drive** (or empties the trash). History on GitHub then points at
   content that is gone. Mitigations: a "Check vault" step that lists missing oids, a
   re-upload from any computer that still has the object (tested), and a warning in the folder
   name or description.
6. **A member leaves the team.** Their uploads are *their* files. If they delete their Google
   account, or remove the files, those versions are gone. Options: ask them to transfer
   ownership to the admin before they leave (Drive allows that within a domain, and between
   consumer accounts only through an invitation), or copy their objects first.
7. **Concurrent first uploads of the same content** may create two Drive files with the same
   oid. Both are correct. Downloads take the first. A clean-up can remove duplicates.
8. **`git lfs prune --verify-remote`** (`Vault.cleanLocal`) asks the LFS server whether objects
   exist, so for Drive vaults it must check the Drive folder instead. Not done yet.
9. **Drive API limits.** There are request limits per user (on the order of thousands of
   requests a minute) and a 750 GB a day upload limit. Neither matters for a small team.
   Large first migrations might need a slower pace.
10. **Large files**: resumable uploads handle files of many GB. The 8 MiB chunks keep memory
    use small.

## What the person who owns MiniVault must do (not done by Claude)

Status 2026-12-07: steps 1 to 3 are done. The project exists, the Drive and Picker APIs are
enabled, the consent screen is "External", in "Testing", with only `drive.file`, and the client
"MiniVault Desktop" exists. Its client ID is `DEFAULT_GOOGLE_CLIENT_ID` in `src/main/config.ts`
(it can be overridden with `MINIVAULT_GOOGLE_CLIENT_ID`). The client secret is kept outside the
repository; for releases it is the Actions secret `GOOGLE_CLIENT_SECRET`. Still open: make
sure the testers are listed as test users, and step 4.

1. Create a Google Cloud project (free), enable the **Google Drive API** (and the **Google
   Picker API** if the Picker is used).
2. Configure the OAuth consent screen ("External", app name, support e-mail, the `drive.file`
   scope), and add test users while in testing. Submit for verification when ready. For
   `drive.file` that is a free brand verification.
3. Create an OAuth client of type **"TVs and Limited Input devices"** and decide how its id
   (and the non-confidential secret Google issues with it) are shipped. Never commit secrets
   to the repository.
4. Run the open-question tests above against real accounts: `drive.file` with a picked shared
   folder, and GitHub locks with the LFS quota exceeded.

## Next steps

* Try it against real Google with two accounts. This answers open question 1: does Bertil see
  Anna's uploads in the shared folder without the Picker?
* If not: a Picker window (needs an API key restricted to the Picker API).
* "Check vault" for objects missing in Drive. `cleanLocal()` for Drive vaults.
* After switching back, a way to empty the Drive folder (now the files stay there).
