#!/usr/bin/env node
// 灰度白名单（A9_PILOT_ALLOWLIST_WALLETS）解析、鉴权与部署校验的回归测试。
// 覆盖：合法命中、地址别名、尾随逗号与空白、空列表、未授权钱包、非空非法条目。
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore } from '../src/auth.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { validateDeployEnv } from '../src/cf-worker.mjs';
import { parsePilotAllowlist, pilotDecision, validatePilotAllowlistConfig } from '../src/pilot-allowlist.mjs';
import { formatTonAddress, normalizeTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import { makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN, TEST_BOT_TOKEN } from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const HOT = '0:' + '11'.repeat(32);
const RAW = '0:' + 'ab'.repeat(32);
const OTHER = '0:' + 'cd'.repeat(32);

function friendly(raw, { bounceable = true, testOnly = false } = {}) {
  const parsed = parseTonAddress(raw);
  return formatTonAddress(parsed.workchain, parsed.hash, { bounceable, testOnly });
}

await test('parser keeps valid entries and normalises every supported spelling', () => {
  const bounce = friendly(RAW);
  const nonBounce = friendly(RAW, { bounceable: false });
  const testOnly = friendly(RAW, { testOnly: true });
  const { keys, invalid, entries } = parsePilotAllowlist(`${bounce}, ${nonBounce} ,${testOnly},${RAW},`);
  assert.equal(entries.length, 4);
  assert.equal(invalid.length, 0);
  assert.equal(keys.size, 1, 'all four spellings collapse to one raw key');
  assert.ok(keys.has(RAW));
});

await test('trailing commas, repeated separators, blanks and newlines are ignored', () => {
  const raw = `${RAW}, ,,\n,  `;
  const { keys, invalid } = parsePilotAllowlist(raw);
  assert.equal(invalid.length, 0);
  assert.equal(keys.size, 1);
});

await test('empty configuration is valid but allows nobody', () => {
  for (const value of ['', '   ', ',,,', undefined, null]) {
    const decision = pilotDecision({ A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: value }, RAW);
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, 'allowlist_empty');
    assert.equal(validatePilotAllowlistConfig({ A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: value }).ok, true);
  }
});

await test('allowlisted wallet passes through any spelling, others are denied', () => {
  const env = { A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: `${friendly(RAW)},` };
  assert.equal(pilotDecision(env, RAW).allowed, true);
  assert.equal(pilotDecision(env, friendly(RAW, { bounceable: false })).allowed, true);
  assert.equal(pilotDecision(env, OTHER).reason, 'wallet_not_allowlisted');
  assert.equal(pilotDecision(env, '').allowed, false);
});

await test('public mode ignores the allowlist, unknown/invalid modes fail closed', () => {
  assert.equal(pilotDecision({ A9_PILOT_MODE: 'public' }, OTHER).allowed, true);
  for (const mode of [undefined, '', 'invalid', 'ALLOWLIST_typo']) {
    assert.equal(pilotDecision({ A9_PILOT_MODE: mode, A9_PILOT_ALLOWLIST_WALLETS: RAW }, RAW).allowed, false);
  }
  // 大小写与空白不应改变 allowlist 语义
  assert.equal(pilotDecision({ A9_PILOT_MODE: ' ALLOWLIST ', A9_PILOT_ALLOWLIST_WALLETS: RAW }, RAW).allowed, true);
});

await test('one unparseable entry fails the whole allowlist closed', () => {
  const env = { A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: `${RAW},broken-entry,` };
  assert.equal(pilotDecision(env, RAW).reason, 'allowlist_invalid');
  const config = validatePilotAllowlistConfig(env);
  assert.equal(config.ok, false);
  assert.equal(config.code, 'PILOT_ALLOWLIST_INVALID');
  assert.deepEqual(config.invalid, [2]);
  // 错误信息不得回显地址内容
  assert.equal(config.message.includes('broken-entry'), false);
  assert.equal(config.message.includes(RAW), false);
});

await test('deploy validation rejects invalid entries and accepts an empty list', () => {
  const base = { A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet' };
  const invalid = validateDeployEnv({ ...base, A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: `${RAW},oops` });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'PILOT_ALLOWLIST_INVALID');
  assert.equal(invalid.missing[0].includes('oops'), false);

  const empty = validatePilotAllowlistConfig({ A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: '' });
  assert.equal(empty.ok, true);
  assert.equal(validateDeployEnv({ A9_PILOT_MODE: 'public' }).ok, true);
});

// ---- router level: the same allowlist gates a real write path ----
async function buildRouter(env) {
  const identityStore = new MemoryIdentityStore();
  const presaleEngine = new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const route = createApiRouter({
    env,
    stateStore: {
      getTiming: () => ({ observationSeconds: 86400 }),
      getProtocolState: () => ({ currentRoundId: 1, successCount: 0 }),
      listRounds: () => [],
      getRound: () => null,
    },
    identityStore,
    presaleEngine,
  });
  return { route };
}

const BASE_ENV = {
  A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet',
};

await test('router: trailing comma and padded whitespace keep the wallet allowed', async () => {
  const account = await makeV4R2Wallet();
  const friendlyAddress = friendly(account.address);
  for (const list of [`${friendlyAddress},`, `  ${friendlyAddress}  ,  ,`, `${account.address},\n`]) {
    const env = { ...BASE_ENV, A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: list };
    const { route } = await buildRouter(env);
    const headers = await proveWalletSession(route, account);
    const res = await route({ method: 'POST', pathname: '/api/presale/intent', headers, body: { skuId: 'chest_silver' }, nowSec: 1000 });
    assert.equal(res.status, 200, `allowlist "${list}" should allow the wallet: ${JSON.stringify(res.body)}`);
    assert.equal(normalizeTonAddress(res.body.data.walletAddress), account.address);
  }
});

await test('router: a different wallet and an invalid entry both stay denied', async () => {
  const account = await makeV4R2Wallet();

  const listedOther = await buildRouter({ ...BASE_ENV, A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: OTHER });
  const headers = await proveWalletSession(listedOther.route, account);
  const denied = await listedOther.route({ method: 'POST', pathname: '/api/presale/intent', headers, body: { skuId: 'chest_silver' }, nowSec: 1000 });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'PILOT_ACCESS_DENIED');

  const broken = await buildRouter({ ...BASE_ENV, A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: `${account.address},nope` });
  const brokenHeaders = await proveWalletSession(broken.route, account);
  const brokenRes = await broken.route({ method: 'POST', pathname: '/api/presale/intent', headers: brokenHeaders, body: { skuId: 'chest_silver' }, nowSec: 1000 });
  assert.equal(brokenRes.status, 403);
  assert.equal(brokenRes.body.error.code, 'PILOT_ACCESS_DENIED');
  // 错误信息不得泄露名单内容
  assert.equal(JSON.stringify(brokenRes.body).includes('nope'), false);
});

console.log(`\n${passed} tests passed`);
