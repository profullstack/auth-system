/** RFC 8628 public-client device authorization, shared by Profullstack CLIs. */
import { setTimeout as delay } from 'node:timers/promises';

export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

function endpoint(value, issuer) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== issuer.origin || url.username || url.password || url.hash) {
    throw new Error('device authorization endpoint is not on the trusted HTTPS issuer');
  }
  return url.toString();
}

function error(code) {
  return Object.assign(new Error(code.replace(/_/g, ' ')), { code });
}

async function request(fetchImpl, url, body, signal) {
  const res = await fetchImpl(url, {
    method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/**
 * Initiate and poll a device grant against an explicitly trusted issuer.
 * The caller provides its registered public client and endpoint metadata.
 * Display only the verification URI and user code; never print device or token secrets.
 * A denied, expired, malformed or canceled grant never writes a token store.
 */
export async function deviceLogin({
  issuer, clientId, scope, deviceAuthorizationEndpoint, tokenEndpoint,
  revocationEndpoint, store, prompt, signal, fetch: fetchImpl = fetch,
  sleep = (ms, sig) => delay(ms, undefined, { signal: sig }), now = Date.now,
}) {
  const base = new URL(issuer);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
      !clientId || typeof prompt !== 'function') {
    throw new Error('a trusted HTTPS issuer, client ID and approval prompt are required');
  }
  const startUrl = endpoint(deviceAuthorizationEndpoint, base);
  const tokenUrl = endpoint(tokenEndpoint, base);
  const revokeUrl = revocationEndpoint ? endpoint(revocationEndpoint, base) : undefined;
  signal?.throwIfAborted();
  const started = await request(fetchImpl, startUrl, {
    client_id: clientId, ...(scope ? { scope } : {}),
  }, signal);
  const grant = started.data;
  if (started.status !== 200) throw error('device_authorization_failed');
  if (typeof grant.device_code !== 'string' || !grant.device_code ||
      typeof grant.user_code !== 'string' || !grant.user_code ||
      typeof grant.verification_uri !== 'string' ||
      !Number.isFinite(grant.expires_in) || grant.expires_in <= 0 ||
      grant.expires_in > 3600 ||
      (grant.interval !== undefined && (!Number.isFinite(grant.interval) || grant.interval < 1))) {
    throw error('invalid_device_response');
  }
  const verificationUri = endpoint(grant.verification_uri, base);
  let interval = grant.interval ?? 5;
  const deadline = now() + grant.expires_in * 1000;
  signal?.throwIfAborted();
  await prompt({ userCode: grant.user_code, verificationUri, expiresIn: grant.expires_in });
  while (now() < deadline) {
    const wait = interval * 1000;
    if (now() + wait >= deadline) break;
    await sleep(wait, signal);
    signal?.throwIfAborted();
    if (now() >= deadline) break;
    const { status, data } = await request(fetchImpl, tokenUrl, {
      grant_type: DEVICE_GRANT, client_id: clientId, device_code: grant.device_code,
    }, signal);
    signal?.throwIfAborted();
    if (status === 200 && typeof data.access_token === 'string' && data.access_token &&
        typeof data.token_type === 'string' && data.token_type.toLowerCase() === 'bearer') {
      if (now() >= deadline) throw error('expired_token');
      if (!Number.isFinite(data.expires_in) || data.expires_in <= 0) throw error('invalid_token_response');
      const saved = {
        issuer: base.toString().replace(/\/$/, ''), client_id: clientId,
        token_endpoint: tokenUrl, revocation_endpoint: revokeUrl,
        access_token: data.access_token, token_type: 'Bearer',
        expires_at: now() + data.expires_in * 1000,
        ...(typeof data.refresh_token === 'string' ? { refresh_token: data.refresh_token } : {}),
        ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
      };
      if (store) await store.save(saved);
      return saved;
    }
    if (status === 400 && data.error === 'authorization_pending') continue;
    if (status === 400 && data.error === 'slow_down') {
      interval += 5;
      continue;
    }
    if (status === 400 && ['access_denied', 'expired_token'].includes(data.error)) throw error(data.error);
    throw error('device_token_failed');
  }
  throw error('expired_token');
}
