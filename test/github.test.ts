// Tests for the GitHub client against the fake GitHub server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubClient, GitHubError, isValidRepoName, noreplyEmail } from '../src/core/github.ts';
import { startFakeGitHub, type FakeGitHub } from './fake-github.ts';

let gh: FakeGitHub;
let client: GitHubClient;
let root: string;
const noSleep = () => Promise.resolve();

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-gh-'));
  gh = await startFakeGitHub({
    reposDir: path.join(root, 'repos'),
    users: [
      { id: 1, login: 'anna', name: 'Anna Andersson' },
      { id: 2, login: 'bertil', name: 'Bertil Berg' },
    ],
    orgs: ['team'],
  });
  client = new GitHubClient({ webUrl: gh.url, apiUrl: gh.url, clientId: 'fake-client-id' });
});

after(async () => {
  await gh?.close();
  await fsp.rm(root, { recursive: true, force: true });
});

test('device flow: waits for approval, handles slow_down, returns a token', async () => {
  const code = await client.requestDeviceCode();
  assert.match(code.userCode, /^ABCD-\d+$/);
  assert.ok(code.verificationUri.endsWith('/login/device'));
  gh.slowDownOnce = true;
  let polls = 0;
  const sleep = async () => {
    polls++;
    if (polls === 3) gh.approve(code.userCode, 'anna');
  };
  const token = await client.pollForToken(code, undefined, sleep);
  assert.equal(token, 'tok-anna');
  assert.ok(polls >= 3);
  const user = await client.getUser(token);
  assert.equal(user.login, 'anna');
  assert.equal(user.name, 'Anna Andersson');
  assert.equal(noreplyEmail(user), '1+anna@users.noreply.github.com');
});

test('device flow: denied and cancelled', async () => {
  const code = await client.requestDeviceCode();
  gh.deny(code.userCode);
  await assert.rejects(client.pollForToken(code, undefined, noSleep), (e: unknown) => e instanceof GitHubError && e.code === 'denied');

  const code2 = await client.requestDeviceCode();
  const ac = new AbortController();
  const p = client.pollForToken(code2, ac.signal);
  ac.abort(new Error('cancelled'));
  await assert.rejects(p, /cancelled/);
});

test('unknown client ID is reported as not configured', async () => {
  const bad = new GitHubClient({ webUrl: gh.url, apiUrl: gh.url, clientId: 'wrong' });
  await assert.rejects(bad.requestDeviceCode(), (e: unknown) => e instanceof GitHubError && e.code === 'notConfigured');
  const empty = new GitHubClient({ webUrl: gh.url, apiUrl: gh.url, clientId: '' });
  await assert.rejects(empty.requestDeviceCode(), (e: unknown) => e instanceof GitHubError && e.code === 'notConfigured');
});

test('bad token is reported as unauthorized', async () => {
  await assert.rejects(client.getUser('nope'), (e: unknown) => e instanceof GitHubError && e.code === 'unauthorized');
});

test('create and list private repositories, personal and in an organization', async () => {
  const r = await client.createRepo('tok-anna', null, 'cad-vault', 'CAD files');
  assert.equal(r.fullName, 'anna/cad-vault');
  assert.equal(r.private, true);
  assert.ok(fs.existsSync(path.join(root, 'repos', 'anna', 'cad-vault.git', 'HEAD')));
  await assert.rejects(client.createRepo('tok-anna', null, 'cad-vault', ''), (e: unknown) => e instanceof GitHubError && e.code === 'nameTaken');

  const o = await client.createRepo('tok-anna', 'team', 'car-2027', '');
  assert.equal(o.fullName, 'team/car-2027');
  const list = await client.listRepos('tok-bertil');
  assert.deepEqual(list.map((x) => x.fullName).sort(), ['anna/cad-vault', 'team/car-2027']);
  assert.deepEqual((await client.listOrgs('tok-anna')).map((x) => x.login), ['team']);
  assert.equal(await client.getDisplayName('tok-anna', 'bertil'), 'Bertil Berg');
  assert.equal(await client.getDisplayName('tok-anna', 'nobody'), 'nobody');
});

test('repository name validation', () => {
  assert.ok(isValidRepoName('cad-vault_2027.v1'));
  assert.ok(!isValidRepoName('with space'));
  assert.ok(!isValidRepoName('åäö'));
  assert.ok(!isValidRepoName(''));
  assert.ok(!isValidRepoName('..'));
});

test('team: invite, list, withdraw and remove; protect released revisions', async () => {
  await client.createRepo('tok-anna', null, 'team-vault', '');
  let team = await client.team('tok-anna', 'anna', 'team-vault');
  assert.equal(team.isAdmin, true);
  assert.deepEqual(team.members, [{ login: 'anna', role: 'admin' }]);
  assert.equal(team.revisionsProtected, false);

  assert.equal(await client.invite('tok-anna', 'anna', 'team-vault', 'bertil', 'read'), 'invited');
  team = await client.team('tok-anna', 'anna', 'team-vault');
  assert.deepEqual(team.invitations.map((i) => [i.login, i.role]), [['bertil', 'read']]);
  await assert.rejects(client.invite('tok-anna', 'anna', 'team-vault', 'nobody', 'write'), (e: unknown) => e instanceof GitHubError && e.code === 'notFound');
  assert.equal(await client.invite('tok-anna', 'anna', 'team-vault', 'anna', 'write'), 'member', 'the owner already has access');
  await client.cancelInvitation('tok-anna', 'anna', 'team-vault', team.invitations[0].id);
  assert.deepEqual((await client.team('tok-anna', 'anna', 'team-vault')).invitations, []);

  // Someone without admin rights sees the members but cannot change anything.
  const asBertil = await client.team('tok-bertil', 'anna', 'team-vault');
  assert.equal(asBertil.isAdmin, false);
  assert.equal(asBertil.revisionsProtected, null);

  await client.protectRevisions('tok-anna', 'anna', 'team-vault');
  await client.protectRevisions('tok-anna', 'anna', 'team-vault'); // a second time changes nothing
  team = await client.team('tok-anna', 'anna', 'team-vault');
  assert.equal(team.revisionsProtected, true);

  // A private repository on GitHub Free has no rulesets.
  gh.rulesetsNeedPlan = true;
  try {
    await client.createRepo('tok-anna', null, 'free-vault', '');
    const free = await client.team('tok-anna', 'anna', 'free-vault');
    assert.equal(free.revisionsProtected, null);
    assert.equal(free.planRequired, true);
    await assert.rejects(client.protectRevisions('tok-anna', 'anna', 'free-vault'), (e: unknown) => e instanceof GitHubError && e.code === 'planRequired');
  } finally {
    gh.rulesetsNeedPlan = false;
  }
});
