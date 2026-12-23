// Normal recurring runner, using a shared migrated in-memory ledger and synthetic chain results.
import test from 'node:test';
import { TonCenterClient } from '../src/toncenter.mjs';
import assert from 'node:assert/strict';
import { createPayoutDaemon, evaluateDaemonReadiness, recordRunnerHeartbeat } from '../src/payout-daemon.mjs';
import { createSqliteD1, createMiniflareD1, MIGRATIONS } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import { createActonPromoBroadcaster, checkActonSigner } from '../src/acton-broadcaster.mjs';
import { formatTonAddress } from '../src/ton-address.mjs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const address = n => '0:' + n.repeat(64);
const hot = address('1'), master = address('2'), buyer = address('3'), now = 1700000000;
async function fixture(t, saleWallet = hot, db = createSqliteD1(MIGRATIONS)) {
  const noNetwork = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(noNetwork.mock.callCount(),0));
  const env = {
    A9_SQLITE_PATH:':memory:', A9_NETWORK:'testnet', TONCENTER_API_BASE:'https://offline.invalid/api/v2',
    A9_PRESALE_OPEN:'1', A9_PRESALE_HOT_WALLET_NAME:'fixture', A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_PRESALE_SALE_WALLET_ADDRESS:saleWallet,
    A9_JETTON_MASTER_ADDRESS:master, OPS_EXECUTE:'1', OPS_CONFIRM:'YES',
  };
  const f = {db, transfers:[], sends:0, refunds:0, scans:0, confirmed:false, outage:false};
  const inventory = {jettonWallet:address('4'),walletLt:'100',a9BalanceRaw:'9000000000000'};
  f.tc = {
    async fetchInboundTransfersSince() {
      f.scans++;
      if (f.outage) throw Error('OFFLINE_SCAN');
      return {transfers:f.transfers,scanComplete:true,reachedCursor:true};
    },
    fetchAccountBalanceNano:async()=>2000000000n,
    fetchHotWalletInventoryState:async()=>inventory,
    fetchHotWalletPayoutDebitLt:async()=>'99',
  };
  f.restart = (executeFlag = true, overrides = {}) => createPayoutDaemon({
    db,env,tonCenter:f.tc,executeFlag,logger:{error(){}},
    presaleA9Broadcaster:async()=>{ f.sends++; return {txHash:'ab'.repeat(32)}; },
    presaleRefundBroadcaster:async()=>{ f.refunds++; throw Error('unexpected refund'); },
    payoutVerifier:async(p,opts)=>f.confirmed ? confirmedA9Fixture(p,hot,{master})
      : opts?.preflight ? {state:'NOT_FOUND',scanComplete:true} : {state:'PENDING'},
    ...overrides,
  });
  f.first = f.restart();
  f.order = await f.first.presaleEngine.createOrderIntent(buyer,null,now,{skuId:'chest_bronze',idempotencyKey:'offline-idem'});
  f.transfers = [{txHash:'bc'.repeat(32),from:buyer,to:hot,valueNano:f.order.payTonNano,
    utime:now+1,finality:'finalized',mcBlockSeqno:2,memo:f.order.memo}];
  f.cards = async()=> (await db.prepare('SELECT card_id FROM quest_cards ORDER BY card_id').all()).results;
  f.beat = ()=>db.prepare('SELECT last_seen_at,meta_json FROM runner_heartbeats').first();
  return f;
}

const signerOk = () => ({ signerReady: true, actonVersion: '1.1.0', walletMatched: true, lastPreflightError: null });
const signerMissing = () => ({ signerReady: false, actonVersion: null, walletMatched: false, lastPreflightError: 'ACTON_UNAVAILABLE' });

test('offline signer probe checks executable, pinned version, both scripts and the exact wallet without signing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-preflight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const params = { baseEnv: { PATH: dir, HOME: dir }, projectRoot: dir,
    hotWalletName: 'fixture', expectedHotWalletAddress: hot };
  const probe = () => checkActonSigner(params);
  assert.deepEqual(await probe(), signerMissing());
  const install = (version, owner) => writeFile(join(dir, 'acton'),
    `#!/bin/sh
case "$*" in
  --version) echo 'acton ${version}' ;;
  'wallet list --json') echo '{"wallets":[{"name":"fixture","address":"${owner}"}]}' ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 });
  await install('0.0.1', hot);
  assert.equal((await probe()).lastPreflightError, 'ACTON_VERSION_MISMATCH');
  await install('1.1.0', buyer);
  await mkdir(join(dir, 'scripts'));
  await writeFile(join(dir, 'scripts/presale-transfer.tolk'), '');
  assert.equal((await probe()).lastPreflightError, 'ACTON_SCRIPT_UNAVAILABLE');
  await writeFile(join(dir, 'scripts/presale-refund.tolk'), '');
  assert.equal((await probe()).lastPreflightError, 'ACTON_WALLET_MISMATCH');
  await install('1.1.0', hot);
  assert.deepEqual(await probe(), signerOk());
});

test('mainnet payout refuses ambiguous, wrong-network and untrusted identity proofs before spawning a transfer', async () => {
  const bytes = Buffer.alloc(32, 0x11);
  const owner = formatTonAddress(0, bytes);
  const testOnly = formatTonAddress(0, bytes, {testOnly:true});
  const proof = 'A9_SIGNER_ADDRESS=' + owner;
  let transfers = 0;
  async function attempt(output, version = '1.1.0') {
    const send = createActonPromoBroadcaster({
      network:'mainnet', hotWalletName:'presaleHotWallet', expectedHotWalletAddress:hot,
      jettonMasterAddress:master, baseEnv:{A9_NETWORK:'mainnet',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'},
      spawnImpl(_cmd, args, {env}) {
        if (args[0] === '--version') return {status:0, stdout:'acton '+version};
        if (args[0] === 'wallet') return {status:0, stdout:JSON.stringify({
          wallets:[{name:'presalehotwallet',address:testOnly,kind:'v5r1'}],
        })};
        if (args[3].endsWith('/identity.tolk')) return {status:0, stdout:output};
        transfers++;
        assert.equal(env.A9_PRESALE_HOT_WALLET_NAME,'presalehotwallet');
        assert.deepEqual(args,['script','--net','mainnet','scripts/presale-transfer.tolk']);
        return {status:0, stdout:'PROMO_PAYOUT_TX=0x1'};
      },
    });
    return send({recipient:buyer,jettonAmountRaw:'1',queryId:'123'});
  }
  for (const output of ['', proof+'\n'+proof, 'A9_SIGNER_ADDRESS='+testOnly,
    'A9_SIGNER_ADDRESS='+formatTonAddress(-1,bytes)]) {
    await assert.rejects(attempt(output),{code:'ACTON_SIGNER_REJECTED',notSent:true});
  }
  await assert.rejects(attempt(proof,'1.0.0'),{code:'ACTON_SIGNER_REJECTED',notSent:true});
  assert.equal(transfers,0);
  await attempt(proof);
  assert.equal(transfers,1);
});

test('signer down still scans and reconciles, then resumes without consuming attempts or duplicating delivery', async t => {
  const f = await fixture(t);
  let ready = false;
  const d = f.restart(true, { signerCheck: () => ready ? signerOk() : signerMissing() });
  const meta = async () => JSON.parse((await f.beat()).meta_json);
  for (const offset of [2, 12, 22, 32, 42, 52]) await d.runOnce(now + offset);
  assert.equal(f.sends, 0);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).status, 'PAYMENT_CONFIRMED');
  assert.equal((await meta()).status, 'degraded');
  assert.equal((await meta()).lastPreflightError, 'ACTON_UNAVAILABLE');
  assert.equal((await meta()).broadcastEnabled, false);
  ready = true;
  f.transfers = [];
  await d.runOnce(now + 62);
  assert.equal(f.sends, 1);
  assert.equal((await meta()).status, 'ok');
  assert.equal((await meta()).signerReady, true);
  ready = false;
  f.confirmed = true;
  await d.runOnce(now + 72);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).status, 'COMPLETED');
  assert.equal((await f.cards()).length, 3);
  assert.equal(f.sends, 1);
});

test('real OS ENOENT after claim rolls back only that attempt and recovers the same order after cooldown', async t => {
  const f = await fixture(t);
  const broken = createActonPromoBroadcaster({ network: 'testnet', jettonMasterAddress: master,
    hotWalletName: 'fixture', expectedHotWalletAddress: hot, baseEnv: { PATH: '/nonexistent/a9-test' } });
  const d = f.restart(true, { signerCheck: signerOk, presaleA9Broadcaster: broken });
  const first = await d.runOnce(now + 2);
  assert.equal(first.presale.errors[0]?.code, 'ACTON_NOT_STARTED');
  const row = () => d.presaleEngine.repo.getPayout('a9:' + f.order.orderId);
  const pending = await row();
  assert.equal(pending.status, 'RETRY');
  assert.equal(pending.ambiguous, false);
  assert.equal(pending.attempts, 0);
  assert.equal(JSON.parse((await f.beat()).meta_json).signerReady, false);
  f.transfers = [];
  const restarted = f.restart();
  await restarted.runOnce(now + 20);
  assert.equal(f.sends, 0);
  await restarted.runOnce(now + 35);
  assert.equal(f.sends, 1);
  assert.equal((await row()).queryId, pending.queryId);
  f.confirmed = true;
  await restarted.runOnce(now + 48);
  assert.equal((await row()).status, 'CONFIRMED');
  assert.equal((await row()).lastError, null);
  assert.equal((await f.cards()).length, 3);
});

test('an OS failure cannot reopen a payout if the claimed snapshot changed', async t => {
  const f = await fixture(t);
  const d = f.restart(true, { signerCheck: signerOk, presaleA9Broadcaster: async inst => {
    await f.db.prepare("UPDATE presale_payouts SET query_id='42' WHERE payout_id=?").bind(inst.payoutId).run();
    throw Object.assign(new Error('ACTON_NOT_STARTED'), { notSent: true, code: 'ACTON_NOT_STARTED' });
  } });
  const result = await d.runOnce(now + 2);
  assert.ok(result.presale.errors.some(e => e.code === 'PAYOUT_CONFLICT'));
  const row = await d.presaleEngine.repo.getPayout('a9:' + f.order.orderId);
  assert.equal(row.status, 'BROADCASTING');
  assert.equal(row.attempts, 1);
  assert.equal(row.queryId, '42');
});

test('spawn errors, process exits and signals never forward diagnostics or infer non-delivery from text', async () => {
  const error = Object.assign(new Error('private diagnostic'), { syscall: 'spawn acton', code: 'EACCES' });
  for (const [result, notSent] of [
    [{ error, status: null }, true],
    [{ error, status: null, pid: 3, signal: 'SIGTERM' }, false],
    [{ status: 1, stderr: 'ENOENT insufficient balance private diagnostic' }, false],
  ]) {
    const send = createActonPromoBroadcaster({ network: 'testnet', jettonMasterAddress: master,
      hotWalletName: 'fixture', spawnImpl: () => result, baseEnv: {} });
    await assert.rejects(send({ recipient: buyer, jettonAmountRaw: '1' }), {
      notSent, message: notSent ? 'ACTON_NOT_STARTED' : 'ACTON_BROADCAST_UNKNOWN',
    });
  }
});

test('timeout and misleading stderr never prove non-delivery, eventual confirmation clears both errors', async t => {
  const f = await fixture(t);
  const d = f.restart(true, { presaleA9Broadcaster: async () => {
    f.sends++;
    throw Object.assign(new Error('timeout ENOENT insufficient hot wallet'), { deterministic: true, notSent: true });
  } });
  const row = () => d.presaleEngine.repo.getPayout('a9:' + f.order.orderId);
  await d.runOnce(now + 2);
  assert.equal((await row()).ambiguous, true);
  f.transfers = [];
  await d.runOnce(now + 254);
  assert.equal(f.sends, 1);
  f.confirmed = true;
  await d.runOnce(now + 300);
  assert.equal((await row()).status, 'CONFIRMED');
  assert.equal((await row()).ambiguous, false);
  assert.equal((await row()).lastError, null);
  assert.equal((await d.presaleEngine.repo.getOrder(f.order.orderId)).lastError, null);
  assert.equal(f.sends, 1);
});

test('low GRAM reserve degrades heartbeat before signing, recovery resumes original payment', async t => {
  const f = await fixture(t);
  const d = f.restart(true, { signerCheck: signerOk });
  f.tc.fetchAccountBalanceNano = async () => 1n;
  await d.runOnce(now + 2);
  assert.equal(f.sends, 0);
  const meta = JSON.parse((await f.beat()).meta_json);
  assert.equal(meta.status, 'degraded');
  assert.equal(meta.inventory.presale.refundReserveStatus, 'SHORTFALL');
  f.tc.fetchAccountBalanceNano = async () => 2000000000n;
  f.transfers = [];
  await d.runOnce(now + 14);
  assert.equal(f.sends, 1);
});

test('legacy error cleanup requires a complete linked delivery and leaves both hashes untouched', async t => {
  const f = await fixture(t);
  await broadcast(f);
  f.confirmed = true;
  await f.first.runOnce(now + 25);
  const repo = f.first.presaleEngine.repo;
  const id = f.order.orderId;
  const order = await repo.getOrder(id);
  const paid = await repo.getPayout('a9:' + id);
  assert.notEqual(paid.txHash, order.payoutTxHash);
  await f.db.prepare("UPDATE presale_orders SET last_error='old', payout_tx_hash=NULL WHERE order_id=?").bind(id).run();
  await f.db.prepare("UPDATE presale_payouts SET last_error='old', ambiguous=1 WHERE order_id=?").bind(id).run();
  assert.equal(await repo.clearCompletedPayoutErrors(), 0);
  await f.db.prepare('UPDATE presale_orders SET payout_tx_hash=? WHERE order_id=?').bind(order.payoutTxHash, id).run();
  assert.equal(await repo.clearCompletedPayoutErrors(), 2);
  assert.equal(await repo.clearCompletedPayoutErrors(), 0);
  assert.deepEqual(await repo.getOrder(id), order);
  assert.deepEqual(await repo.getPayout('a9:' + id), paid);
  assert.equal(f.sends, 1);
});

test('expiry waits for both complete scans, including finality and the strict grace boundary', async t => {
  const sale = address('7');
  const f = await fixture(t, sale);
  const d = f.first;
  const through = (await d.presaleEngine.repo.getOrder(f.order.orderId)).expiresAt + 3600;
  const reservation = () => f.db.prepare('SELECT status,release_reason FROM presale_gram_reservations WHERE order_id=?')
    .bind(f.order.orderId).first();
  let flags = {};
  f.tc.fetchInboundTransfersSince = async wallet => ({
    transfers: [], reachedCursor: true, scanComplete: true, ...(wallet === sale ? flags : {}),
  });
  await d.runOnce(through);
  assert.equal((await reservation()).status, 'RESERVED');
  let time = through;
  for (flags of [{truncated:true}, {hasUnfinalized:true}, {scanComplete:false}, {reachedCursor:false}, {canAdvanceCursor:false}]) {
    await d.runOnce(++time);
    assert.equal((await reservation()).status, 'RESERVED');
  }
  flags = {};
  assert.equal((await d.runOnce(++time)).presale.gramReleased, 1);
  assert.equal((await reservation()).release_reason, 'UNPAID_AFTER_GRACE');
  assert.equal((await d.runOnce(++time)).presale.gramReleased, 0);
});

test('orphan inbound sharing the cancelled memo prevents release even after the grace window', async t => {
  const f = await fixture(t);
  const repo = f.first.presaleEngine.repo;
  await f.db.prepare("UPDATE presale_orders SET status='CANCELLED' WHERE order_id=?").bind(f.order.orderId).run();
  await f.db.prepare(`INSERT INTO presale_inbound_txs (tx_hash, sender, value_nano, memo, decision, created_at)
    VALUES (?, ?, '1050000000', ?, 'ANOMALY', ?)`).bind('ca'.repeat(32),buyer,f.order.memo,now+5).run();
  assert.equal(await repo.releaseExpiredGramReservations(now + 86400), 0);
  assert.equal(await repo._presaleOutstandingGramNano(now + 86400), 1100000000n);
});

test('workerd D1: only the completed scan releases the GRAM hold and a second sweep is inert', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  const f = await fixture(t, hot, local.db);
  f.transfers = [];
  const repo = f.first.presaleEngine.repo;
  const expiry = (await repo.getOrder(f.order.orderId)).expiresAt;
  await f.first.runOnce(expiry + 1);
  assert.equal(await repo._presaleOutstandingGramNano(expiry + 3601), 1100000000n);
  assert.equal((await f.first.runOnce(expiry + 3601)).presale.gramReleased, 1);
  assert.equal(await repo._presaleOutstandingGramNano(expiry + 3601), 0n);
  assert.equal((await f.first.runOnce(expiry + 3611)).presale.gramReleased, 0);
});

async function broadcast(f) {
  const first = await f.first.runOnce(now+2);
  assert.deepEqual(first.presale.errors,[]);
  assert.equal(first.presale.paid,1);
  assert.equal(f.sends,1);
  assert.deepEqual(await f.cards(),[]);
  f.transfers=[];
}

function guardOutbound(t,d) {
  const engine = d.presaleEngine;
  const guards = [
    [engine,'queueConfirmedPayouts'],[engine,'releaseExpiredOrRefundedReservations'],
    [engine,'processReferralCredits'],[engine.repo,'saveScanCursor'],
  ].map(([owner,method])=>t.mock.method(owner,method));
  return () => guards.forEach(g=>assert.equal(g.mock.callCount(),0,g.name));
}

test('a restarted daemon reconciles delayed receipts despite scan outage and blocks new activity',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  const d = f.restart();
  f.outage=true;
  const unchanged = guardOutbound(t,d);
  const pending = await d.runOnce(now+8);
  assert.ok(pending.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(pending.presale.completed,0);
  assert.deepEqual(await f.cards(),[]);
  f.confirmed=true;
  const done = await d.runOnce(now+22);
  assert.equal(done.presale.completed,1);
  assert.ok(done.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(JSON.parse((await f.beat()).meta_json).status,'degraded');
  assert.equal(evaluateDaemonReadiness(d.state,d.config,now+22).ready,false);
  const received = await d.presaleEngine.getOrder(f.order.orderId);
  assert.equal(received.status,'COMPLETED');
  assert.equal(received.cardDeliveryStatus,'DONE');
  const ids = await f.cards();
  assert.equal(ids.length,3);
  await d.runOnce(now+40);
  unchanged();
  f.outage=false;
  const normal = await f.restart().runOnce(now+100);
  assert.deepEqual(normal.presale.errors,[]);
  assert.equal(JSON.parse((await f.beat()).meta_json).status,'ok');
  assert.deepEqual(await f.cards(),ids);
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

test('a paid buyer card job recovers independently of an unavailable inbound index',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  const d = f.restart();
  const cards=d.presaleEngine.questCardEngine;
  const interrupted=t.mock.method(cards,'mintChestCards',async()=>{throw Error('offline interrupted job');});
  await d.runOnce(now+20);
  assert.equal(interrupted.mock.callCount(),1);
  const order = await d.presaleEngine.getOrder(f.order.orderId);
  assert.equal(order.status,'COMPLETED');
  assert.equal(order.cardDeliveryStatus,'PENDING');
  f.outage=true;
  const restarted = f.restart();
  const unchanged = guardOutbound(t,restarted);
  const retry = await restarted.runOnce(now+100);
  assert.ok(retry.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal((await restarted.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  const ids = await f.cards();
  assert.equal(ids.length,3);
  await restarted.runOnce(now+200);
  assert.deepEqual(await f.cards(),ids);
  unchanged();
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

test('a dry-run scan outage never writes a receipt or completes a card job',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  f.outage=true;
  const dry = f.restart(false);
  const before=f.db.dump();
  const result=await dry.presaleRunner.tick(now+22);
  assert.ok(result.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(f.db.dump(),before);
});

test('reentry during inventory cannot restart the scan or publish a competing heartbeat',async t=>{
  const f = await fixture(t);
  const d = f.first;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const original = f.tc.fetchHotWalletInventoryState;
  let calls = 0;
  f.tc.fetchHotWalletInventoryState=async()=>{
    if (++calls===1) { entered.resolve(); await gate.promise; }
    return original();
  };
  const first=d.runOnce(now+2);
  await Promise.race([entered.promise,first.then(()=>assert.fail('inventory stage did not run'))]);
  try {
    const second = await d.runOnce(now+12);
    assert.equal(second.skipped,true);
    assert.equal(f.scans,1);
    assert.equal(await f.beat(),null);
  } finally { gate.resolve(); await first; }
  assert.equal((await f.beat()).last_seen_at,now+2);
  assert.equal(d.state.ticks,1);
  f.transfers=[];
  await d.runOnce(now+20);
  assert.equal(d.state.ticks,2);
  assert.equal((await f.beat()).last_seen_at,now+20);
  assert.equal(f.sends,1);
});

async function queueA9AndRefund(f) {
  const e=f.first.presaleEngine;
  const [tx] = f.transfers;
  assert.equal((await e.ingestInbound(tx,now+2,{requireIndexedTime:true})).action,'CONFIRM');
  assert.equal(await e.queueConfirmedPayouts(now+2),1);
  const other=address('5');
  const cancelled=await e.createOrderIntent(other,null,now+3,{skuId:'chest_bronze',idempotencyKey:'cancelled-1'});
  await e.cancelUnpaidOrder(other,cancelled.orderId,now+4);
  const late = {...tx,txHash:'ef'.repeat(32),from:other,memo:cancelled.memo,utime:now+8};
  assert.equal((await e.ingestInbound(late,now+9,{requireIndexedTime:true})).action,'REFUND');
  const read=async()=>(await f.db.prepare('SELECT kind,status,attempts FROM presale_payouts ORDER BY kind').all()).results;
  const initial = await read();
  assert.deepEqual(initial,[{kind:'A9',status:'PENDING',attempts:0},{kind:'REFUND',status:'PENDING',attempts:0}]);
  return async()=>assert.deepEqual(await read(),initial);
}

test('an inbound outage leaves unsent A9 and refunds queued for a healthy scan',async t=>{
  const f = await fixture(t);
  const stillQueued=await queueA9AndRefund(f);
  f.outage=true;
  const d=f.restart();
  const unchanged=guardOutbound(t,d);
  const r=await d.runOnce(now+16);
  assert.ok(r.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  await stillQueued();
  unchanged();
  assert.equal(f.sends,0);
  assert.equal(f.refunds,0);
});

test('an incomplete delayed receipt cannot unlock a buyer card job during an outage',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.outage=true;
  const d=f.restart();
  let verified = 0;
  d.presaleRunner.payoutVerifier=async p=>{
    verified++;
    const receipt=confirmedA9Fixture(p,hot,{master});
    receipt.a9Receipt.recipientOwner=address('7');
    return receipt;
  };
  await d.runOnce(now+22);
  assert.equal(verified,1);
  assert.notEqual((await d.presaleEngine.getOrder(f.order.orderId)).status,'COMPLETED');
  assert.deepEqual(await f.cards(),[]);
  assert.equal(f.sends,1);
});

test('newer delivery receipts remain reachable behind an entire unsent batch',async t=>{
  const f=await fixture(t);
  await broadcast(f);
  // The normal batch contains 50 rows. During a scan outage none of these
  // earlier unsent rows can progress, so filtering must happen before LIMIT.
  const pending = Array.from({length:51},(_,i)=>f.db.prepare(
    "INSERT INTO presale_payouts (payout_id,kind,recipient,amount,query_id,status,created_at,updated_at) VALUES (?,'A9',?,'1',?,'PENDING',?,?)",
  ).bind('fixture-'+i,buyer,String(i+1),now-1,now-1));
  await f.db.batch(pending);
  f.outage=true;
  f.confirmed=true;
  const d=f.restart();
  const result=await d.runOnce(now+32);
  assert.equal(result.presale.completed,1);
  assert.equal((await f.db.prepare("SELECT count(*) AS n FROM presale_payouts WHERE status='PENDING' AND attempts=0").first()).n,51);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

for (const [label,page,failIngest] of [
  ['null transfer', {transfers:[null]}],
  ['empty transfer', {transfers:[{}]}],
  ['bare list instead of a scan page', [{}]],
  ['string scan flags', {transfers:[],scanComplete:'false',canAdvanceCursor:'false'}],
  ['failed ingest', {scanComplete:true,canAdvanceCursor:true}, true],
]) {
  test(label+' blocks sends, capacity release and cursor advancement',async t=>{
    const f=await fixture(t);
    const d=f.first;
    const e=d.presaleEngine;
    const [tx]=f.transfers;
    const stillQueued=await queueA9AndRefund(f);
    const unchanged=guardOutbound(t,d);
    const nextCursor={lt:'900',hash:'cd'.repeat(32)};
    f.tc.fetchInboundTransfersSince=async()=>Array.isArray(page) ? page : {transfers:[tx],nextCursor,...page};
    const ingest=failIngest && t.mock.method(e,'ingestInbound',async()=>{throw Error('OFFLINE_INGEST');});
    const result=await d.runOnce(now+15);
    if (failIngest) assert.equal(ingest.mock.callCount(),1);
    assert.equal(f.sends,0);
    assert.equal(f.refunds,0);
    assert.equal(result.presale.paid,0);
    unchanged();
    assert.equal(await e.repo.getScanCursor(hot),null);
    await stillQueued();
    assert.ok(result.presale.errors.length>0);
    assert.equal(JSON.parse((await f.beat()).meta_json).status,'degraded');
  });
}

test('two instances sharing a runner ID keep a degraded heartbeat until a later healthy second',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const runnerId='fixture-shared';
  const instance=source=>(nowSec,status)=>recordRunnerHeartbeat(db,{
    runnerId,network:'testnet',nowSec,meta:{source,status,executeLive:true},
  });
  const first=instance('first'), second=instance('second');
  const heartbeat=async()=>{
    const row=await db.prepare('SELECT last_seen_at,meta_json FROM runner_heartbeats WHERE runner_id=?').bind(runnerId).first();
    return {time:row.last_seen_at,...JSON.parse(row.meta_json)};
  };
  await first(now,'ok');
  await second(now,'degraded');
  const failure={time:now,source:'second',status:'degraded',executeLive:true};
  assert.deepEqual(await heartbeat(),failure);
  await first(now-1,'ok');
  assert.deepEqual(await heartbeat(),failure);
  await first(now,'ok');
  assert.deepEqual(await heartbeat(),failure);
  await first(now+1,'ok');
  assert.deepEqual(await heartbeat(),{time:now+1,source:'first',status:'ok',executeLive:true});
});

test('a receipt crossing a second makes its buyer cards due in the same tick', async t => {
  const f=await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  const d=f.restart();
  const wall=t.mock.method(Date,'now',()=>1700000070000);
  const verify=d.presaleRunner.payoutVerifier;
  d.presaleRunner.payoutVerifier=async (...args)=>{
    wall.mock.mockImplementation(()=>1700000071000);
    return verify(...args);
  };
  const result=await d.runOnce(now+70);
  assert.equal(result.presale.completed,1);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  assert.equal(f.sends,1);
});

test('v2 distinguishes a real empty history from a malformed scan response', async () => {
  let page;
  const client = new TonCenterClient({
    apiBase:'https://offline.invalid/api/v2',minIntervalMs:0,
    fetchImpl:async()=>({ok:true, json:async()=>page}),
  });
  client._verifiedPaymentHead = async () => 10;
  for (const fetchPage of [()=>client.fetchInboundTransfers(hot), ()=>client.fetchInboundTransfersSince(hot)]) {
    for (const result of [null, {}, [null], [{}]]) {
      page={ok:true,result};
      await assert.rejects(fetchPage(), /Invalid inbound transaction/);
    }
    page={ok:true,result:[]};
    const empty=await fetchPage();
    assert.deepEqual(empty.transfers ?? empty,[]);
  }
});

test('gas-only actual refund shortfall never claims, drops or retries a payment before funding', async t=>{
  const f=await fixture(t);
  const stillQueued=await queueA9AndRefund(f);
  f.transfers=[];
  let balance=1000000000n;
  f.tc.fetchAccountBalanceNano=async()=>balance;
  const daemon=f.restart(true,{signerCheck:signerOk,
    env:{A9_SQLITE_PATH:':memory:',A9_NETWORK:'testnet',TONCENTER_API_BASE:'https://offline.invalid/api/v2',
      A9_PRESALE_HOT_WALLET_NAME:'fixture',A9_PRESALE_HOT_WALLET_ADDRESS:hot,A9_JETTON_MASTER_ADDRESS:master,
      OPS_EXECUTE:'1',OPS_CONFIRM:'YES',A9_GRAM_RESERVE_MODE:'gas-only'},
    presaleRefundBroadcaster:async()=>{f.refunds++;return {txHash:'ae'.repeat(32)};}});
  const read=()=>f.db.prepare("SELECT payout_id,query_id,recipient,amount,status FROM presale_payouts WHERE kind='REFUND'").first();
  const original=await read();
  for (const offset of [12,24]) {
    await daemon.runOnce(now+offset);
    await stillQueued();
    assert.deepEqual(await read(),original);
    const meta=JSON.parse((await f.beat()).meta_json);
    assert.equal(meta.status,'degraded');
    assert.equal(meta.broadcastEnabled,false);
    assert.equal(meta.inventory.presale.refundReserveStatus,'SHORTFALL');
    assert.equal(meta.inventory.presale.reserve.pendingRefundCount,1);
  }
  assert.equal(f.refunds,0);
  balance=3000000000n;
  await daemon.runOnce(now+40);
  await daemon.runOnce(now+50);
  assert.equal(f.refunds,1);
  assert.equal((await read()).payout_id,original.payout_id);
  assert.equal((await read()).status,'SENT');
});
