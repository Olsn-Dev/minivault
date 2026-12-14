// Writes the release text for a version (used by the release workflow):
//   node scripts/release-notes.ts 0.1.1 out
// out/release-notes.md  Notes from CHANGELOG.md plus download help. This is the GitHub release
//                       text, and the app shows the part above the end marker as "what's new".
import fs from 'node:fs';
import path from 'node:path';
import { changelogSection, NOTES_END } from '../src/core/update.ts';

const [version, outDir] = process.argv.slice(2);
if (!version || !outDir) throw new Error('usage: release-notes.ts <version> <outDir>');
const root = path.join(import.meta.dirname, '..');

const en = changelogSection(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);
if (!en) throw new Error(`CHANGELOG.md has no section for ${version}`);

const download = `${NOTES_END}

### Download

| System | Installer (recommended) | Zip (no installation) |
|---|---|---|
| Windows 10/11 (Intel/AMD) | \`MiniVault-${version}-win-x64-setup.exe\` | \`MiniVault-${version}-win-x64.zip\` |
| Windows 11 on ARM | \`MiniVault-${version}-win-arm64-setup.exe\` | \`MiniVault-${version}-win-arm64.zip\` |
| Mac with Apple silicon | | \`MiniVault-${version}-mac-arm64.zip\` |

${version.includes('-') ? 'This is a beta. MiniVault 1.2.8 or later offers it when **Get beta versions** is on in Settings, This computer; with it off you get only normal releases.' : 'Already have MiniVault 0.1.1 or later? It offers the update itself.'} See the [README](https://github.com/Olsn-Dev/minivault#getting-started) for how to open the app the first time.
`;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'release-notes.md'), `${en}\n\n${download}`);
console.log(`release notes for ${version} written to ${outDir}`);
