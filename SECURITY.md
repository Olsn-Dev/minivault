# Security

## Reporting a vulnerability

Please report security issues **privately** through [GitHub Security Advisories](https://github.com/Olsn-Dev/minivault/security/advisories/new), not as a public issue. You will get a reply as soon as possible.

## How MiniVault handles sign-in

- Sign-in uses GitHub's *device flow*. The app never sees your password.
- The app contains no secrets. The public *client ID* in the code is not secret.
- Your token is stored encrypted with the operating system's key store (Windows DPAPI / macOS Keychain) through Electron's `safeStorage`.
- The token is passed to Git through environment variables, so it does not appear in the process list. It is never written to log files or to Git configuration files.
- Your CAD files only travel between your computer and your private GitHub repository.

## Supported versions

Only the latest version under [Releases](https://github.com/Olsn-Dev/minivault/releases) receives security fixes.
