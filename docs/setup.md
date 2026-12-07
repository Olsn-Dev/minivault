# Setting up MiniVault for a team

This guide is for the person who sets up MiniVault for a team. It covers:

1. installing MiniVault on GitHub and choosing which repositories it may use,
2. creating the vault, which is a private GitHub repository,
3. inviting the team,
4. what each new user does the first time.

Everything here is free. You need a GitHub account and about 15 minutes.

---

## 1. Install MiniVault on GitHub and choose its repositories

MiniVault is a **GitHub App**. Each person, or the owner of an organization, decides on GitHub
which repositories MiniVault may use. Its sign-in token reaches only those repositories, and
nothing else on the account.

**Installing:** the first time someone signs in, GitHub asks where to install MiniVault. Choose
your account (or organization), then **Only select repositories** and pick the vault
repositories. You can also open this page from MiniVault (**Choose repositories on GitHub**) or
go to <https://github.com/apps/minivault-plm>. Change the choice at any time under
**GitHub → Settings → Applications → Installed GitHub Apps → MiniVault → Configure**.

A vault created from inside MiniVault is added to the installation automatically.

MiniVault asks for these permissions, on the chosen repositories only:

| Permission | Why |
|---|---|
| Contents: read and write | download and upload files, and the lock entries (Git LFS) |
| Metadata: read | names and settings of the repositories (always included by GitHub) |
| Administration: read and write | the **Team** button (invitations) and protecting released revisions |
| Repository creation | creating a new vault from inside MiniVault |

Sign-in uses GitHub's *device flow*: the app shows a short code and the user types it on
github.com. The token lasts 8 hours and MiniVault renews it on its own (for up to 6 months
without use), so people rarely have to sign in again. No client secret is involved.

The sign-in is remembered in a file in MiniVault's own settings folder that only the user's
account can read (no macOS Keychain or Windows Credential Manager prompts). Untick
**Remember me on this computer** to keep it in memory only; signing out deletes the file.

<details>
<summary>Building MiniVault yourself with your own GitHub App</summary>

Official releases use the MiniVault GitHub App. For your own build:

1. **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App** (or the same
   under an organization's settings).
2. Name and homepage URL of your choice. Leave the callback URL empty, keep **Expire user
   authorization tokens** ticked, tick **Enable Device Flow**, and untick **Webhook → Active**.
3. Repository permissions: **Administration**, **Contents** and **Repository creation**:
   *Read and write*. Everything else: *No access*.
4. **Where can this GitHub App be installed?** *Any account*, then **Create GitHub App**.
   Do **not** generate a client secret or a private key.
5. Put the **Client ID** (`Iv…`) and the app's URL name into
   [`src/main/config.ts`](../src/main/config.ts) (`DEFAULT_CLIENT_ID`, `DEFAULT_APP_SLUG`),
   commit and push a version tag to build a release.
</details>

---

## 2. Create the vault

A vault is a private GitHub repository. You can make one in two ways:

- **In MiniVault (easiest).** Sign in, choose **Create a new vault**, pick yourself or an
  organization as owner, and give it a name such as `car-2027-cad`. MiniVault creates a
  **private** repository and sets it up (Git LFS, lockable file types, ignore rules for
  SolidWorks temporary files).
- **On github.com.** Create an **empty private** repository: no README, no .gitignore and
  no license. The first person who connects to it with MiniVault sets it up.

> Keep CAD files in a **private** repository. MiniVault warns you if you pick a public one.

### Personal account or organization?

- **Organization (recommended for teams).** Files stay with the team when people leave.
  Free organizations are fine.
- **Personal account.** Fine for trying it out, or when only one person owns the files.

### Storage (Git LFS quota)

CAD files are stored with Git LFS. LFS storage and download bandwidth count against the
quota of the **account that owns the repository** (the organization, or you). Free plans
include a limited LFS quota. See the current numbers under **Settings → Billing and
plans** on GitHub. SolidWorks files are large, and every check-in stores a full new copy,
so keep an eye on usage for big assemblies.

MiniVault shows an estimate in the storage ring at the top of each tab and warns at
80 % and 95 %. Click it to see which files use the most, to change the quota if you have bought
more, and to remove older versions cached on your own computer. The estimate covers the open
vault only; GitHub adds up all repositories of the same owner. To use less:

- Check in when something is finished. In between, use **Save locally…** to keep a save point on
  your own computer only (it is not uploaded and not a backup).
- Checking in a file you did not change uploads nothing; MiniVault offers to just hand it back.
- Keep exports (STEP, PDF) that you can make again out of the vault, or add them only for
  released revisions.

### Google Drive storage (beta)

Instead of GitHub LFS, a vault can keep its file contents in a shared Google Drive folder.
History, check-outs, comments, releases and access stay on GitHub, exactly as before. Each
person's uploads count against their own free Google storage (15 GB per Google account), not
against the GitHub owner's LFS quota.

> **Beta.** This is new and has not been tested enough to be trusted. Keep your own copies of
> important files, and expect changes in later versions. Vaults that do not switch are not
> affected.

1. The admin opens **Settings → File storage**, clicks **Sign in to Google** and enters the code
   shown on google.com/device.
2. **Switch to Google Drive storage** creates a folder named *MiniVault – <vault>* in the admin's
   Drive, copies every version of every file there (this uses the admin's Google storage), and
   switches the vault. Everyone else's MiniVault follows the next time it reads the vault.
3. The admin shares the folder with each member's **Google** e-mail address in the same section.
4. Each member signs in to Google under **Settings → File storage** once.

MiniVault asks Google only for access to the files it creates itself; it cannot see anything
else in anyone's Drive. **Switch back to GitHub storage** copies every version back to GitHub LFS.
The files then also stay in Drive until you delete the folder.

This is not the same as putting the vault folder in a synced Google Drive folder on your computer,
which you should still never do (see below).

---

## 3. Invite the team

Every user needs their own GitHub account (free) with **write** access to the vault.

**The quick way: in MiniVault.** Open the vault and click **Team** at the top. Type each
person's GitHub username, choose *Can change files* or *Can only read*, and click **Invite**.
They get an e-mail from GitHub and must accept it. You need administrator rights on the
repository. The people you invite see the vault in MiniVault as soon as they accept: it is
already part of your MiniVault installation, so they do not have to choose it themselves.

**Or on GitHub:**

**Repository in an organization**

1. **Organization → People → Invite member**, and invite each person.
2. Give them write access to the repository: **Repository → Settings → Collaborators and
   teams → Add teams/people**, role **Write**. Tip: create a team such as `cad` and give
   the team write access.
3. **Install MiniVault on the organization.** An organization owner installs it once
   (<https://github.com/apps/minivault-plm>, choose the organization, then the vault
   repositories). Members can *request* the installation from the same page; the owner then
   approves it. If MiniVault shows no repositories from the organization, this is almost
   always the reason.

**Repository on a personal account**

1. **Repository → Settings → Collaborators → Add people**.
2. Each person accepts the invitation from the email or on github.com/notifications.

> Check-out uses Git LFS file locks, which need **write** access. Users with read access
> can download files, but cannot check out or check in.

---

## 4. A new user's first time

Send this to each new team member:

1. **Create a GitHub account** at github.com if you do not have one, and tell the vault
   owner your username.
2. **Accept the invitation** to the organization or repository (check your email).
3. **Download MiniVault** from the project's **Releases** page:
   `MiniVault-…-win-x64.zip` for Windows, `MiniVault-…-mac-arm64.zip` for a Mac with Apple
   silicon.
4. **Unzip it** to a normal folder (on Windows, for example `C:\Programs\MiniVault`).
   Do not run it from inside the zip file.
5. **Open it the first time.** MiniVault is not code-signed, so the system warns once:
   - **Windows:** before unzipping, right-click the zip → **Properties** → tick
     **Unblock** → **OK**. If *Windows protected your PC* still appears, click
     **More info → Run anyway**.
   - **macOS:** double-click the app. When macOS refuses, open **System Settings →
     Privacy & Security**, scroll down and click **Open Anyway** next to MiniVault.
6. **Sign in.** Click **Sign in with GitHub**. A GitHub page opens and the code is already
   copied: paste it, click **Continue**, then **Authorize MiniVault**.
7. **Connect to the vault.** Pick the repository under **Connect to an existing vault**,
   choose a local folder and click **Download vault**.
   - Use a normal local folder such as `C:\MiniVault`, **not** OneDrive, Dropbox, Google
     Drive or iCloud. Sync tools and MiniVault working on the same files can damage them.
   - Tick *Download only some folders* if the vault is big and you only need a part of it.

Daily work: **Get latest** → **Check out** → edit in SolidWorks → save → **Check in** with
a short comment. Files you have not checked out are read-only, so SolidWorks does not let
you save changes to them by mistake.

---

## 5. Protect released revisions (recommended)

Each released revision is a Git tag named `rev/<file>/<letter>`. By default, anyone with write
access could change or delete such a tag with Git outside MiniVault. A GitHub *tag ruleset*
stops that on the server.

**In MiniVault:** tick *Protect released revisions* when you create a vault, or click **Team →
Protect** later. This needs administrator rights.

**Or on GitHub:**

1. In the repository, open **Settings → Rules → Rulesets → New ruleset → New tag ruleset**.
2. Name it, for example, *Released revisions*, and set **Enforcement status** to **Active**.
3. Under **Target tags**, choose **Add target → Include by pattern** and type `rev/**`.
4. Tick **Restrict updates** and **Restrict deletions**. Leave the bypass list empty.
5. Optional: tick **Restrict creations** and add the people who may release revisions to the
   bypass list. Note that moving a released file also creates tags (the revisions follow the
   file), so then only those people can move released files.

Rulesets work in private repositories on GitHub Pro, Team and Enterprise (GitHub Free only has
them for public repositories). Students and teachers can get GitHub Pro for free through GitHub
Education.

## Troubleshooting

| Problem | What to do |
|---|---|
| *MiniVault is not connected to GitHub yet* | The build has no client ID. See step 1. |
| No repositories in the list | Accept the invitation on GitHub, then click ⟳. Make sure MiniVault is installed with the vault repository chosen (**Choose repositories on GitHub**, step 1); for organizations an owner installs it (step 3). |
| *GitHub refused the request* | Missing write access, or the organization has not approved MiniVault. |
| *Cannot reach GitHub* | Check your internet connection. Nothing is lost, and MiniVault retries. A check-in waiting for upload keeps its locks until the upload succeeds. |
| Someone left a file checked out | Ask them to check it in or undo it. If that is impossible, select the file and use **Force unlock**. Their unsent changes stay on their computer only. |
| Signed in as the wrong person | the sign-out button next to your name at the bottom of the left column, and sign in again. To remove MiniVault's access completely, go to **GitHub → Settings → Applications** and uninstall or revoke MiniVault. |

## Try it without GitHub (developers)

`npm run dev` starts MiniVault against a fake GitHub, a local LFS server and a fake Google Drive, so you can try
everything without a GitHub App. `npm run dev -- 2` opens two windows, one for each test
user. See the comment at the top of [`scripts/dev.ts`](../scripts/dev.ts).
