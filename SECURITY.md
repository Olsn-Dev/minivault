# Security

## Reporting a vulnerability

Please report security issues **privately** through [GitHub Security Advisories](https://github.com/Olsn-Dev/minivault/security/advisories/new), not as a public issue. You will get a reply as soon as possible.

## How MiniVault handles sign-in

- Sign-in uses GitHub's *device flow*. The app never sees your password.
- The source code contains no secrets. The public *client IDs* in the code are not secret.
- With **Remember me**, your sign-in is kept in a file in MiniVault's own settings folder, readable only by your user account (the same approach as the GitHub CLI). Without it, the sign-in is kept in memory and forgotten when MiniVault quits. MiniVault does not use the macOS Keychain or Windows Credential Manager. **Sign out** removes the file.
- The token is passed to Git through environment variables, so it does not appear in the process list. It is never written to log files or to Git configuration files.
- Your CAD files only travel between your computer and your private GitHub repository, or, for vaults that use Google Drive storage, the vault's shared Google Drive folder.

## Google Drive storage (beta)

- Google sign-in also uses the *device flow*, and MiniVault asks only for the `drive.file` permission: it can reach only the files and folders it created itself in your Drive.
- Google requires a *client secret* even for desktop apps, and treats it as not confidential. It is not in the source code; release builds carry it scrambled, and it is only used inside the app's main process.
- The released app refuses to start if its package has been changed, ignores `NODE_OPTIONS` and debugging switches, and ships without source maps.
- See the [privacy policy](https://olsn-dev.github.io/minivault/privacy.html).

## Supported versions

Only the latest version under [Releases](https://github.com/Olsn-Dev/minivault/releases) receives security fixes.
