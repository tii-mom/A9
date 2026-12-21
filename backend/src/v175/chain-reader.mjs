// E1 only. Pin the controller to the configured network/master and use a single data cell
// for the schedule, budget and round dictionary. Confirm the three public getters agree.
import { normalizeTonAddress } from '../ton-address.mjs';
import {
  decodeV175ControllerStorage, verifyV174CodeHash as verifyCode,
  TON_CHAIN_IDENTITIES, V174_TIMING_PROFILES,
} from '../v174-chain-reader.mjs';
import { V175_CODE } from './constants.mjs';
import { decodeGetterResult } from './read-model.mjs';

export function createV175ChainReader({ tonCenter, network, roundController, jettonMaster, teamWallet, nowSec = () => Math.floor(Date.now()/1000) }) {
  const controller = normalizeTonAddress(roundController);
  const master = normalizeTonAddress(jettonMaster);
  if (!controller?.startsWith('0:') || !master?.startsWith('0:') || controller === master
    || !Object.hasOwn(TON_CHAIN_IDENTITIES, network) || tonCenter.testnet !== (network === 'testnet')) {
    throw new Error('v17.5 controller/master/network mismatch');
  }

  async function readProtocolAndPool() {
    const mc = await tonCenter._request('/getMasterchainInfo', { method: 'GET' });
    const init = mc?.result?.init;
    if (mc?.ok !== true || init?.workchain !== -1 || init.root_hash !== TON_CHAIN_IDENTITIES[network].initRootHash) {
      throw new Error('v17.5 network fingerprint mismatch');
    }
    const body = await tonCenter._request('/getAddressInformation?' + new URLSearchParams({ address: controller }), { method: 'GET' });
    const info = body?.result;
    const block = info?.block_id;
    const now = nowSec();
    const validHash = value => typeof value === 'string' && /^[\w+/]{43}=$/.test(value) && !/^A{43}=$/.test(value);
    if (!body?.ok || body.error || info?.state !== 'active' || info.suspended || info.frozen_hash) {
      throw new Error('v17.5 invalid or stale controller account');
    }
    if (!Number.isSafeInteger(info.sync_utime)) throw new Error('v17.5 missing sync time');
    if (now - info.sync_utime > 60 || info.sync_utime > now + 5) throw new Error('v17.5 stale sync time');
    if (block?.workchain !== -1 || !Number.isSafeInteger(block.seqno) || block.seqno < 1
        || !validHash(block.root_hash) || !validHash(block.file_hash)) {
      throw new Error('v17.5 invalid or stale controller account');
    }
    await verifyCode(info.code, V175_CODE.roundController, 'RoundController');
    const storage = await decodeV175ControllerStorage(info.data, {
      expectedMaster: master, nowSec: now + 5,
      expectedTiming: network === 'mainnet' ? { ...V174_TIMING_PROFILES.regular, roleTimelockSeconds: 172800 } : null,
    });
    const econ = storage.economics;
    if (network === 'mainnet' && (econ.teamWallet !== normalizeTonAddress(teamWallet)
        || econ.p0UsdE8 !== 116000n || econ.minStakeRaw !== 100000000000n)) {
      throw new Error('v17.5 unexpected ProtocolEcon or team wallet');
    }
    await Promise.all([
      ['get_protocol_state', storage.protocolState],
      ['get_pool_schedule', storage.poolSchedule],
      ['get_reward_pool_budget', storage.rewardPoolBudget],
    ].map(async ([name, expected]) => {
      const result = decodeGetterResult(name, await tonCenter.runGetMethod(controller, name));
      for (const [field, value] of Object.entries(result)) {
        if (String(value) !== String(expected[field])) throw new Error('v17.5 snapshot disagreement: ' + name + '.' + field);
      }
    }));
    if (storage.poolSchedule.roundActive && nowSec() - info.sync_utime > 15) {
      throw new Error('v17.5 stale active round');
    }
    return {
      controller, network, protocolVersion: storage.protocolVersion, serviceVersion: storage.serviceVersion,
      codeHash: V175_CODE.roundController, codeVerified: true, block, syncedAt: info.sync_utime * 1000,
      protocolState: storage.protocolState, poolSchedule: storage.poolSchedule,
      rewardPoolBudget: storage.rewardPoolBudget, controllerStorage: storage,
    };
  }
  return Object.freeze({ readProtocolAndPool });
}
