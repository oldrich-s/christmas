'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { serial } = require('./control');
const sha = text => createHash('sha256').update(text).digest('hex');
const quote = text => `"${text.replace(/["\\]/g, '\\$&')}"`;

function parseChallenge(header) {
  if (!/^Digest\s/i.test(header ?? '')) throw new Error('Shelly nenabídl ověření Digest.');
  const fields = {};
  for (const [, name, quoted, bare] of header.matchAll(/(\w+)\s*=\s*(?:"([^"\r\n]*)"|([^\s,]+))/g)) {
    fields[name.toLowerCase()] = quoted ?? bare;
  }
  if (!fields.realm || !fields.nonce || fields.algorithm?.toUpperCase() !== 'SHA-256' ||
      !fields.qop?.split(',').some(item => item.trim() === 'auth')) {
    throw new Error('Shelly nenabídl podporované ověření Digest SHA-256.');
  }
  return { ...fields, nc: 0, cnonce: randomBytes(16).toString('hex') };
}

function digest(challenge, password) {
  const { realm, nonce, cnonce } = challenge;
  const nc = (++challenge.nc).toString(16).padStart(8, '0');
  const response = sha(`${sha(`admin:${realm}:${password}`)}:${nonce}:${nc}:${cnonce}:auth:${sha('POST:/rpc')}`);
  return `Digest username="admin", realm=${quote(realm)}, nonce=${quote(nonce)}, uri="/rpc", algorithm=SHA-256, qop=auth, nc=${nc}, cnonce=${quote(cnonce)}, response=${quote(response)}`;
}

function createRpc(origin, password, request = fetch) {
  let endpoint;
  if (origin) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw new Error('shellyUrl musí být pouze lokální adresa zásuvky.');
    endpoint = new URL('/rpc', url);
  }
  const lock = serial();
  let challenge, id = 0, authRetryAt = 0;
  return (method, params = {}) => lock(async () => {
    if (!endpoint) throw new Error('V nastavení doplňte lokální adresu zásuvky Shelly.');
    if (Date.now() < authRetryAt) throw new Error('Ověření Shelly selhalo. Zkontrolujte heslo a chvíli počkejte.');
    const body = JSON.stringify({ id: ++id, src: 'vanoce-pi', method, params });
    async function send() {
      const headers = { 'Content-Type': 'application/json' };
      if (challenge) headers.Authorization = digest(challenge, password);
      try {
        return await request(endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(2300) });
      } catch { throw new Error('Zásuvka Shelly není dostupná na nastavené adrese.'); }
    }
    let res = await send();
    if (res.status === 401) {
      const header = res.headers.get('www-authenticate');
      await res.body?.cancel();
      if (!password) throw new Error('Zásuvka vyžaduje heslo Shelly.');
      challenge = parseChallenge(header);
      res = await send();
    }
    if (res.status === 401 || res.status === 429) {
      challenge = undefined;
      authRetryAt = Date.now() + 60_000;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(res.status === 401 ? 'Heslo Shelly nebylo přijato.' : `Shelly vrátil HTTP ${res.status}.`);
    }
    const data = await res.json().catch(() => { throw new Error('Shelly nevrátil JSON odpověď.'); });
    if (data?.error || !Object.hasOwn(data ?? {}, 'result') || data.id !== id) {
      throw new Error(`Shelly nepotvrdil ${method}${data?.error?.code !== undefined ? ` (kód ${Number(data.error.code)})` : ''}.`);
    }
    return data.result;
  });
}

module.exports = { createRpc };
