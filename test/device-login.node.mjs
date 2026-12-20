import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceLogin, DEVICE_GRANT } from '../src/cli/index.js';

const issuer = 'https://coinpay.example';
const fixture = (responses) => {
  let clock = 0;
  const calls = [], waits = [], prompts = [], saved = [];
  return { calls, waits, prompts, saved, options: {
    issuer, clientId: 'example-cli', scope: 'openid profile email',
    deviceAuthorizationEndpoint: issuer + '/api/oauth/device_authorization',
    tokenEndpoint: issuer + '/api/oauth/token',
    revocationEndpoint: issuer + '/api/oauth/revoke',
    prompt: p => prompts.push(p), store: { save: t => saved.push(t) },
    now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; },
    fetch: async (url, init) => {
      calls.push({ url, body: Object.fromEntries(new URLSearchParams(init.body)), redirect: init.redirect });
      const [status, body] = responses.shift();
      return new Response(JSON.stringify(body), {status});
    },
  }};
};
const start = [200, {device_code: 'private-device-secret', user_code: 'ABCD-EFGH',
  verification_uri: issuer + '/oauth/device', expires_in: 60, interval: 5}];

test('pending, slowdown, success; no secret in the approval prompt', async () => {
  const f = fixture([start, [400, {error:'authorization_pending'}],
    [400, {error:'slow_down'}], [200, {access_token:'secret', refresh_token:'refresh',
      token_type:'Bearer', expires_in:3600}]]);
  const result = await deviceLogin(f.options);
  assert.deepEqual(f.waits, [5000,5000,10000]);
  assert.deepEqual(f.prompts, [{userCode:'ABCD-EFGH', verificationUri:issuer+'/oauth/device', expiresIn:60}]);
  assert.equal(f.calls[1].body.grant_type, DEVICE_GRANT);
  assert.equal(f.calls[1].body.device_code, 'private-device-secret');
  assert.equal(f.calls[0].redirect, 'error');
  assert.equal(f.saved.length, 1);
  assert.equal(result.expires_at, 3620000);
});
test('denial and expiry never persist tokens', async () => {
  for (const code of ['access_denied', 'expired_token']) {
    const f = fixture([start, [400, {error:code}]]);
    await assert.rejects(deviceLogin(f.options), {code});
    assert.deepEqual(f.saved, []);
  }
});
test('refuses endpoints on unrelated origins before sending anything', async () => {
  const f = fixture([start]);
  await assert.rejects(deviceLogin({...f.options, tokenEndpoint:'https://other.example/token'}), /trusted HTTPS issuer/);
  assert.equal(f.calls.length, 0);
});
test('expired local deadline does not poll and cancellation never saves', async () => {
  const f = fixture([[200, {...start[1], expires_in:4}]]);
  await assert.rejects(deviceLogin(f.options), {code:'expired_token'});
  assert.equal(f.calls.length, 1);
  const g = fixture([start]);
  const controller = new AbortController();
  await assert.rejects(deviceLogin({...g.options, signal:controller.signal, prompt:() => controller.abort()}), {name:'AbortError'});
  assert.equal(g.calls.length, 1);
  assert.deepEqual(g.saved, []);
});
