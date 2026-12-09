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

test('short network hiccups when locking are recognised as worth a new try', async () => {
  const { isTransientError, looksLikeNetworkError } = await import('../src/core/git.ts');
  const refused =
    'Locking 16100-2z_03.SLDPRT failed: Post "https://github.com/o/r.git/info/lfs/locks": http2: Transport: cannot retry err [stream error: stream ID 1; REFUSED_STREAM; received from peer] after Request.Body was written; define Request.GetBody to avoid this error';
  assert.equal(isTransientError(refused), true);
  assert.equal(looksLikeNetworkError(refused), true);
  assert.equal(isTransientError('Locking a.sldprt failed: Post "http://127.0.0.1/locks": EOF'), true);
  assert.equal(isTransientError('Locking a.sldprt failed: Lock exists'), false);
  assert.equal(isTransientError('Unable to unlock: lock is owned by someone else'), false);
});
