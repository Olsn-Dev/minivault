// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/core/redact.ts';

test('tokens, secrets and passwords are hidden in shared text', () => {
  const secrets = [
    'ghp_' + 'a'.repeat(36),
    'gho_' + 'B1'.repeat(10),
    'ghu_' + 'x'.repeat(20),
    'github_pat_' + 'Ab3_'.repeat(10),
    'ya29.' + 'a0Ad-x_'.repeat(8),
    '1//0' + 'gXyz-'.repeat(8),
    'GOCSPX-' + 'abc_DEF-123',
    'tok-anna',
  ];
  for (const s of secrets) {
    const out = redact(`error: request failed with ${s} (retry)`);
    assert.ok(!out.includes(s), `${s} is visible in: ${out}`);
    assert.ok(out.includes('[hidden]'));
  }
  assert.equal(redact('Authorization: Bearer abc.def'), 'Authorization: Bearer [hidden]');
  assert.equal(redact('{"refresh_token":"r-123","x":1}'), '{"refresh_token":"[hidden]","x":1}');
  assert.equal(redact('password=hunter2&user=a'), 'password=[hidden]&user=a');
  assert.equal(redact('https://x-access-token:abc@github.com/o/r.git'), 'https://[hidden]@github.com/o/r.git');
});

test('ordinary text is left alone', () => {
  const text = 'MiniVault 1.2.1\nVault: anna/bil-2027-cad, storage: GitHub LFS\nFiles checked out by me: 2\nNo errors since MiniVault started.';
  assert.equal(redact(text), text);
});
