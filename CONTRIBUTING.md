# Contributing to MiniVault

Thanks for wanting to help! MiniVault should be **simple to use** and **never lose anyone's work**. Those two goals come before everything else.

## Getting started

```bash
npm install
npm run typecheck
npm test
npm start
```

Requires Node.js 24 or later. Git does not need to be installed, because the app and the tests use the bundled Git from `dugite`.

## Ground rules

1. **No data loss.** Code that can overwrite, delete or unlock must have a test in `test/vault.test.ts`, ideally with two users and a simulated network failure (see `test/lfs-server.ts`).
2. **Logic lives in `src/core/`**, without Electron dependencies, so it can be tested.
3. **Every UI string is translated.** Add new text to both `src/i18n/en.ts` and `src/i18n/sv.ts`. TypeScript and `test/i18n.test.ts` fail if a key or placeholder is missing. Errors from the core are thrown as `VaultError` with a message key, never as hard-coded text.
4. **Plain words for users.** *Check out*, *Check in*, *Get latest*. No Git terms such as "commit", "push" or "branch" in the interface.
5. **Free tools and dependencies only**, with an open-source license.

## Making a change

- Create a branch, make the change and open a pull request against `main`.
- Tests run automatically on Windows and macOS.
- Describe what you tested by hand, and what you could *not* test (for example with SolidWorks).

## Reporting bugs

Use the [issue templates](https://github.com/Olsn-Dev/minivault/issues/new/choose). Report security issues privately, see [SECURITY.md](SECURITY.md).
