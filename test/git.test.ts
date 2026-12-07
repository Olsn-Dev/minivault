import test from 'node:test';
import assert from 'node:assert/strict';
import { REF_LOCK_RACE, retryRefRace } from '../src/core/git.ts';

test('a fetch that only lost a ref-lock race with another fetch is run again', async () => {
  const lost = "error: cannot lock ref 'refs/remotes/origin/minivault-notes': is at 1255eb1 but expected a977daa\n ! a977daa..1255eb1  minivault-notes -> origin/minivault-notes  (unable to update local ref)";
  assert.match(lost, REF_LOCK_RACE);
  assert.doesNotMatch('fatal: unable to access: Could not resolve host: github.com', REF_LOCK_RACE);
  let calls = 0;
  const r = await retryRefRace(async () => (++calls < 2 ? { exitCode: 1, stdout: '', stderr: lost } : { exitCode: 0, stdout: '', stderr: '' }));
  assert.equal(r.exitCode, 0);
  assert.equal(calls, 2);
  // Other failures are returned at once.
  calls = 0;
  const other = await retryRefRace(async () => (++calls, { exitCode: 128, stdout: '', stderr: 'fatal: no network' }));
  assert.equal(other.exitCode, 128);
  assert.equal(calls, 1);
});
