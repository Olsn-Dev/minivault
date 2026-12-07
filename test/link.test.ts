import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLink, parseLink } from '../src/shared/link.ts';

test('file links survive spaces, plus signs and folders, and odd links are refused', () => {
  const l = { owner: 'acme', repo: 'cad-files', file: 'Gear box/Del 1 + 2.sldprt' };
  assert.deepEqual(parseLink(makeLink(l)), l);
  assert.equal(parseLink('https://example.com/?vault=a/b&file=x'), null);
  assert.equal(parseLink('minivault://open?vault=a&file=x'), null);
  assert.equal(parseLink('minivault://open?vault=a/b'), null);
  assert.equal(parseLink('minivault://open?vault=a b/c&file=x'), null);
  assert.equal(parseLink('not a link'), null);
});
