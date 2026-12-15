# Changelog

All notable changes to MiniVault are listed here.

## [Unreleased]

## [2.0.0] - 2026-12-15

MiniVault 2: the same app rebuilt to be smaller and faster (Tauri and Rust instead of Electron),
with a new look. Your vaults, sign-in and settings are the ones you have, 1.x and 2 can work in
the same vault at the same time, and you can go back to 1.2.9 at any time. The Mac download is
about 25 MB instead of 133 MB.

### What is new since 1.2.9
- **A new look:** the menu in a floating bar at the top with search first (Cmd/Ctrl+K finds files and actions), a calmer design with solid cards and glass only on what floats, an Overview of cards, a calendar for to-dos, Structure as columns, a map or a list, and floating modules for the lists. Settings, This computer, lets you choose the menu at the top or in the sidebar, the colour behind the glass, the glass level, the list density and the modules.
- **Undo release** for the newest revision, **SolidWorks properties** you can read (and, on Windows with SolidWorks, change), PDF preview, copy and move of several files at once, and to-dos for more than one person.
- **Google Drive storage (beta)** for the vault's files, with Test connection checking that every version is in the Drive folder and a click to send missing ones again.
- **The storage figure for GitHub LFS says it is an estimate**, with a link to GitHub's own figure.
- **Better for screen readers and the keyboard:** each place has its name, the places are one tab stop with arrow keys, and text colours reach 4.5:1.
- Everything in the betas below, from 2.0.0-beta.1 to 2.0.0-beta.5.

### Fixed since 2.0.0-beta.5
- **The window buttons on a Mac sit in the middle of the top bar.**
- **The top bar holds together in a narrow window:** the team's avatars, the vault's name and the search field give way in that order, so nothing sits on top of anything else.
- **The status colours are back:** green when nothing is waiting, yellow for what is for you, orange for what needs attention, and the same colours on the rows of Test connection.
- **The background colour is on by default:** one deep-blue glow on a calm, near-black base (a pale blue in light mode). Turn it off in Settings, This computer.
- **Safer paths and steadier Drive copies:** paths into the `.git` folder are refused, a stalled Drive upload gives up with an error instead of looping, the "copy to Drive is running" flag always clears, and backup and save-point folders never share a name.
- **Keyboard and screen readers:** the loose-files row in Structure is a real button, and the vault picker's tabs and repository list are labelled and reachable.
- **Test connection for Google Drive:** a plain list of the missing files, a normal button, and wording that reads right for one version.

### Good to know
- **Windows:** the installer also installs Microsoft Edge WebView2 when it is missing (Windows 11 has it already).
- **A copy unpacked from the zip** (not installed) is not updated to 2.0 by itself: download the installer and run it. Installed copies update as usual.
- **Not tried on Windows with SolidWorks by the developer:** changing properties from MiniVault.

## [2.0.0-beta.5] - 2026-12-15

### Added
- **The menu at the top:** a floating bar with search first, then the places (Overview, Files, Structure, To-do, Calendar, Comments, Changes, Activity, Check), then your vault, status and Settings. The search button opens the command palette (Cmd/Ctrl+K), which finds files and actions. Only the selected place shows its name until the window is wide (1500 px); the others show their icon and name on hover. Settings, This computer, Layout, goes back to the menu in the sidebar.

- **Test connection checks Google Drive (beta), only for vaults that keep their files there.** Three more steps: you are signed in to Google, the Drive folder can be reached, and every version in the vault's history is in the folder ("247 of 250 versions found", with the missing files named). If versions are missing that this computer still has, one click sends them again. The check itself changes nothing. MiniVault only sees the Drive files it made itself or was given, so a version someone else uploaded can show as missing although it is in the folder; the dialog says so.
- **A link to GitHub's own storage figure.** In the storage dialog, "See GitHub's own figure" opens GitHub's billing page for the vault's owner (only the owner or a billing manager can open it).

### Changed
- **The storage figure for GitHub LFS says it is an estimate** ("About 11.6 GB of 10 GB"), and the dialog explains why GitHub's own number can be higher: MiniVault cannot read it, GitHub also counts versions that are no longer in the history, and removing a file does not free space.
- **A calmer, more even look everywhere.** Five text sizes, three corner radii and three shadows instead of dozens. Cards, lists, figures and buttons are solid; glass is only used for what floats above the content: the top bar, the sidebar, the action bar, menus and dialogs. The soft colour behind the glass is now off unless you turn it on in Settings (it stays on for anyone who chose On).
- **The toolbar (Get latest, Add files, More) is only on Files and Structure.** The other places no longer repeat it.
- **To-do and Comments rows are quieter.** Author, time, who it is for and the due date, with one clear status. Rows that are for you or new have a light tint instead of a stripe down the side, and the count of to-dos for you is blue instead of red.
- **Text colours reach 4.5:1** against cards and their tinted chips, in light and dark.
- **Larger figures on Files and Overview**, and Overview as a grid of cards.

### Fixed
- **Screen readers hear the name of each place** (To-do, Changes, Check) instead of only its count, and each page keeps its heading.
- **Keyboard:** the places are one tab stop and the arrow keys move between them. The status dot next to the vault name has a text.
- **The status menu opens below the top bar** instead of collapsing.

## [2.0.0-beta.4] - 2026-12-15

### Added
- **Background colour:** Settings, This computer, has a new choice to turn off the soft colour behind the glass. Off gives a plain background in light and dark. It is on by default and only applies to this computer.

### Fixed
- **The search icon no longer drops when you point at it.** It stays in place and lifts one pixel like the other buttons.
- **The right-click menu is no longer cut off the first time it opens.** It is placed again if it changes size, and when the window does.

## [2.0.0-beta.3] - 2026-12-14

### Added
- **Undo release:** select a file and choose Undo release to take back its newest revision, for example one released by mistake. Only the person who released it can, and not when released revisions are protected. The file and its versions stay as they are, other computers stop showing the revision at their next Get latest, and the next release gets the same letter again.

### Fixed
- **SolidWorks properties are read right in files from newer SolidWorks versions.** The Properties dialog showed a piece of raw XML for one property and left out the next.
- **Long file names end with … instead of pushing the other columns out of the window**; the whole name shows when you point at it.
- **The right-click menu stays inside the window**, and scrolls in a low window.
- **The search field opens smoothly from its icon** instead of the icon jumping to the left.
- **Windows: vaults open right after the update from 1.x.** The first start after the update looked for Git in 1.x's old folder, which the update had removed, and opening a vault failed with "could not start Git" (os error 3). Starting MiniVault again also fixed it.

## [2.0.0-beta.2] - 2026-12-14

The second beta of MiniVault 2. Like the first, it is only offered when **Get beta versions** is
on in Settings, This computer, and you can go back to 1.2.9 at any time.

### Added
- **A calendar for to-dos:** month, week and day, with a small month beside them. To-dos with a due date sit on their day; overdue ones are red, today's yellow and yours blue. Drag a to-do to another day to change its due date. Only MiniVault's own to-dos are shown, nothing is shared with other calendars.
- **Due today on Overview:** a card with what must be done today and what is overdue, yours first.
- **Recently opened:** the files you opened lately, as cards at the top of Overview, first in the command palette (Cmd/Ctrl+K) and in a small list in the sidebar. Only your own, kept on this computer.
- **Structure in columns:** as in Finder, each assembly you choose shows its drawings, sub-assemblies and parts in the next column, and the last column shows the file's picture, facts and actions. The list and the map are still there.
- **Floating modules:** every list (Files, To-do, Comments, Changes, Activity, Check) shows each folder or group as its own floating card. Settings, This computer turns it off.

### Changed
- **Clear glass:** buttons, chips, the selected tab, figures and the sidebar are clear glass over the coloured background instead of frosted.
- **On macOS the grey title bar is gone:** the window buttons sit in the sidebar and the window moves by its top edge. **On Windows 11** the title bar takes the app's light or dark colour.
- **A calmer file list:** a coloured tile for each kind of file, the file extension in grey, "Available" in a quiet tone, the revision as a badge with the version beside it, and "Used in" only when a part is used in two or more assemblies.
- **Activity is grouped by day**, and figures on Overview that are 0 are shown quietly.

### Fixed
- **Safer:** file paths from the window are checked to be inside the vault, a program in the vault only runs after you say yes, the window has a stricter content policy, PDFs load through MiniVault's own protocol, and only JPEG and PNG pictures are shown in comments.
- **One failing action no longer closes the app**; it shows an error instead.

## [2.0.0-beta.1] - 2026-12-14

The first beta of MiniVault 2: the same app rebuilt to be smaller and faster (Tauri and Rust
instead of Electron). Vaults, sign-in and settings are the ones you have, and you can go back to
1.2.9 at any time. It is only offered when **Get beta versions** is on in Settings, This computer.

### Added
- **Structure as a map:** assemblies and their parts as a tree you can fold, next to the list.
- **SolidWorks properties:** select a file and choose Properties (Cmd/Ctrl+I) to see its custom properties. On Windows with SolidWorks you can change them in a file you have checked out, and see what changes before it is written. In Settings, SolidWorks you choose which properties get the version, the revision and who checked the file in.
- **PDF preview**, and the window remembers its size and place.
- **Copy and move several files at once**, and new folders under a size limit are downloaded by themselves.
- **To-dos for more than one person.**
- **A warning when a SolidWorks file uses parts outside the vault**, with a way to bring them in.

### Changed
- **A calmer window:** search is an icon until you need it, one Filter menu and one View menu instead of rows of buttons, New folder, Folders and Export under More, and Team, Guide and Switch vault in the menu behind your name.
- **Your check-outs are easier to see:** My check-outs, Check in all and Release unchanged sit together in blue.
- **Coloured icons in the sidebar**, a new app icon, and a layout that fits small and low windows.
- **Scroll bars show only while you scroll.**
- **Updates show as a dot** on Check for updates instead of a bar across the window.

### Fixed
- **Reconnecting a vault uses the folder you chose** instead of making a new copy inside it.
- **Check-in keeps the file checked out when it was changed again**, also for file names with spaces.

### Good to know
- **Windows:** the installer also installs Microsoft Edge WebView2 when it is missing (Windows 11 has it already).
- **A copy unpacked from the zip** (not installed) is not updated to 2.0 by itself: download the installer and run it. Installed copies update as usual.
- **Not yet tried on Windows with SolidWorks:** changing properties from MiniVault.

## [1.2.9] - 2026-12-11

### Fixed
- **An upload no longer waits forever when a file was changed again after it was checked in** (#11). If SolidWorks saved a file once more (for example when it was closed), Git LFS refused to release its lock, and the upload stayed "Waiting for upload" with "Cannot unlock file with uncommitted changes". The upload now finishes; such files simply stay checked out by you with their newer changes, and a message lists them so you can check them in again or undo the check-out.
- **New files put straight into a folder that is not downloaded on this computer can be checked in** (#10). With only some folders downloaded, Git refused to add them ("updated in the index … Use the --sparse option"). That folder is now downloaded too from then on.

## [1.2.8] - 2026-12-11

### Added
- **Check in all.** A button in the toolbar checks in everything you have checked out and every new file at once, with one comment. It opens the normal check-in dialog, so you see the whole list before anything is sent.
- **Get beta versions.** In Settings, This computer, you can choose to also be offered beta versions when MiniVault looks for updates. It is off unless you turn it on, and only the newest beta that has a file for your computer is offered.

### Changed
- **Version order follows the usual rules for beta versions**, so 2.0.0-beta.1 comes before 2.0.0-beta.2, which comes before 2.0.0. Before, MiniVault treated them as the same version.
- **MiniVault keeps a copy of your choices in this window** (favourites, columns, what you have seen) in a file in its data folder, so a later major version can take them over.

### Fixed
- The automatic tests of the Windows installer stop what they started, so a failing step can no longer make a release build hang.

## [1.2.7] - 2026-12-10

### Fixed
- **Get latest and uploads no longer get stuck half-way when files are open in SolidWorks** (#8). To put your check-ins on top of the server version, MiniVault sets your changed files aside and puts them back. Windows does not allow replacing a file that SolidWorks has open, so Git stopped half-way, and every later Get latest failed with "It seems that there is already a rebase-merge directory". MiniVault now checks first whether any of those files is open and asks you to close it, and checks afterwards that an undone attempt really was undone.
- **Repair for a vault that got stuck.** If it happens anyway (or happened with an earlier version), a message at the top of the vault offers **Repair**. It finishes what was left without losing check-ins made since, and changes Git had set aside are also saved as a backup copy. MiniVault also repairs by itself before Get latest and check-in when nothing is open.
- **STEP files placed in an assembly are no longer reported as missing.** SolidWorks 3D Interconnect refers to a placed STEP file as "<name>.step.SLDPRT" in a temporary folder; MiniVault now matches it to the STEP file in the vault and shows it in the structure. The same applies to other formats SolidWorks can place as they are (X_T, IGES, SAT and more).
- **Dialogs scroll when they do not fit** (#9). A long list of files in Check in was squeezed and cut off, so some files could not be seen; now the dialog scrolls and its buttons stay in view.

### Changed
- **New files that are not checked in are easier to notice.** Their status is "Only on this computer" instead of "Available", and a message at the top says how many there are, that the team cannot see them and that they are not backed up until they are checked in, with buttons to show them and to check them in.

## [1.2.6] - 2026-12-10

### Fixed
- **Preview pictures disappeared after updating to 1.2.5.** 1.2.5 reads every SolidWorks file again, and for an unchanged file it removed the picture it had just written. Pictures that are missing are now made again from the file, so they come back by themselves after this update.

### Added
- **A larger preview when you rest the pointer on a small one** in the file list and the structure. Clicking it still shows it full size.

## [1.2.5] - 2026-12-10

### Fixed
- **SolidWorks on Windows now really works.** The script MiniVault uses to talk to SolidWorks never read its task, because PowerShell does not tell `$Job` and `$job` apart, so it did nothing and every file was reported as "SolidWorks did not answer". This affected making open files writable after a check-out (1.2.3), writing the version and revision into files, and saving PDF and STEP copies when exporting. A new test runs the whole script on Windows with real tasks.
- **Parts of a sub-assembly no longer appear twice** in the structure (#6). SolidWorks lists every file an assembly needs, also those inside its sub-assemblies; MiniVault now counts only the components placed in the assembly itself, so they appear under their sub-assembly only. This also fixes the bill of materials, which counted those parts once too many. Summaries on the team board written by older versions are redone by the next computer that has the file.

### Changed
- **Settings has a gear icon** in the sidebar, so it is no longer mistaken for a light-mode switch or for Switch vault (#7).

## [1.2.4] - 2026-12-10

### Fixed
- **SolidWorks on Windows:** on some computers every call from MiniVault to SolidWorks failed with `TYPE_E_ELEMENTNOTFOUND` (0x8002802B), so files open in SolidWorks stayed read-only after a check-out. MiniVault now calls SolidWorks in a way that does not depend on that lookup. This also applies to writing the version and revision into files and to saving PDF and STEP copies.
- Errors from SolidWorks are now included in **Copy diagnostics**.

## [1.2.3] - 2026-12-10

### Added
- **Release unchanged.** One button next to *My check-outs* undoes the check-out of every file you have checked out but not changed, so the team can use them. Nothing is lost. When you quit with files checked out, MiniVault offers the same.
- **Also check in.** Checking in an assembly or a drawing also offers the parts, sub-assemblies and drawings that belong with it and that you have checked out or added, changed or not (unchanged ones are only released). A part or assembly offers its drawings too. Files someone else has checked out are shown but cannot be picked (#4).
- **"Use …?" for missing references.** When an assembly uses a file that is not in the vault, MiniVault suggests the vault file it most likely means (the same name written differently, such as `Skal.SLDPRT` and `Skal .SLDPRT`, a newer number such as `_v2` and `_v3`, or a small typo) and uses it with one click.
- **More checks in the Check tab:** parts that are not used in any assembly or drawing, and file names that cause trouble between Mac and Windows (a space before the dot or at the end, characters or names Windows does not allow, very long paths, and names that differ only in upper and lower case).
- **Test connection** under **Settings → Troubleshooting** does what a check-out needs, one step at a time (sign-in, access to the vault, fetching from GitHub, reading the check-outs) and shows which step fails. It changes nothing.
- **SolidWorks on Windows:** files that are already open read-only in SolidWorks become writable there right after you check them out, so you can save without reloading. The dialog before opening an assembly can check out the files it uses too.

### Changed
- **Force unlock is for the vault's admins only.** GitHub refuses it for apps, even for admins, so MiniVault then asks the owner's MiniVault to release the file instead. It does so the next time it runs, and only if the file has not been changed there; a changed file keeps its check-out and the owner is told (#5).
- **Old names in drawings** are shown as *Old reference* instead of *Not in the vault*, when the drawing also shows an assembly that is found: SolidWorks finds the part through the assembly, and the name updates when the drawing is saved again.
- **Settings** is split into tabs: *Vault*, *This computer*, *SolidWorks* and *Troubleshooting*.
- **A calmer bar at the bottom:** check out, check in, undo, save temporarily and open first, then comments and history. *Release revision*, *Move*, *Delete* and *Force unlock* are under *More*.
- **Easier to read:** secondary text and the status colors have more contrast, the vault name in the sidebar is no longer in capitals, notices that are not errors are yellow instead of red, and keyboard focus shows on every control. MiniVault follows the system's *Reduce motion* and *Increase contrast* settings.

## [1.2.2] - 2026-12-09

### Added
- **Report a bug or suggest an idea** from **Settings → Troubleshooting**, and **Report…** on error messages. It opens GitHub's issue form in your browser with the version, the system and the error filled in. Vault names, sign-in details and your user name in folder paths are left out, and nothing is sent until you submit the form yourself.
- **Narrow windows.** The sidebar can be folded to icons only with the button at the top, and folds by itself when the window is narrower than 1100 pixels, e.g. next to SolidWorks. The key figures and the toolbar adapt, so nothing is cut off (#2).
- **File list columns.** Hide *Part number*, *Status*, *Version* or *Info* with the *Columns* button or a right-click on a column header, and drag the left edge of a header to make a column wider or narrower. The choice is kept on this computer.
- After checking out SolidWorks files, a hint to choose **File → Reload** in SolidWorks if they are already open there, so that you can save.

### Changed
- **A smaller and lighter app.** The bundled Git no longer includes Git Credential Manager, which MiniVault never uses, and only English and Swedish system texts are included: the Mac download is about a quarter smaller. The interface uses React's production build, which is faster and uses less memory.
- **Calmer in the background.** When MiniVault is not the window in use, it checks the files every 2 minutes instead of every 30 seconds, and every 10 minutes when it is minimized or the computer is locked, asleep or not used. Coming back to the window refreshes at once.

### Fixed
- The comments and history panel follows the check boxes: when its file is unchecked it moves to the one checked file, or closes (#3).
- Check-out and check-in no longer fail on a short network hiccup from GitHub (such as `REFUSED_STREAM`): locking and unlocking are tried again. If it still fails, the message says it is a network problem.

## [1.2.1] - 2026-12-07

### Added
- **Comments on change orders and check issues.** Each change order in the **Changes** tab and each issue in the **Check** tab has its own comments, with @mentions, to-dos and pictures like file comments. The author of a change order is notified of new comments on it.
- **Comments tab.** Every comment in the vault in one list, newest first: *Unread*, *Mentions me* or *All*. Click a row to open the file, change order or check issue. The tab shows how many comments are new.
- **New comment markers.** Files with comments you have not seen get a blue dot, and the Files tab has a *New comments* filter. *Mark all as read* clears them.
- **Hide a check issue.** An issue that is fine as it is (a duplicate name on purpose, a big file) can be hidden for everyone with a reason. It no longer counts, and anyone can show it again.
- **Your own status.** Your name at the bottom of the sidebar shows your status, and you can set it to *Online*, *Away* or *Hidden*. You are shown as away by yourself when the computer sleeps, the screen locks or it has not been used for 10 minutes, and online again when you are back. If sharing your status fails, it says so.
- **Copy diagnostics** under **Settings → Troubleshooting**: the version, system, storage and recent errors, to paste when asking for help. Tokens, secrets and passwords are never included.

### Changed
- Notifications and what you share with the team are now plain settings under **Settings → This computer**, instead of a line with a *Change…* button.

### Fixed
- **Settings → File storage** draws at once instead of filling in a moment later and making the dialog jump.

## [1.2.0] - 2026-12-07

### Added
- **Google Drive storage (beta).** An admin can choose to keep the vault's file contents in a shared Google Drive folder instead of GitHub LFS, under **Settings → File storage**. History, check-outs, comments and access stay on GitHub. Every person signs in to Google once, and their uploads count against their own free Google storage (15 GB each). MiniVault only gets access to the files it creates itself in Drive. **This is a beta: do not rely on it for files you have no other copy of.** Vaults that do not switch work exactly as before.
- **Switch back to GitHub storage.** A vault in Google Drive can be moved back to GitHub LFS; every version is copied first.
- For vaults in Google Drive, the storage ring, the storage warning and the storage overview show your Google storage.

### Security
- The app is hardened against tampering: it refuses to start if its app package has been changed, ignores `NODE_OPTIONS` and debugging switches, and ships without source maps.

## [1.1.0] - 2026-12-07

### Changed
- **New look.** MiniVault has a calmer, cleaner design in both light and dark mode: soft cards with thin borders, rounded corners, the system font and color only where it means something (status, warnings and errors). Everything works as before; only the look has changed.
- **Sidebar.** The tabs, Team, Settings, Guide, Switch vault, theme, language and sign out have moved from the top bar to a column on the left, with an icon for each. Who is online is shown there too.
- **Key figures.** The top of each tab shows the number of files, the files checked out by you, the files that are newer on the server and how much storage is used, each with a small status icon. A ring fills up as storage is used, and turns orange and then red as it gets full; click it to open the storage overview.
- The bundled Anton and Space Mono fonts are no longer used and have been removed, which makes the app a little smaller.

## [1.0.3] - 2026-12-07

### Added
- **Who is online.** Small badges in the top bar show who in the team has MiniVault open, and a dot next to the name of whoever has a file checked out. Each person chooses what to share: nothing, only that they are online, or also what they are working on (the file last opened and how many files they have checked out). It is shared through the vault on GitHub, under a ref of its own that does not grow the history.
- **First-start choices.** The first time MiniVault opens a vault on a computer, it asks whether to show system notifications and what to share with the team. Nothing is shared until a choice is made. Change it any time under **Settings → This computer**.
- **Ask for the file.** On a file someone else has checked out, **Ask for the file** tells them (with a notification) that you are waiting. They see *… is waiting* on the file, and you are notified as soon as it is free.
- **Get latest for selected** in the right-click menu and the menu bar, and **Get latest for the assembly** in the Structure tab. Only those files are downloaded.
- **Favorites.** Star files to keep them at the top of the Files tab and the Structure tab (⌘D / Ctrl+D).
- **Filters and sorting in the Files tab**: All, Favorites, Newer on server, Modified, New and Checked out by others, with counts. Click a column header to sort. The *Mine* filter is still there.
- **Drag and drop** files from Finder or Explorer into MiniVault. Drop them on a folder to put them there, or anywhere else to choose the folder.
- **Pictures in comments.** Paste a screenshot into a comment (or click *add a picture*). Pictures are shrunk automatically and shown as thumbnails; click one to see it large.
- **Copy link.** A `minivault://` link opens MiniVault on that file and its comments, for anyone who has MiniVault and access to the vault. Paste it in a chat or an email.
- **Check tab**: one list of what may need a look in the vault: missing references, the same file name in several folders, drawings older than their models, long check-outs and very large files. Click a row to show the file.
- **Same name warning.** Adding a file whose name is already used in another folder asks first, since SolidWorks finds references by name. Such files are marked *Same name* in the list.
- **Old check-outs.** Each check-out shows how many days it has lasted, and a reminder appears when you have had files checked out for 3 days or more.

### Changed
- The comments panel shows the comments and the comment box first, then the review, then the properties, which can be folded away.
- Notifications for @mentions, to-dos and review requests (already there before) now follow the choice made at the first start, and clicking one shows the file's comments.

### Fixed
- A background check could fail with *cannot lock ref* when the file list and the comments were fetched at the same moment. It is now retried.

## [1.0.2] - 2026-12-07

### Added
- **Check before opening.** Opening a file (double-click or **Open**) first checks whether it, or a file it uses, has a newer version on the server. Only those files are offered for download, and the rest of the vault stays as it is until **Get latest**, which saves data and Git LFS bandwidth. Opening a file you have not checked out shows a warning that changes cannot be saved, with an option to check it out first.
- **Right-click menu** on files in the Files and Structure tabs, with the same actions as the bar at the bottom, plus **Show in folder**.
- **Menu bar on macOS**: File, Edit, Actions, View, Window and Help, with keyboard shortcuts (for example ⌘1–⌘5 for the tabs, ⌘O to add files, ⌘F to search). Copy and paste now work with ⌘C and ⌘V.

### Changed
- The banner about newer versions on the server is gone; **Get latest** still shows how many there are.
- **Comments** and **History** open separate panels.
- The bar above the Structure, Files, To-do and Changes lists stays in view when the list scrolls.

## [0.7.0] - 2026-12-06

### Added
- **Virtual folders.** The Files tab can group files by **Folder** (as on disk) or by **Assembly**: each assembly shows as a folder of its own with the parts only it uses and their drawings, sub-assemblies right below their parent, then parts used in several assemblies, files no assembly uses and other files. Nothing is moved.
- **Add a file to an assembly in MiniVault.** Select a part or assembly in the Structure tab and click **Add to assembly…**, then pick the assembly and the quantity. The file shows under it in the structure, the file groups and the bill of materials, marked *Added in MiniVault*, for the whole team. The assembly file itself is not changed. **Remove** takes it away again.
- **Ignore a missing file.** A file an assembly still refers to but that is not in the vault gets an **Ignore** button. It is then no longer reported as missing, for the whole team; **Show ignored** lists them again with **Report again**. The assembly is not changed.

### Changed
- **Structure tab**: tree lines connect every file to its assembly; rows are more compact; new columns for part number, description and quantity, and the version as in the file list; a closed row shows what it holds (for example *2 ASM · 9 PRT · 1 DRW*). *Expand all* also opens parts that have a drawing below them.

## [0.6.0] - 2026-12-06

### Added
- **View only.** Under **Settings** (⚙), a computer can only view a vault: it downloads no files, and shows the file list, status, structure, versions, properties, previews and history, and lets you comment and review. Checking out, checking in and releasing are hidden. Turning it on removes the SolidWorks files from that computer (only when nothing is checked out or changed); turning it off downloads them again. It can also be chosen when connecting a vault on a new computer.
- **File summaries.** Computers that have the files share a small summary of every SolidWorks file version (what it uses, its properties and a small preview) on the board branch, in the background after opening the vault and after each check-in. View-only computers, and computers that download only some folders, use them to show the structure.

### Changed
- **Structure tab**: under each assembly, its drawings come first, then sub-assemblies, then parts, each in name order. A drawing of an assembly is shown once, under the highest model it shows; the parts in it get a small DRW tag instead of a row each. Each level is indented twice as far as before. Only the top level is open at first, and what you open or close is remembered.

## [0.5.0] - 2026-12-05

### Added
- **Versions.** Every check-in counts up, and the file list shows the version as *B.4*: revision B and the fourth check-in since it was released. Before the first release a file shows *–.3*; a just-released file shows only *B*. Moving a file does not count as a version. The history panel shows the version of every entry, and the CSV file list has a Version column.
- **Part number, description and material** are read from the SolidWorks custom properties (also configuration-specific ones) without SolidWorks. They show in the file list, the file panel and the BOM CSV, and the search finds them.
- **Reviews.** Select a file and ask a colleague to review the checked-in version. The reviewer approves or rejects it with a comment; a new check-in makes the review out of date. You can never approve your own request. Under **Settings** (⚙) a vault can require an approved review before a revision is released.
- **Change orders.** The new **Changes** tab holds numbered change orders (ECO-1, ECO-2 …) with a title, a reason and the files involved. Release all its files in one go; the order closes when every file is released.
- **To-dos for people**: give a to-do to someone and set a due date. The To-do tab filters *For me* and *Written by me*, sorts by due date and marks late to-dos. Write @name in a comment to mention someone. New to-dos, mentions and review requests aimed at you show a notification.
- **Compare two versions**: tick two entries in the history panel to see the previews, size, properties and references side by side.
- **Version and revision in the file (Windows with SolidWorks)**: turn it on under Settings, and MiniVault writes the *Version* and *Revision* custom properties through SolidWorks at check-in and release, so title blocks can show them. Files with unsaved changes in SolidWorks are left alone and reported. Off by default.
- **PDF and STEP export (Windows with SolidWorks)**: exporting released revisions can also save drawings as PDF and parts and assemblies as STEP.

### Changed
- The top bar has a settings button (⚙) and wraps on narrow windows.

## [0.4.2] - 2026-12-05

0.4.1 was never published; its changes ship in 0.4.2.

### Fixed
- **Updating an installed copy on Windows** closed MiniVault without installing the new version or starting it again. Now MiniVault starts the installer itself and quits only once it is running; the installer waits for MiniVault to quit, closes anything still holding its files, installs, and starts MiniVault again. If the installer cannot start, MiniVault stays open and says so.
- Copies updating from **0.3.0 or 0.4.0** still have the old update code: install 0.4.2 once with the installer from the download page. Updates after that work from inside the app.

### Changed
- Every release now tests the whole in-app update on Windows x64 and ARM64: the installed app updates itself while running and must start again afterwards.
- Every wait in the Windows installer test now has a time limit, and a hung step prints diagnostics instead of running until cancelled.

## [0.4.0] - 2026-12-05

### Added
- **Comments and to-dos on files.** Select a file and click **Comments** to write to the team. Tick **Make it a to-do** and it stays open until someone marks it done. Anyone with the vault can mark a to-do done; only the author can delete a comment. Files with comments get a tag in the file list.
- **To-do** tab: every to-do in the vault, grouped by file, with Open, Done and All, and a filter for the ones you wrote. The tab shows how many are open.
- Comments are stored in the vault's repository on a branch of their own (`minivault-notes`), so they never appear among the files, never mix with check-ins, and two people commenting at once never conflict.
- **Dark mode.** Choose Light, Dark or System (follows your computer) at the top of the window.
- **Guide**: a short walk-through of how MiniVault works opens the first time you start the app, and again any time from the **Guide** button.

### Changed
- **Intermediate…** is now called **Save locally…**, and what it keeps are called *save points*.
- The file panel shows comments and history together.

## [0.3.0] - 2026-12-05

### Changed
- **MiniVault is now a GitHub App, and you choose which repositories it may use.** Before, signing in gave MiniVault access to every repository you can reach. Now you install MiniVault on GitHub, pick the vault repositories, and its token reaches nothing else. Change the choice at any time under GitHub → Settings → Applications.
- **Sign in once more** after updating: the old sign-in is dropped on purpose. The first time, click **Choose repositories on GitHub** in the vault list.
- The sign-in token lasts 8 hours and MiniVault renews it by itself, so you stay signed in as before.
- A vault created in MiniVault is added to MiniVault's repositories automatically. To create one in an organization, MiniVault must be installed there first.
- People you invite with **Team** see the vault as soon as they accept, without choosing anything.

## [0.2.6] - 2026-12-05

### Added
- **Windows installer** (`MiniVault-x.y.z-win-x64-setup.exe` and `win-arm64`): installs MiniVault for the current user without administrator rights, adds it to the Start menu (and the desktop if you want) and to **Settings → Apps**, from where it can be uninstalled. Vaults, files and sign-in are kept. The zip files are still there for those who prefer them.
- An installed MiniVault updates itself by running the next installer silently, so Windows always shows the right version.

### Changed
- A copy from a zip keeps updating from the zip. To move to the installer, run it once and then delete the old folder; your vaults and sign-in carry over.

## [0.2.5] - 2026-12-05

### Added
- **Storage**: the bottom bar shows about how much of the GitHub LFS quota the vault uses. Click it to see the files that use the most (with all their versions), change the quota if you have bought more, and remove older versions cached on this computer. A bar warns at 80 % and 95 %.
- Check-in shows how much each file uploads and the total. Files you did not change are marked, and if nothing changed MiniVault offers to hand the files back instead, without a comment and without uploading anything.
- **Intermediate…** saves a copy of the selected files on this computer only. Nothing is uploaded. Restore it from the history panel. It is clearly marked as not being a backup.
- Files GitHub would refuse are stopped before they are added or checked in: other files than CAD, STEP and PDF above 100 MB, and any file above 5 GB. Large files get a note with their size, and files above 2 GB a warning that only GitHub Team and Enterprise accept them.
- **Team** button: see who has access, invite people by GitHub username (can change files or only read), withdraw invitations and remove people.
- Protect released revisions with one click (**Team → Protect**, or when creating a vault): a tag ruleset on GitHub stops revisions from being changed or deleted.

### Changed
- **Move…**, **Delete…** and **Force unlock** are under **More** in the bottom bar, so the bar still fits on one row.

## [0.2.4] - 2026-12-05

### Added
- The file list shows whether a file is **Released** or **Changed since** its latest revision.
- Checking out a released file asks first, and explains that the released revision stays as it is.
- **Export…**: save the released revisions of the selected files in a new folder, in the same folders as in the vault, with a `manifest.csv` (revision, date, who released it and the comment). Or save a CSV list of all files with revision, status and who has each file checked out. The CSV uses the separator Excel expects on your computer.

- **Structure** tab: every top assembly as a tree of sub-assemblies, parts and drawings, read straight from the SolidWorks files (2015 and later) without SolidWorks. Shows quantities (×4), where each file is used, references to files that are not in the vault, and buttons to open, select or list everything in an assembly.
- Preview pictures from the SolidWorks files in the file list and the structure. Click one to see it large.
- Checking out an assembly opens a list of its parts and sub-assemblies to check out too. Nothing is ticked by default, so parts are never locked without you choosing them.
- Checking in an assembly offers the changed files it uses. Releasing an assembly offers the files it uses, and their drawings, that changed since their last revision or were never released. Selected files that are already released and unchanged are skipped instead of stopping the release.
- Drawings show **Model changed since release** when a part or assembly on the drawing changed after the drawing's latest revision.
- Bill of materials as CSV from **Export…** or the Structure tab: indented per level, or summed per file across the whole assembly.
- **My check-outs** filter in the toolbar. Quitting MiniVault while you have files checked out asks first.
- **Notify me** next to a file someone else has checked out: you get a system notification when it becomes available.
- **Activity** tab: check-ins, releases, new, moved and deleted files, newest first and grouped by day. New events since you last looked are marked.
- Moving files that are used in an assembly warns that the assembly must be opened and saved afterwards.

### Fixed
- Reloading the window while MiniVault was busy could send you back to the vault picker.
- Moving a released file lost its revisions, and its next revision started again at A. Revisions now follow the file.
- Saving an older version of a moved file, from before the move, failed.
- A file that was only moved could be released again as a new revision without any change.

## [0.1.1] - 2026-12-05

### Added
- MiniVault updates itself. A bar shows when a new version is out, and you can read what is new before you update. The download is verified against the published checksums, and the app restarts by itself.
- Windows on ARM: a native build for Windows 11 on ARM laptops.
- Folders: create folders (also empty ones), move files to another folder and delete files. Moves and deletions are uploaded right away, keep the history, and need a check-out like any other change.
- "Remember me on this computer" option at sign-in.

### Changed
- Sign-in no longer uses the macOS Keychain or Windows Credential Manager, so no system password prompts appear. With "Remember me" the sign-in is kept in a file only your user account can read; without it, in memory only. Everyone needs to sign in once again after updating.
- MiniVault now asks GitHub for one permission (`repo`) instead of three.
- The bottom action bar fits on one row in a normal window.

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
