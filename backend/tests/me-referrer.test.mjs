import assert from 'node:assert/strict';
import test from 'node:test';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';
import { addr } from './helpers/v175-rpc.mjs';
import { privateClient } from '../../packages/pulse/transactions/client.js';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';

const parent = addr('8');
const friendly = formatTonAddress(0, parseTonAddress(parent).hash, { bounceable: false });
const masked = friendly.slice(0, 4) + '...' + friendly.slice(-4);
const parentTelegram = '987654321234';

async function login(t, api, surface) {
  const origin = surface === 'web' ? 'https://a9.lat' : 'https://app.a9.lat';
  const client = privateClient({ surface, origin, request: api.transport(origin) });
  t.after(() => client.clear());
  await client.login(api.connect(origin));
  return client;
}

async function check(client, hasReferrer, code, mask) {
  const me = await client.get('/api/me');
  assert.equal(me.hasReferrer, hasReferrer);
  assert.equal(me.referrerCode, code);
  assert.equal(me.referrerWalletMasked, mask);
  assert.ok(!Object.hasOwn(me, 'referrerId'));
  for (const sensitive of [parent, friendly, parentTelegram]) assert.ok(!JSON.stringify(me).includes(sensitive));
  return me;
}

test('Web and Mini report the same first referrer without exposing parent identity', async t => {
  const api = await isolatedCheckout(t);
  const web = await login(t, api, 'web');
  const mini = await login(t, api, 'mini');
  const before = await check(web, false, null, null);
  await check(mini, false, null, null);
  const now = Math.floor(Date.now() / 1000);
  const sessions = new WalletSessions(api.DB);
  const code = await sessions.referralCode({ walletKey: parent, walletAddress: parent }, '-239', now);
  await new D1IdentityStore({ db: api.DB }).linkTelegramRecipient(parentTelegram, parent, now);
  await mini.post('/api/referral/attribution', { ref: code });
  for (const client of [web, mini, web]) {
    const me = await check(client, true, code, masked);
    assert.equal(me.referralCode, before.referralCode);
    assert.equal(me.telegramSessionAuthenticated, client === mini);
  }
  assert.equal(await new D1SocialStore({ db: api.DB }).getReferrer(api.wallet), parent);
});

for (const kind of ['wallet', 'legacy-linked', 'legacy-unresolved']) {
  test('/api/me reads ' + kind + ' attribution without minting a code or exposing a Telegram ID', async t => {
    const api = await isolatedCheckout(t);
    const web = await login(t, api, 'web');
    const social = new D1SocialStore({ db: api.DB });
    const now = Math.floor(Date.now() / 1000);
    if (kind === 'legacy-linked') {
      await new D1IdentityStore({ db: api.DB }).linkTelegramRecipient(parentTelegram, parent, now);
    }
    await social.bindReferral(api.wallet, kind === 'wallet' ? friendly : parentTelegram, now);
    const current = await social.getReferrer(api.wallet);
    const sessions = new WalletSessions(api.DB);
    // An existing code on a different network must never be returned or replaced.
    await sessions.referralCode({ walletKey: parent, walletAddress: parent }, '-3', now);
    for (let i = 0; i < 2; i++) {
      const me = await check(web, true, null, kind === 'legacy-unresolved' ? null : masked);
      assert.equal(me.telegramUserId, null);
    }
    assert.equal(await sessions.readReferralCode({ walletKey: parent }, '-239'), null);
    assert.equal(await social.getReferrer(api.wallet), current);
  });
}
