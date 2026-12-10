import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseOnlyGroups, nameProblems } from '../src/core/names.ts';

test('file names that cause trouble on Windows or for SolidWorks', () => {
  assert.deepEqual(nameProblems('Parts/Skal .SLDPRT'), ['spaceBeforeDot']);
  assert.deepEqual(nameProblems('Parts /a.SLDPRT'), ['spaceAtEnd']);
  assert.deepEqual(nameProblems('Parts/a.SLDPRT.'), ['spaceAtEnd']);
  assert.deepEqual(nameProblems('Parts/50% <b>.SLDPRT'), ['badChar']);
  assert.deepEqual(nameProblems('Parts/con.SLDPRT'), ['reserved']);
  assert.deepEqual(nameProblems(`${'a'.repeat(150)}/${'b'.repeat(60)}.SLDPRT`), ['longPath']);
  assert.deepEqual(nameProblems('Parts/rear bracket ÅÄÖ.sldprt'), []);
  assert.deepEqual(nameProblems('Parts/v1.2 shaft.SLDPRT'), []);
  assert.deepEqual(caseOnlyGroups(['A/x.SLDPRT', 'a/X.sldprt', 'A/y.SLDPRT']), [['A/x.SLDPRT', 'a/X.sldprt']]);
});
