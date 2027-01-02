import assert from 'node:assert/strict';
import {createApiRouter} from '../../src/api.mjs';
import {setup,network,seller,buyer} from '../inventory-fixture.mjs';
import {encodeTextCommentBoc} from '../../src/vendor/v15-tx.js';
// Local router and real SQLite ledger. Identity, runner, authorization and observation are test doubles.
export async function checkPeriodApi(db,authority,{batch,digest,sku},nowSec){
 const master='0:'+'a2'.repeat(32),origin='https://a9.lat';
 const env={A9_PUBLIC_ORIGIN:origin,A9_NETWORK:network,A9_REALM_EDITION:'f40',A9_PROTOCOL_VERSION:'v17.5',
  A9_PILOT_MODE:'allowlist',A9_PILOT_ALLOWLIST_WALLETS:buyer,A9_CARD_PERIOD_RECIPIENT:seller,
  A9_TEAM_WALLET_ADDRESS:seller,A9_PRESALE_HOT_WALLET_ADDRESS:seller,A9_REQUIRE_RUNNER_HEARTBEAT:'1',
  A9_JETTON_MASTER_ADDRESS:master,A9_WEB_CHECKOUT_APPROVED:'1',A9_ALLOWED_ORIGINS:'https://app.a9.lat',
  A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1'};
 const presale={ok:true,network,walletAddress:seller,jettonMaster:master,jettonWallet:'0:'+'b2'.repeat(32),walletLt:'12',
   a9Raw:'9000000000000000',a9AvailableRaw:'9000000000000000',gramAvailableNano:'600000000000',gramNano:'600000000000',fetchedAt:nowSec};
 const runnerHeartbeatReader=async()=>[{role:'payout_daemon',network,lastSeenAt:nowSec,
   meta:{executeLive:true,status:'ok',inventory:{presale},signerReady:true,walletMatched:true,broadcastEnabled:true}}];
 const stateStore={getProtocolState:()=>({syncedAt:nowSec*1000,dataAvailable:true})};
 const walletSessions={get:async()=>({accountId:buyer,walletKey:buyer,walletAddress:buyer,network:'-239'})};
 const route=createApiRouter({env,presaleEngine:setup(db,()=>0,'f40').sales,stateStore,runnerHeartbeatReader,walletSessions,periodAuthority:authority});
 const create='/api/presale/period',review='/api/wallet/signing-review';
 const fields={batch,digest,sku,walletAddress:buyer,qty:1};
 const ask=async(pathname=create,body=fields,extra={})=>(await route({method:'POST',pathname,body,nowSec,
  headers:{origin,'x-idempotency-key':'period-api-test',...extra}})).body;
 assert.equal((await ask()).error.code,'PERIOD_CLOSED');
 env.A9_CARD_PERIOD_CHECKOUT='1';env.A9_TEAM_WALLET_ADDRESS=buyer;
 assert.equal((await ask()).error.code,'PERIOD_CLOSED');
 env.A9_TEAM_WALLET_ADDRESS=seller;
 assert.equal((await ask(create,fields,{origin:'https://app.a9.lat',authorization:'Bearer '+'a'.repeat(64)})).error.code,'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA');
 const res=await ask();assert(res.ok,JSON.stringify(res));
 const o=res.data;
 const intent={action:'card_period',refId:o.id,transaction:{validUntil:o.expires,
   messages:[{address:seller,amount:o.total,payload:encodeTextCommentBoc('A9_CARDS:'+o.id)}]}};
 const ok=await ask(review,intent);
 assert.equal(ok.data?.intentId,'a9cards:'+o.id,JSON.stringify(ok));
 assert.equal((await ask(review,intent)).error.code,'PERIOD_REVIEW');
 return o;
}
