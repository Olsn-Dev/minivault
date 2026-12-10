// Puts the pruned Git (build/git, made by scripts/prune-git.mjs) into the built .app with its
// symlinks kept (Tauri's resource copy would turn git-core's links into full copies), then
// signs the app again ad hoc, like the Electron build.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const git = path.join(root, 'build/git');
if (!existsSync(git)) throw new Error('build/git is missing: run `node scripts/prune-git.mjs` in the repository first');
const target = process.env.CARGO_TARGET_DIR ?? path.join(import.meta.dirname, 'src-tauri/target');
const macos = path.join(target, 'release/bundle/macos');
const app = readdirSync(macos).find((n) => n.endsWith('.app'));
if (!app) throw new Error(`no .app in ${macos}`);
const res = path.join(macos, app, 'Contents/Resources/git');
rmSync(res, { recursive: true, force: true });
execFileSync('ditto', [git, res]);
execFileSync('xattr', ['-cr', path.join(macos, app)]);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', path.join(macos, app)]);
console.log(`Git placed in ${app} and signed ad hoc`);
