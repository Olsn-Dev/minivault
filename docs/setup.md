# Setting up MiniVault for a team

This guide is for the person who sets up MiniVault for a team. It covers:

1. registering MiniVault as a GitHub OAuth app (once per MiniVault build),
2. creating the vault, which is a private GitHub repository,
3. inviting the team,
4. what each new user does the first time.

Everything here is free. You need a GitHub account and about 15 minutes.

---

## 1. Register the OAuth app (once)

MiniVault signs users in with GitHub's *device flow*: the app shows a short code, and the
user types it on github.com. For that, the MiniVault build needs the **client ID** of a
GitHub OAuth app. A client ID is public, so no secret is stored in the app.

> If you use an official MiniVault release that already includes a client ID, skip this
> step. If the app says *"MiniVault is not connected to GitHub yet"*, the build has no
> client ID and you need this step.

1. On GitHub, go to **Settings → Developer settings → OAuth Apps → New OAuth App**.
   To let an organization own the app instead, use
   **Organization → Settings → Developer settings → OAuth Apps**.
2. Fill in:
   | Field | Value |
   |---|---|
   | Application name | `MiniVault` (users see this name when they approve) |
   | Homepage URL | your fork's URL, e.g. `https://github.com/your-name/minivault` |
   | Authorization callback URL | the same URL (device flow does not use it, but GitHub requires one) |
3. Click **Register application**.
4. On the app's page, tick **Enable Device Flow** and click **Update application**.
5. Copy the **Client ID**. It looks like `Ov23li…`. You do **not** need a client secret.
6. Put the client ID into [`src/main/config.ts`](../src/main/config.ts):
   ```ts
   export const DEFAULT_CLIENT_ID = 'Ov23liXXXXXXXXXXXXXX';
   ```
7. Commit, then publish a new build by pushing a version tag (for example `v0.2.0`).
   The *Build and release* workflow puts the zip files under **Releases**.

The app asks for one permission when a user signs in:

| Scope | Why |
|---|---|
| `repo` | read and write the private vault repository, and create the lock entries |

GitHub OAuth apps have no narrower permission for private repositories, so `repo` gives access
to every repository the user can reach. MiniVault only ever touches the vault repositories you
pick. Names and organizations are read with the same permission. Each user can see and revoke the
access at any time on GitHub under *Settings → Applications → Authorized OAuth Apps*.

The sign-in is remembered in a file in MiniVault's own settings folder that only the user's
account can read (no macOS Keychain or Windows Credential Manager prompts). Untick
**Remember me on this computer** to keep it in memory only; signing out deletes the file.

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

MiniVault shows an estimate at the bottom of the window (**Storage ≈ … of 10 GB**) and warns at
80 % and 95 %. Click it to see which files use the most, to change the quota if you have bought
more, and to remove older versions cached on your own computer. The estimate covers the open
vault only; GitHub adds up all repositories of the same owner. To use less:

- Check in when something is finished. In between, use **Intermediate…** to save a copy on
  your own computer only (it is not uploaded and not a backup).
- Checking in a file you did not change uploads nothing; MiniVault offers to just hand it back.
- Keep exports (STEP, PDF) that you can make again out of the vault, or add them only for
  released revisions.

---

## 3. Invite the team

Every user needs their own GitHub account (free) with **write** access to the vault.

**The quick way: in MiniVault.** Open the vault and click **Team** at the top. Type each
person's GitHub username, choose *Can change files* or *Can only read*, and click **Invite**.
They get an e-mail from GitHub and must accept it. You need administrator rights on the
repository. For an organization, step 3 below (approving MiniVault) is still needed once.

**Or on GitHub:**

**Repository in an organization**

1. **Organization → People → Invite member**, and invite each person.
2. Give them write access to the repository: **Repository → Settings → Collaborators and
   teams → Add teams/people**, role **Write**. Tip: create a team such as `cad` and give
   the team write access.
3. **Approve MiniVault for the organization.** By default, organizations block OAuth apps
   from accessing their data. After the first member signs in to MiniVault, an
   organization owner goes to **Organization → Settings → Third-party access → OAuth app
   policy** and approves MiniVault. Members can also *request* approval from the page
   GitHub shows during sign-in.
   If MiniVault shows no repositories from the organization, or says GitHub refused the
   request, this is almost always the reason.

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
| No repositories in the list | Accept the invitation on GitHub, then click ⟳. For organizations, an owner must approve MiniVault (step 3). |
| *GitHub refused the request* | Missing write access, or the organization has not approved MiniVault. |
| *Cannot reach GitHub* | Check your internet connection. Nothing is lost, and MiniVault retries. A check-in waiting for upload keeps its locks until the upload succeeds. |
| Someone left a file checked out | Ask them to check it in or undo it. If that is impossible, select the file and use **Force unlock**. Their unsent changes stay on their computer only. |
| Signed in as the wrong person | **Sign out** at the top right, and sign in again. To remove MiniVault's access completely, go to **GitHub → Settings → Applications → Authorized OAuth Apps**. |

## Try it without GitHub (developers)

`npm run dev` starts MiniVault against a fake GitHub and a local LFS server, so you can try
everything without an OAuth app. `npm run dev -- 2` opens two windows, one for each test
user. See the comment at the top of [`scripts/dev.ts`](../scripts/dev.ts).
