import { test } from 'node:test';
import assert from 'node:assert/strict';
import { en } from '../src/i18n/en.ts';
import { sv } from '../src/i18n/sv.ts';
import { t, detectLanguage } from '../src/i18n/index.ts';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('Swedish has exactly the same keys as English', () => {
  assert.deepEqual(Object.keys(sv).sort(), Object.keys(en).sort());
});

test('every translation uses the same placeholders as English', () => {
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    assert.deepEqual(placeholders(sv[key]), placeholders(en[key]), key);
  }
});

test('t() fills in placeholders', () => {
  assert.equal(t('en', 'state.lockedByOther', { owner: 'anna' }), 'Checked out by anna');
  assert.equal(t('sv', 'state.lockedByOther', { owner: 'anna' }), 'Utcheckad av anna');
});

test('language is detected from the system locale', () => {
  assert.equal(detectLanguage('sv-SE'), 'sv');
  assert.equal(detectLanguage('sv'), 'sv');
  assert.equal(detectLanguage('en-US'), 'en');
  assert.equal(detectLanguage('de-DE'), 'en');
  assert.equal(detectLanguage(undefined), 'en');
});
