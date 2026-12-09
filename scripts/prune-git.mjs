// Copies the Git that dugite downloaded (node_modules/dugite/git) to build/git, without
// Git Credential Manager. GCM is a .NET program with its own window that Git ships to ask for
// passwords; MiniVault never uses it (it turns credential helpers off and gives Git the token
// itself, see src/core/git.ts). On macOS it is about 110 of the 145 MB.
// electron-builder bundles build/git (see electron-builder.yml).
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'node_modules/dugite/git';
const OUT = 'build/git';

// .NET assemblies and native libraries of GCM. Git's own files never start with these names.
const MANAGED = /^(System|Microsoft|Avalonia|SkiaSharp|HarfBuzzSharp|MicroCom|Tmds|Atlassian|GitHub|GitLab|Newtonsoft|netstandard|mscorlib|WindowsBase|gcmcore|GitCredentialManager)\b.*\.dll$/i;
const NATIVE = /^lib(SkiaSharp|HarfBuzzSharp|AvaloniaNative|coreclr|clrjit|clrgc|hostfxr|hostpolicy|mscordaccore|mscordbi|System\.|Microsoft\.).*\.(dylib|so)$/i;
const OTHER = /^(git-credential-manager.*|.*\.pdb|createdump)$/i;

function isGcm(name) {
  return MANAGED.test(name) || NATIVE.test(name) || OTHER.test(name);
}

/** A folder of translated GCM texts (cs, de, …): only *.resources.dll files. */
function isSatellite(dir) {
  const names = fs.readdirSync(dir);
  return names.length > 0 && names.every((n) => /\.resources\.dll$/i.test(n));
}

function size(p) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, n) => sum + size(path.join(p, n)), 0);
}

/** The folders that hold git-credential-manager (libexec/git-core on macOS, mingw64/bin or similar on Windows). */
function gcmFolders(dir, found = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !e.isSymbolicLink()) gcmFolders(p, found);
    else if (/^git-credential-manager(\.exe)?$/i.test(e.name)) found.push(dir);
  }
  return found;
}

if (!fs.existsSync(SRC)) throw new Error(`${SRC} is missing: run npm install first`);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.cpSync(SRC, OUT, { recursive: true, verbatimSymlinks: true });

let removed = 0;
let bytes = 0;
for (const dir of gcmFolders(OUT)) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const gone = e.isDirectory() ? isSatellite(p) : isGcm(e.name);
    if (!gone) continue;
    bytes += size(p);
    removed++;
    fs.rmSync(p, { recursive: true, force: true });
  }
}

// Git and Git LFS must still be there.
const exe = process.platform === 'win32' ? '.exe' : '';
const has = (name) => {
  const hit = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name));
      else if (e.name === name) hit.push(e.name);
    }
  };
  walk(OUT);
  return hit.length > 0;
};
for (const name of [`git${exe}`, `git-lfs${exe}`, `git-remote-https${exe}`]) {
  if (!has(name)) throw new Error(`prune-git: ${name} is missing after pruning`);
}
console.log(`prune-git: removed Git Credential Manager (${removed} items, ${(bytes / 1048576).toFixed(1)} MB); ${OUT} is ${(size(OUT) / 1048576).toFixed(1)} MB`);
