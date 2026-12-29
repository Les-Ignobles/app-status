import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getWithRetry } from '../src/http.mjs';

const URL_ = 'https://example.test/v1/apps';
/** Faux fetch : joue les étapes dans l'ordre (statut HTTP ou erreur). */
function fake(...steps) {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const step = steps[calls.length];
    calls.push(options.headers);
    if (step instanceof Error) throw step;
    return new Response('{}', { status: step });
  };
  return { calls, fetchImpl, delays: [0, 0, 0] };
}

test('401 passager : réessaie avec un jeton neuf, puis réussit', async () => {
  const f = fake(401, 200);
  let n = 0;
  const res = await getWithRetry(URL_, { ...f, headers: () => ({ Authorization: `t${++n}` }) });
  assert.equal(res.status, 200);
  assert.deepEqual(f.calls, [{ Authorization: 't1' }, { Authorization: 't2' }]);
});

test('erreur réseau et 5xx : réessaie', async () => {
  const f = fake(new TypeError('fetch failed'), 503, 200);
  assert.equal((await getWithRetry(URL_, f)).status, 200);
  assert.equal(f.calls.length, 3);
});

test('401 permanent : rend l\'erreur après la dernière tentative', async () => {
  const f = fake(401, 401, 401, 401);
  const res = await getWithRetry(URL_, f);
  assert.equal(res.status, 401);
  assert.equal(await res.text(), '{}');
  assert.equal(f.calls.length, 4);
});

test('erreur réseau permanente : levée ; 404 : pas de nouvelle tentative', async () => {
  const down = new TypeError('fetch failed');
  await assert.rejects(getWithRetry(URL_, fake(down, down, down, down)), down);
  const f = fake(404);
  assert.equal((await getWithRetry(URL_, f)).status, 404);
  assert.equal(f.calls.length, 1);
});
