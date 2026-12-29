import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seal, sealKey, unseal } from '../src/seal.mjs';
import { alignAccess, diff, withoutAccess } from '../src/status.mjs';

const key = sealKey('secret');
const v = (version, state) => ({ version, build: '1', ...(state ? { state } : {}) });
const full = { group: 'external', live: v('1.0'), pending: v('1.1', 'IN_REVIEW'), testflight: null };

test('seal : aller-retour, stable, longueur constante, lié à la clé et à l\'app', () => {
  const s = seal(key, 'ext:1', full);
  assert.deepEqual(unseal(key, 'ext:1', s), full);
  assert.equal(seal(key, 'ext:1', full), s);
  assert.equal(seal(key, 'ext:1', { ...full, pending: null }).length, s.length);
  assert.equal(unseal(key, 'ext:2', s), null);
  assert.equal(unseal(sealKey('autre'), 'ext:1', s), null);
  assert.equal(unseal(key, 'ext:1', 'abîmé'), null);
});

test('accès gagné ou perdu : pas de message, sauf nouvelle version en ligne', () => {
  const limited = { group: 'external', live: v('1.0'), pending: null };
  assert.deepEqual(diff(alignAccess({ a: limited }, { a: full }), { a: full }), []);
  assert.deepEqual(diff(alignAccess({ a: full }, { a: limited }), { a: limited }), []);
  const updated = { ...full, live: v('1.0.1') };
  assert.equal(diff(alignAccess({ a: limited }, { a: updated }), { a: updated }).length, 1);
});

test('clé illisible : détails gardés une heure, puis version en ligne seule', () => {
  const t0 = Date.parse('2026-12-29T10:00:00Z');
  const first = withoutAccess(full, v('1.0'), t0);
  assert.deepEqual(first.pending, full.pending);
  const later = withoutAccess(first, v('1.0'), t0 + 30 * 60_000);
  assert.equal(later.failingSince, first.failingSince);
  assert.deepEqual(withoutAccess(later, v('1.0'), t0 + 61 * 60_000), { live: v('1.0'), pending: null });
  // La version en cours est sortie pendant la panne.
  assert.equal(withoutAccess(full, v('1.1'), t0).pending, null);
});
