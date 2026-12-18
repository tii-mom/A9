import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCandidateEnv } from '../src/cf-worker.mjs';
import { addressKey, formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import { buildV15ConfigPayload, mapV15RoundDetail } from '../src/v15-indexer.mjs';
import { buildVerifiedRoundFinalitySnapshot } from '../src/v17-finality-verifier.mjs';
import { isIsolatedFast, FAST_TIMING } from '../src/isolated-fast.mjs';
import { PROFILES } from './helpers/ops/lib/v15-core.mjs';

const master = 'kQADOkFa-DzTNOGulJOmJtqdbNpGMo5qWMhEANfkeh4_C1OT';
const controller = 'kQAzM96qmzNzSSms_V8JEviQ8OXpdDzuhW0flHzfKHT7OSHK';
const shared = 'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk';
const env = {
  DB:{}, A9_NETWORK:'testnet', A9_PROTOCOL_VERSION:'v17', A9_ENVIRONMENT:'candidate',
  A9_PUBLIC_ORIGIN:'https://drill.invalid', A9_ALLOWED_ORIGINS:'https://drill.invalid',
  A9_TON_PROOF_DOMAINS:'drill.invalid', A9_TG_BOT_HANDLE:'A9_TestnetBot',
  A9_PRESALE_HOT_WALLET_ADDRESS:'0:'+'cc'.repeat(32),
  A9_JETTON_MASTER_ADDRESS:master, A9_ROUND_CONTROLLER_ADDRESS:controller,
  A9_STAKE_SECONDS:'120', A9_EARLY_WINDOW_SECONDS:'30', A9_OBS_SECONDS:'60',
  A9_ABORT_TIMEOUT_SECONDS:'120', A9_VESTING_SECONDS:'600',
};

test('isolated deployment requires both addresses, testnet and exact timing', () => {
  assert.deepEqual(FAST_TIMING, PROFILES['testnet-fast'].timing);
  assert.equal(validateCandidateEnv(env).ok, true);
  assert.equal(validateCandidateEnv({ ...env, A9_JETTON_MASTER_ADDRESS:addressKey(master),
    A9_ROUND_CONTROLLER_ADDRESS:addressKey(controller) }).ok, true);
  for (const change of [
    { A9_JETTON_MASTER_ADDRESS:'' }, { A9_ROUND_CONTROLLER_ADDRESS:shared },
    { A9_JETTON_MASTER_ADDRESS:controller, A9_ROUND_CONTROLLER_ADDRESS:master },
    { A9_JETTON_MASTER_ADDRESS:formatTonAddress(0, parseTonAddress(master).hash) },
    { A9_NETWORK:'mainnet' }, { A9_PROTOCOL_VERSION:'v16' }, { A9_ENVIRONMENT:'' },
    { A9_STAKE_SECONDS:'121' }, { A9_EARLY_WINDOW_SECONDS:'31' }, { A9_OBS_SECONDS:'72' },
    { A9_ABORT_TIMEOUT_SECONDS:'121' }, { A9_VESTING_SECONDS:'601' },
    { A9_CANDLE_COUNT:'13' }, { A9_MIN_QUALIFIED:'7' }, { A9_ROLE_TIMELOCK_SECONDS:'61' },
  ]) assert.equal(validateCandidateEnv({ ...env, ...change }).ok, false);
});

test('600-second schedule and zero team allocation are scoped to the isolated pair', () => {
  const state = { poolRemainingRaw:'9000000000', teamPoolRemainingRaw:'0', teamCarryRaw:'0' };
  const cfg = buildV15ConfigPayload(env, state);
  assert.equal(cfg.teamRoundRaw, '0');
  assert.equal(buildV15ConfigPayload(env).teamRoundRaw, null);
  assert.equal(buildV15ConfigPayload(env, { ...state, teamCarryRaw:'1' }).teamRoundRaw, null);
  const detail = mapV15RoundDetail(1, { status:2, vestingSeconds:600 }, [], 200,
    { isolatedFast:isIsolatedFast(env) });
  for (const [model, rate, seconds] of [[cfg.unlockModel, cfg.dailyUnlockBps, cfg.vestingSeconds],
    [detail.unlock.model, detail.unlock.dailyUnlockBps, detail.unlock.vestingSeconds]]) {
    assert.deepEqual([model, rate, seconds], ['LINEAR_600S', null, 600]);
  }
  for (const old of [{ A9_NETWORK:'mainnet' }, { ...env, A9_ROUND_CONTROLLER_ADDRESS:shared,
    A9_JETTON_MASTER_ADDRESS:'kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw' }]) {
    const prior = buildV15ConfigPayload(old, state);
    assert.deepEqual([prior.unlockModel, prior.dailyUnlockBps, prior.teamRoundRaw],
      ['LINEAR_14D', 571, '120000000000000000']);
  }
});

function snapshot(changes = {}, rc = controller, eventTime) {
  const round = { stakeOpenAt:1000, stakeCloseAt:1120, earlyWindowSeconds:30, vestingSeconds:600,
    status:2, settledAt:1180, totalStakeRaw:'0', rewardBudgetRaw:'0', qualifiedCandles:8,
    candleHash:'0x'+'ab'.repeat(32), ...changes };
  const settlementEvent = { ...round, roundId:1, txHash:'0x'+'cd'.repeat(32), timestamp:eventTime ?? round.settledAt };
  return buildVerifiedRoundFinalitySnapshot({ network:'testnet', roundController:rc, roundId:1,
    chainReader:{ timing:{ candleCount:16, minQualifiedCandles:1 }, getRound:async () => round,
      getRoundEvents:async () => ({ complete:true, settlementEvent, depositEvents:[], earlyExitEvents:[] }),
      getTicketData:async () => assert.fail('empty round') } });
}

test('isolated finality pins 8/12 and all round timing fields independently of reader defaults', async () => {
  await snapshot({}, addressKey(controller));
  await snapshot({ status:3, qualifiedCandles:7 });
  for (const change of [{ qualifiedCandles:7 }, { qualifiedCandles:13 }, { status:3 }, { stakeCloseAt:1119 },
    { earlyWindowSeconds:31 }, { vestingSeconds:601 }, { settledAt:1179 }]) {
    await assert.rejects(snapshot(change), { code:'CHAIN_EVIDENCE_MISMATCH' });
  }
  await assert.rejects(snapshot({}, controller, 1181), /timing mismatch/);
  await snapshot({ status:4, qualifiedCandles:0, candleHash:'0x0', settledAt:1119 });
  await snapshot({ status:4, qualifiedCandles:0, candleHash:'0x0', settledAt:1150 });
  await snapshot({ stakeCloseAt:1050, settledAt:1110, vestingSeconds:1209600 }, shared);
  await assert.rejects(snapshot({ qualifiedCandles:7 }, shared), /qualified candle count/);
});

test('isolated Worker exposes consistent timing in the actual round API and D1 cache', async (t) => {
  const { default:worker } = await import('../src/cf-worker.mjs');
  const { TonCenterClient } = await import('../src/toncenter.mjs');
  const { createSqliteD1, MIGRATIONS } = await import('./helpers/test-env.mjs');
  const DB = createSqliteD1(MIGRATIONS);
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced:true }));
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({
    currentRoundId:1, successCount:1, poolRemainingRaw:'9000000000', carryRaw:'0', teamPoolRemainingRaw:'0', teamCarryRaw:'0',
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({
    status:2, stakeOpenAt:1000, stakeCloseAt:1120, settledAt:1180, qualifiedCandles:8,
    earlyWindowSeconds:30, vestingSeconds:600, stakeCount:1, totalStakeRaw:'1000000000000', rewardBudgetRaw:'1000000000',
  }));
  const response = await worker.fetch(new Request('https://drill.invalid/api/rounds'),
    { ...env, DB, TONCENTER_API_BASE:'https://drill.invalid/api/v2' });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data[0].unlock.model, 'LINEAR_600S');
  const cache = await DB.prepare('SELECT unlock_model, vesting_seconds FROM rounds_cache WHERE round_id=1').first();
  assert.deepEqual(cache, { unlock_model:'LINEAR_600S', vesting_seconds:600 });
});
