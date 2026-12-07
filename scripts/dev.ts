// Runs MiniVault locally against a fake GitHub and a local Git LFS server, so the whole app
// can be tried without an OAuth app or a GitHub account.
//
//   npm run dev          one window (sign in as anna)
//   npm run dev -- 2     two windows side by side, for anna and bertil
//
// Sign in: click "Sign in with GitHub" in the app; the fake GitHub page that opens in your
// browser has an "Approve as …" button for each test user.
// Type in this terminal to simulate trouble: `offline`, `online`, `fail-uploads`, `ok`.
// Everything (repositories, vault folders, settings) lives in a temporary folder that is
// printed at start. Set MINIVAULT_DEV_DIR to reuse a folder between runs. LFS file contents
// are kept in memory only, so reuse is for settings and folders, not for file contents.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startFakeGitHub, tokenFor } from '../test/fake-github.ts';
import { startLfsServer } from '../test/lfs-server.ts';
import { startFakeDrive } from '../test/fake-drive.ts';

const require = createRequire(import.meta.url);
const electron = require('electron') as unknown as string;

const count = Math.max(1, Math.min(4, Number(process.argv[2] ?? 1) || 1));
const cdpBase = Number(process.env.MINIVAULT_CDP_PORT ?? 0); // for automated UI tests
const root = process.env.MINIVAULT_DEV_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-dev-'));
const reposDir = path.join(root, 'github');

const users = [
  { id: 1, login: 'anna', name: 'Anna Andersson' },
  { id: 2, login: 'bertil', name: 'Bertil Berg' },
  { id: 3, login: 'cecilia', name: 'Cecilia Carlsson' },
  { id: 4, login: 'david', name: 'David Dahl' },
];

const gh = await startFakeGitHub({ reposDir, users, orgs: ['team'], interval: 1 });
const lfs = await startLfsServer(Object.fromEntries(users.map((u) => [tokenFor(u.login), u.login])));
// Fake Google (sign-in and Drive) for "Switch to Google Drive storage" (2.0 prototype). The
// drive.file rule is off by default here, since the app has no Picker yet: `drive-file on`.
const drive = await startFakeDrive({ users: users.map((u) => ({ login: u.login, email: `${u.login}@example.com`, name: u.name })), interval: 1 });
drive.driveFileScope = false;

const env = {
  ...process.env,
  MINIVAULT_CLIENT_ID: 'fake-client-id',
  MINIVAULT_GITHUB_WEB: gh.url,
  MINIVAULT_GITHUB_API: gh.url,
  MINIVAULT_GIT_REMOTE: path.join(reposDir, '{owner}', '{repo}.git'),
  MINIVAULT_LFS_URL: `${lfs.url}{owner}/{repo}.git/info/lfs`,
  MINIVAULT_AUTH_PREFIX: lfs.url,
  MINIVAULT_GOOGLE_CLIENT_ID: 'fake-google-client',
  MINIVAULT_GOOGLE_CLIENT_SECRET: drive.clientSecret,
  MINIVAULT_GOOGLE_OAUTH: drive.url,
  MINIVAULT_GOOGLE_API: drive.url,
};

console.log(`MiniVault dev\n  folder:      ${root}\n  fake GitHub: ${gh.url}\n  LFS server:  ${lfs.url}\n  fake Google: ${drive.url} (sign in at ${drive.url}/device)`);

const children: ChildProcess[] = [];
for (let i = 0; i < count; i++) {
  const userData = path.join(root, `app-${users[i].login}`);
  const args = ['.'];
  if (cdpBase) args.push(`--remote-debugging-port=${cdpBase + i}`);
  const child = spawn(electron, args, {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...env, MINIVAULT_USER_DATA: userData },
    stdio: 'inherit',
  });
  children.push(child);
  console.log(`  window ${i + 1}:    intended for ${users[i].login} (settings in ${userData})`);
}

// Simulate network trouble from the terminal.
console.log('  commands:    offline | online | fail-uploads | ok | drive-file on | drive-file off');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data: string) => {
  for (const cmd of data.split('\n').map((x) => x.trim()).filter(Boolean)) {
    if (cmd === 'offline') lfs.offline = true;
    else if (cmd === 'online') lfs.offline = false;
    else if (cmd === 'fail-uploads') lfs.failUploads = true;
    else if (cmd === 'ok') lfs.failUploads = lfs.offline = false;
    else if (cmd === 'drive-file on' || cmd === 'drive-file off') {
      drive.driveFileScope = cmd.endsWith('on');
      console.log(`fake Google Drive: drive.file rule ${drive.driveFileScope ? 'on' : 'off'}`);
      continue;
    }
    else {
      console.log(`unknown command: ${cmd}`);
      continue;
    }
    console.log(`LFS server: offline=${lfs.offline} failUploads=${lfs.failUploads}`);
  }
});

let alive = children.length;
const shutdown = async () => {
  for (const c of children) c.kill();
  await Promise.all([gh.close(), lfs.close(), drive.close()]);
  process.exit(0);
};
for (const c of children) c.on('exit', () => --alive === 0 && shutdown());
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
