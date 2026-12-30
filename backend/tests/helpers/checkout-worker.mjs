// A fresh ledger with no external IO. Use actual Worker dispatch, challenge,
// session, quote, review, and payout code. Replace only transport and signer.
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initLocal} from '../../db/init-local.mjs';
import {createSqliteFileD1} from '../../src/d1-http-client.mjs';
import worker from '../../src/cf-worker.mjs';
import {TonCenterClient} from '../../src/toncenter.mjs';
import {createPayoutDaemon} from '../../src/payout-daemon.mjs';
import {makeV5R1Wallet,signTonProof,TEST_BOT_TOKEN} from './test-env.mjs';
import {signTelegramInitData} from '../../src/auth.mjs';
import {rpcFixture,addr,rc,master} from './v175-rpc.mjs';
import {pinnedWalletAddress} from '../../src/v175/address.mjs';
import {reconcile} from '../../../operations/reconcile.mjs';
import {openReadOnly} from '../../../operations/lib/db.mjs';

export async function isolatedCheckout(t,{simulatedBlockTime,formatTransfer=tx=>tx,teamAddress,
  chestRewardVersion='fixed-2x-v1'}={}) {
  const time = Math.floor(Date.now()/1000);
  const dir=mkdtempSync(join(tmpdir(),'a9-checkout-'));
  const file=join(dir,'db.sqlite');
  initLocal(file);
  const DB=createSqliteFileD1(file);
  t.after(()=>{DB.close();rmSync(dir,{recursive:true,force:true});});
  const buyer=await makeV5R1Wallet({network:'-239'});
  const wallet=buyer.address;
  const hot=addr('7');
  const jettonWallet=await pinnedWalletAddress({owner:hot,jettonMaster:master});
  const recipientWallet=await pinnedWalletAddress({owner:wallet,jettonMaster:master});
  const vars=readFileSync(new URL('../../wrangler.toml',import.meta.url),'utf8').split('[env.production.vars]')[1].split(/^\[/m)[0];
  const prodVars=Object.fromEntries([...vars.matchAll(/^(\w+) = "([^"]*)"/gm)].map(m=>[m[1],m[2]]));
  // D-01/D-02: this harness tests pre-stage feature behaviour by overriding individual
  // gates; remove the new stage/live-funds pair so the env is a legacy (pre-stage) one.
  // The stage matrix itself is covered by backend/tests/live-funds.test.mjs.
  delete prodVars.A9_LAUNCH_STAGE;
  delete prodVars.A9_LIVE_FUNDS_ENABLED;
  const env={...prodVars,DB,
    // Keep six-tier migration fixtures independent from the live catalog.
    A9_CHEST_REWARD_VERSION:chestRewardVersion,
    // The production template defaults to read-only; this isolated harness explicitly tests live checkout.
    A9_PUBLIC_READ_ONLY:'0',
    A9_PRESALE_HOT_WALLET_ADDRESS:hot,A9_TEAM_WALLET_ADDRESS:addr('4'),A9_PILOT_ALLOWLIST_WALLETS:wallet,
    A9_JETTON_MASTER_ADDRESS:master,A9_ROUND_CONTROLLER_ADDRESS:rc,A9_PRESALE_OPEN:'1',
    A9_WEB_CHECKOUT_APPROVED:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'0',
    // D-13: mini (bearer) checkout now requires a wallet↔Telegram binding established by a real
    // HMAC-verified initData at login. This fixture token signs only test initData.
    A9_BOT_TOKEN:TEST_BOT_TOKEN};
  const rpc=await rpcFixture({simulatedBlockTime,teamAddress});
  // Each new ledger gets its own fixed RPC observation, aged normally thereafter.
  rpc.info.sync_utime=time;
  t.mock.method(TonCenterClient.prototype,'_request',rpc.request);
  const readState=TonCenterClient.prototype.fetchWalletAccountState;
  t.mock.method(TonCenterClient.prototype,'fetchWalletAccountState',async function(key){
    return key===wallet ? {state:'uninitialized'} : readState.call(this,key);
  });
  t.mock.method(TonCenterClient.prototype,'fetchUserPortfolio',async owner=>({
    walletAddress:owner,jettonWallet:recipientWallet,a9BalanceRaw:'1000000000001',balanceAvailable:true,
    tickets:[],ticketsAvailable:true}));
  t.mock.method(globalThis,'fetch',()=>assert.fail('external network blocked'));
  const inventory={presale:{ok:true,network:'mainnet',walletAddress:hot,jettonMaster:master,jettonWallet,walletLt:'100',
    a9Raw:'9000000000000000',a9AvailableRaw:'9000000000000000',gramNano:'600000000000',gramAvailableNano:'600000000000',fetchedAt:time}};
  await DB.prepare('INSERT INTO runner_heartbeats(runner_id,role,network,last_seen_at,meta_json) VALUES(?,?,?,?,?)')
    .bind('isolated','payout_daemon','mainnet',time,JSON.stringify({status:'ok',executeLive:true,inventory,
      signerReady:true,walletMatched:true,broadcastEnabled:true,blindBoxV3:true,blindBoxVaultV1:true,singularityT5:true,realmRewardsV10:true,
      checkoutRunnerVersion:'a9-v175-r4-lease-v1',checkoutLeaseEpoch:1})).run();
  // A synthetic, independent lease in the private fixture. Production has no test exception.
  await DB.prepare("INSERT INTO runner_leases VALUES('container:isolated','local-only',?,?,1)")
    .bind(time+600,time).run();
  const http = async (url,options,dispatch=worker) => {
    assert.equal(new URL(url).origin,'https://api.a9.lat');
    const headers=new Headers(options.headers);
    if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip','192.0.2.10');
    return dispatch.fetch(new Request(url,{...options,headers}),env);
  };
  // D-13: app.a9.lat (mini/bearer) logins pass a freshly signed Telegram initData through the
  // real verify path, so the wallet gets a verified Telegram binding. Pass {telegramUserId:null}
  // to simulate an ordinary browser that has no Telegram identity (mini checkout must be refused).
  function transport(origin, {telegramUserId = origin === 'https://app.a9.lat' ? '7001' : null, initData = undefined,dispatch=worker} = {}) {
    let cookie = '';
    return async (path,options={})=>{
      const headers=new Headers(options.headers);
      headers.set('origin',origin);
      if (options.credentials==='include' && cookie) headers.set('cookie',cookie);
      let outgoing={...options,headers};
      if (telegramUserId && String(path).includes('/api/auth/ton-proof/verify') && typeof options.body==='string') {
        const verifyBody=JSON.parse(options.body);
        verifyBody.telegramInitData = initData !== undefined
          ? String(initData)
          : await signTelegramInitData({
              auth_date:Math.floor(Date.now()/1000),
              user:{id:Number(telegramUserId),first_name:'fixture'},
            }, TEST_BOT_TOKEN);
        outgoing={...outgoing,body:JSON.stringify(verifyBody)};
      }
      const response=await http(new URL(path,'https://api.a9.lat'),outgoing,dispatch);
      const token=response.headers.get('set-cookie');
      if (options.credentials==='include' && token) cookie=token.split(';')[0];
      if (!response.ok) t.diagnostic(new URL(path,'https://api.a9.lat').pathname+' '+JSON.stringify((await response.clone().json()).error));
      return response;
    };
  }
  const account={address:wallet,chain:'-239',publicKey:buyer.pubHex,walletStateInit:buyer.stateInit};
  const connect=origin=>async payload=>({account,connectItems:{tonProof:{proof:await signTonProof(buyer,
    {payload,domain:new URL(origin).host,timestamp:Math.floor(Date.now()/1000)})}}});
  let sends=0, deliver, payments=0;
  const trace = (label,n) => label.repeat(30) + n.toString(16).padStart(4,'0');
  async function settle(order) {
    const tick=Math.floor(Date.now()/1000);
    // D-03: new orders pay teamWallet (the order quote's payTo), not the hot wallet.
    const transfer=formatTransfer({txHash:order.quantity ? trace('bc',++payments) : 'bc'.repeat(32),from:wallet,to:order.payTo,valueNano:order.payTonNano,
      utime:tick,finality:'finalized',mcBlockSeqno:2,memo:order.memo});
    const tc={fetchInboundTransfersSince:async()=>({transfers:[transfer],scanComplete:true,reachedCursor:true}),
      fetchAccountBalanceNano:async()=>600000000000n,fetchHotWalletInventoryState:async()=>({
        jettonWallet,walletLt:'100',a9BalanceRaw:'9000000000000000'}),fetchHotWalletPayoutDebitLt:async()=>'99'};
    let confirmed=false;
    const daemon=createPayoutDaemon({db:DB,env:{...env,TONCENTER_API_BASE:'https://rpc.invalid',CLOUDFLARE_ACCOUNT_ID:'isolated',
      CLOUDFLARE_D1_DATABASE_ID:'isolated',CLOUDFLARE_API_TOKEN:'isolated',A9_PRESALE_HOT_WALLET_NAME:'isolated',
      OPS_EXECUTE:'1',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'},tonCenter:tc,executeFlag:true,
      presaleA9Broadcaster:async()=>{sends++; if (!order.quantity) assert.equal(sends,1);
        return {txHash:order.quantity ? trace('ab',sends) : 'ab'.repeat(32)};},
      presaleRefundBroadcaster:async()=>assert.fail('unexpected refund'),
      payoutVerifier:async(p,opts)=>confirmed ? {state:'CONFIRMED',scanComplete:true,matchedQueryId:String(p.queryId),txHash:order.quantity ? trace('de',sends) : 'de'.repeat(32),
        a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:wallet,senderWallet:jettonWallet,recipientWallet,
          queryId:String(p.queryId),amountRaw:p.amount.toString(),messageHash:order.quantity ? trace('34',sends) : '34'.repeat(32),senderTxHash:order.quantity ? trace('ab',sends) : 'ab'.repeat(32),recipientTxHash:order.quantity ? trace('de',sends) : 'de'.repeat(32)}}
        : opts?.preflight ? {state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'}});
    const before = sends;
    const first=await daemon.runOnce(tick+2);
    if (order.quantity) {
      assert.equal(sends,before,'sealed purchase sent funds');
      const saved=await DB.prepare('SELECT status,last_error FROM presale_orders WHERE order_id=?').bind(order.orderId).first();
      assert.equal(saved?.status,'BOX_STORED',JSON.stringify([saved,first.presale.errors]));
      let clock=tick+5;
      deliver=async()=>{
        const start=sends;
        confirmed=false;
        const sent=await daemon.runOnce(clock);
        assert.equal(sends,start+1,JSON.stringify(sent.presale));
        confirmed=true;
        const done=await daemon.runOnce(clock+20);
        await daemon.runOnce(clock+40);
        assert.equal(sends,start+1,JSON.stringify(done.presale));
        clock+=50;
        await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'").run();
        return done;
      };
      return;
    }
    assert.equal(sends,1,JSON.stringify(first.presale.errors));
    confirmed=true;
    await daemon.runOnce(tick+20);
    await daemon.runOnce(tick+40);
    assert.equal(sends,1);
    const db=openReadOnly(file);
    try {
      const result=reconcile(db,{network:'mainnet',nowMs:(tick+41)*1000});
      assert.deepEqual(result.anomalies,[]);
    } finally { db.close(); }
  }
  return {file,DB,env,wallet,account,connect,http,transport,settle,deliverBoxes:()=>deliver()};
}
