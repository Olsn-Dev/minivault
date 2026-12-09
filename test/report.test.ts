import test from 'node:test';
import assert from 'node:assert/strict';
import { issueUrl, osLabel, scrub } from '../src/core/report.ts';

test('the operating system is named as in the bug report form', () => {
  assert.equal(osLabel('win32', '10.0.22631'), 'Windows 11');
  assert.equal(osLabel('win32', '10.0.19045'), 'Windows 10');
  assert.equal(osLabel('darwin', '25.0.0'), 'macOS (Apple silicon)');
});

test('a bug report link has the version, the system and the error, without private details', () => {
  const url = new URL(
    issueUrl({
      kind: 'bug',
      version: '1.2.2',
      platform: 'win32',
      release: '10.0.26100',
      error: 'Could not check out C:\\Users\\Anna Berg\\Vaults\\acme-cad\\a.sldprt: https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/acme-cad.git failed',
      hide: ['acme', 'acme-cad'],
    }),
  );
  assert.equal(url.origin + url.pathname, 'https://github.com/Olsn-Dev/minivault/issues/new');
  const q = url.searchParams;
  assert.equal(q.get('template'), 'bug_report.yml');
  assert.equal(q.get('version'), '1.2.2');
  assert.equal(q.get('os'), 'Windows 11');
  const log = q.get('log') ?? '';
  assert.match(log, /^Could not check out/);
  for (const secret of ['Anna Berg', 'acme', 'ghp_']) assert.equal(log.includes(secret), false, `${secret} leaked: ${log}`);
  assert.ok(q.get('title')?.startsWith('Error: '));
});

test('an idea link only opens the feature request form', () => {
  const q = new URL(issueUrl({ kind: 'idea', version: '1.2.2', platform: 'darwin', release: '25.0.0' })).searchParams;
  assert.equal(q.get('template'), 'feature_request.yml');
  assert.equal(q.get('version'), null);
});

test('home folders are hidden on every system', () => {
  assert.equal(scrub('/Users/olsen/Desktop/x and /home/bo/y'), '~/Desktop/x and ~/y');
});
