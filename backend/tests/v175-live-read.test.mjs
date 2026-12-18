// Local transport only. Exercise production code using the reviewed BOCs and fresh SQLite D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import worker from '../src/cf-worker.mjs';
import { initLocal } from '../db/init-local.mjs';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createTonCenterV17ChainReader } from '../src/v17-finality-verifier.mjs';
import { createV175ChainReader } from '../src/v175/chain-reader.mjs';
import { cellFromBits, parseBoc, serializeBoc } from '../src/ton-cell.mjs';
import { encodeAddressBits, deriveTicketAddress, deriveJettonWalletAddress, V175_CODE } from '../src/v175/index.mjs';
import { loadPublicData } from '../../packages/pulse/js/public-data.js';

import {addr,rc,master,owner,rpcFixture,controller,now,num,walletCode,rcCode,masterCode,ticketCode,round,pack,bits,address} from './helpers/v175-rpc.mjs';
function client() {
  return new TonCenterClient({apiBase:'https://rpc.invalid',protocolVersion:'v17.5',fetchImpl:()=>assert.fail('network disabled')});
}

test('E1 reads 978-bit controller, 496-bit metadata and pending map with four refs, rejects drift and old code', async () => {
  const tc = client(), rpc = await rpcFixture();
  tc._request = rpc.request;
  const reader = createV175ChainReader({tonCenter:tc,network:'mainnet',roundController:rc,jettonMaster:master,teamWallet:addr('4'),nowSec:()=>now});
  const snap = await reader.readProtocolAndPool();
  const current = snap.controllerStorage.getRound(1);
  const decoded = await tc.fetchRound(rc,1);
  assert.equal(current.pendingDeposits,1);
  assert.equal(current.stakeCount,3);
  for (const k of Object.keys(decoded)) assert.equal(current[k], decoded[k], k);
  assert.equal(current.totalWeightRaw,'300000000000');
  rpc.info.sync_utime = now - 40;
  await assert.rejects(reader.readProtocolAndPool(),/stale active/);
  rpc.info.sync_utime = now;
  for (const data of [await controller(1160),await controller(116000,1n)]) {
    rpc.info.data = data;
    await assert.rejects(reader.readProtocolAndPool(),/ProtocolEcon/);
  }
  rpc.info.data = await controller();
  await assert.rejects(createV175ChainReader({tonCenter:tc,network:'mainnet',roundController:rc,jettonMaster:master,teamWallet:addr('6')}).readProtocolAndPool(), /team wallet/);
  rpc.methods.get_protocol_state[9] = num(1);
  await assert.rejects(reader.readProtocolAndPool(),/disagreement/);
  rpc.info.code = walletCode;
  await assert.rejects(reader.readProtocolAndPool(),/哈希/);
  rpc.methods.get_round.pop();
  await assert.rejects(tc.fetchRound(rc,1),/17 stack/);
});

test('E1 finality rejects pending deposits, ticket and wallet code/address substitutions fail closed', async () => {
  const tc = client(), rpc = await rpcFixture();
  tc._request = rpc.request;
  const reader = createTonCenterV17ChainReader({tonCenter:tc});
  await assert.rejects(reader.getRound(rc,1),/pending/);
  rpc.methods.get_round[0] = num(2);
  await assert.rejects(tc.fetchRound(rc,1),/inconsistent/);
  const ticket = await deriveTicketAddress({rc,owner,roundId:1,ticketCode});
  const wallet = await deriveJettonWalletAddress({owner,jettonMaster:master,jettonWalletCode:walletCode});
  const codes = { [ticket]:ticketCode,[wallet]:walletCode };
  tc.fetchWalletAccountState = async a => ({state:'active', codeBoc:codes[a]});
  rpc.methods.get_ticket_address = [await address(ticket)];
  rpc.methods.get_ticket_data = [await address(rc),await address(owner),...[1,100,20,80,0,0,0,0].map(num)];
  rpc.methods.get_wallet_address = [await address(wallet)];
  rpc.methods.get_wallet_data = [num(234),await address(owner),await address(master),['cell',{bytes:walletCode}]];
  const portfolio = () => tc.fetchUserPortfolio(owner,{jettonMasterAddress:master,roundControllerAddress:rc,roundIds:[1]});
  assert.equal((await reader.getTicketData(rc,owner,1)).ticketAddressRaw,ticket);
  assert.equal((await portfolio()).a9BalanceRaw,'234');
  codes[ticket] = walletCode;
  await assert.rejects(tc.fetchUserTicket(rc,owner,1,{verifyCodeHash:false}),/哈希/);
  rpc.methods.get_wallet_data[1] = await address(rc);
  assert.equal((await portfolio()).balanceAvailable,false);
  rpc.methods.get_ticket_address = [await address(wallet)];
  await assert.rejects(tc.fetchUserTicket(rc,owner,1),/StateInit/);
});

test('readiness rejects E1 state with unverified, wrong or missing code', () => {
  const ps = {dataAvailable:true, currentRoundId:0, syncedAt:now*1000, protocolVersion:'v17.5',serviceVersion:'17.5.0',codeHash:V175_CODE.roundController,codeVerified:true};
  const ready = fields => buildReadiness({env:{A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5'},ps:{...ps,...fields},dbOk:true,dbBound:true,nowSec:now}).ready;
  assert.equal(ready({}),true);
  for (const change of [{codeVerified:false},{codeHash:null},{codeHash:'0'.repeat(64)},{protocolMismatch:true},{protocolVersion:'v17.4-c'}]) assert.equal(ready(change),false);
});

test('fresh standalone database → Worker health/config/rounds → Pulse; fail on removed seed or migration', async t => {
  const tmp = mkdtempSync(join(tmpdir(),'a9-fresh-'));
  const file = join(tmp,'db.sqlite');
  initLocal(file);
  assert.throws(()=>initLocal(file), /EEXIST/);
  const DB = createSqliteFileD1(file);
  t.after(()=>{DB.close();rmSync(tmp,{recursive:true,force:true});});
  const text = readFileSync(new URL('../wrangler.toml',import.meta.url),'utf8').split('[env.production.vars]')[1].split(/^\[/m)[0];
  const env = {...Object.fromEntries([...text.matchAll(/^(\w+) = "([^"]*)"/gm)].map(m=>[m[1],m[2]])), DB,
    A9_ROUND_CONTROLLER_ADDRESS:rc, A9_JETTON_MASTER_ADDRESS:master, A9_PRESALE_HOT_WALLET_ADDRESS:addr('7'), A9_TEAM_WALLET_ADDRESS:addr('4')};
  const rpc = await rpcFixture();
  t.mock.method(TonCenterClient.prototype,'_request',rpc.request);
  const call = path=>worker.fetch(new Request('https://api.a9.lat'+path,{headers:{'cf-connecting-ip':'192.0.2.10'}}),env);
  t.mock.method(globalThis,'fetch', path => {
    assert.ok(['/api/config','/api/rounds'].includes(path));
    return call(path);
  });
  const health = await (await call('/api/health')).json();
  assert.equal(health.data?.ready,true,JSON.stringify(health));
  const config = (await (await call('/api/config')).json()).data;
  assert.equal(config.teamRoundRaw,null);
  assert.equal(config.ticketStorageBits,1018);
  const model = await loadPublicData({expectedNetwork:'mainnet'});
  assert.equal(model.roundId,1);
  assert.equal(model.protocolVersion,'v17.5');
  assert.equal(model.totalAcceptedStakeRaw, 300000000000n);
  DB.exec('DELETE FROM quest_card_promo_quotas');
  const missing = await (await call('/api/health')).json();
  assert.ok(JSON.stringify(missing).includes('BASELINE_SEED_MISSING'),JSON.stringify(missing));
  DB.exec('DELETE FROM d1_migrations');
  assert.match(JSON.stringify(await (await call('/api/health')).json()),/MIGRATION_BASELINE_MISSING/);
});
