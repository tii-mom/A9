import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { createSqliteD1, FRESH_SCHEMA, makeV5R1Wallet, signTonProof } from './helpers/test-env.mjs';

test('embedded frontend completes wallet proof, reads its account and revokes its session', async () => {
  const origin = 'https://app.a9.lat';
  let now = Math.floor(Date.now() / 1000);
  const db = createSqliteD1(FRESH_SCHEMA);
  const cards = new D1QuestCardEngine({ db });
  const route = createApiRouter({
    env: { A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: origin, A9_PILOT_MODE: 'public' },
    identityStore: new D1IdentityStore({ db }),
    socialStore: new D1SocialStore({ db }),
    questCardEngine: cards,
    chestEngine: new D1ChestEngine({ db, questCardEngine: cards }),
  });
  const storage = { getItem: () => null, setItem() { throw new Error('unexpected persisted credential'); }, removeItem() {} };
  globalThis.localStorage = storage;
  globalThis.sessionStorage = storage;
  globalThis.window = { self: {}, top: {}, location: new URL(`${origin}/?mode=live`),
    __A9_CONFIG__: { network: 'testnet' }, matchMedia: () => ({ matches: false }) };
  globalThis.document = { documentElement: { dataset: {} }, querySelector: () => null, getElementById: () => null, addEventListener() {} };
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url, origin);
    const result = await route({ method: options.method, pathname: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams), body: options.body ? JSON.parse(options.body) : {},
      headers: { ...options.headers, origin }, nowSec: now });
    requests.push({ path: parsed.pathname, headers: options.headers, cookies: result.cookies || [] });
    return { status: result.status, json: async () => result.body };
  };
  const { requestTonProofPayload, submitTonProof, setWalletSession, fetchMe, logoutWalletSession } = await import('../../a9-mini-app/js/data.js');
  const wallet = await makeV5R1Wallet();
  const challenge = await requestTonProofPayload();
  const proof = await signTonProof(wallet, { payload: challenge.payload, domain: 'app.a9.lat', timestamp: now });
  const session = await submitTonProof({ address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof });
  setWalletSession(session);
  assert.equal((await fetchMe()).walletKey, wallet.address);
  assert.match(requests.at(-1).headers.authorization, /^Bearer [a-f0-9]{64}$/);
  await logoutWalletSession();
  assert.equal(await fetchMe(), null);
  assert.ok(requests.every((request) => request.cookies.length === 0));
  const reconnect = async () => {
    const next = await requestTonProofPayload();
    const signed = await signTonProof(wallet, { payload: next.payload, domain: 'app.a9.lat', timestamp: now });
    const renewed = await submitTonProof({ address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof: signed });
    setWalletSession(renewed);
  };
  await reconnect();
  now += 901;
  assert.equal(await fetchMe({ fresh: true }), null);
  await reconnect();
  assert.equal((await fetchMe({ fresh: true })).walletKey, wallet.address);
});
