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

const addr = n => '0:' + n.repeat(64);
const rc = addr('1'), master = addr('2'), owner = addr('3');
const artifact = name => JSON.parse(readFileSync(new URL('../../contracts/v17.5/build/'+name+'.json', import.meta.url))).code_boc64;
const rcCode = artifact('RoundController'), ticketCode = artifact('StakeTicket');
const walletCode = artifact('JettonWallet'), masterCode = artifact('JettonMaster');
const num = n => ['num', String(n)];
const bits = (value, width) => BigInt(value).toString(2).padStart(width, '0');
const pack = (values, widths) => values.map((v,i) => bits(v,widths[i])).join('');
const address = async value => ['slice', { bytes: await serializeBoc(cellFromBits(encodeAddressBits(value))) }];
const now = Math.floor(Date.now()/1000);
const round = [1,174000,116000,now-50,now+86350,0,300000000000n,100000000000n,1000,0,0,0,1209600,21600,0,3,1];
const controller = async (p0=116000, min=100000000000n) => {
  const codes = cellFromBits('', [parseBoc(walletCode)[0], parseBoc(ticketCode)[0]]);
  const timing = cellFromBits(pack([86400,21600,43200,12,8,604800,1209600,172800], [32,32,32,8,8,32,32,32]));
  const econ = cellFromBits(encodeAddressBits(addr('4'))+bits(p0,128)+bits(min,128));
  const config = cellFromBits([addr('5'),addr('5'),master].map(a=>encodeAddressBits(a)).join(''), [econ,timing,codes]);
  const meta = cellFromBits(pack([0,0,3,1000,1,3], [256,16,32,128,32,32]));
  const rounds = cellFromBits('10'+bits(32,6)+bits(1,32)+pack(round.slice(0,10),[8,128,128,64,64,64,128,128,128,8]),[meta]);
  const aux = cellFromBits(bits(2435000,128)+bits(0,128)+encodeAddressBits(addr('6'))+bits(0,36));
  const pending = cellFromBits('10'+bits(64,7)+bits(4294967299n,64)+bits(1,32)+encodeAddressBits(owner)+bits(100000000000n,128)+'1');
  return serializeBoc(cellFromBits('1'+pack([1,0,2434000,0,0,0,0,0,0,0],[32,32,128,128,128,128,64,64,128,128])+'1'+bits(0,16),[config,rounds,aux,pending]));
};
async function rpcFixture() {
  const data = await controller();
  const methods = {
    get_jetton_data: [num(0),num(0),['null'],['cell',{}],['cell',{bytes:walletCode}]],
    get_protocol_state: [1,0,2434000,0,0,0,0,0,0,0].map(num),
    get_pool_schedule: [2435,0,2435,-1,0].map(num),
    get_reward_pool_budget: [2435000,0,1000,0].map(num),
    get_round: round.map(num),
  };
  const info = { state:'active', sync_utime:now, code:rcCode, data, block_id:{ workchain:-1, seqno:123, root_hash:'B'.repeat(43)+'=', file_hash:'C'.repeat(43)+'=' } };
  return { methods, info, async request(path, opts) {
    if (path === '/getMasterchainInfo') return {ok:true,result:{init:{workchain:-1,root_hash:'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk='}}};
    if (path.startsWith('/getAddressInformation?')) {
      const a = new URL(path, 'https://rpc.invalid').searchParams.get('address');
      if (a === master) return {ok:true,result:{state:'active',code:masterCode}};
      assert.equal(a,rc);
      return {ok:true,result:info};
    }
    assert.equal(path,'/runGetMethod');
    const {method} = JSON.parse(opts.body);
    assert.ok(methods[method], method);
    return {ok:true, result:{exit_code:0, stack:methods[method]}};
  }};
}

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
