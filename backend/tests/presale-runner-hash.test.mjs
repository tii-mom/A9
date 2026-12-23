import test from 'node:test';
import assert from 'node:assert/strict';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';

const HOT = '0:' + '11'.repeat(32);
const HEX = 'ab'.repeat(32);
const B64 = Buffer.from(HEX,'hex').toString('base64');
const quiet = {log(){},error(){}};

test('malformed inbound hash halts the cursor and all release or payout work', async () => {
  let saved = 0, released = 0, queued = 0, paid = 0;
  const runner = new PresalePayoutRunner({
    execute:true, logger:quiet,
    engine:{ hotWalletAddress:HOT, repo:{
      getScanCursor:async()=>({lt:'300',hash:HEX}), saveScanCursor:async()=>{saved++},
    }, ingestInbound:async()=>({action:'REJECT',reason:'bad_tx_hash_encoding'}),
      releaseExpiredOrRefundedReservations:async()=>{released++}, queueConfirmedPayouts:async()=>{queued++},
      processPayouts:async()=>{paid++; return {broadcast:0,retry:0,review:0,errors:[]}},
      processReferralCredits:async()=>({credited:0,review:0}),
    },
    tonCenter:{fetchInboundTransfersSince:async()=>({transfers:[{txHash:'invalid',lt:'301'}],nextCursor:{lt:'301',hash:'invalid'},reachedCursor:true,scanComplete:true,canAdvanceCursor:true})},
    a9Broadcaster:async()=>{},tonRefundBroadcaster:async()=>{},
  });
  const result=await runner.tick(1700000000);
  assert.equal(result.rejected,1);
  assert.equal(result.errors[0].code,'INBOUND_HASH_ENCODING_REQUIRES_RECONCILIATION');
  assert.equal(saved+released+queued+paid,0);
});

test('cursor accepts equivalent full hex and Base64 spellings', async () => {
  const tc = new TonCenterClient({apiBase:'https://toncenter.com/api/v2',apiKey:'x',maxRetries:0,minIntervalMs:0});
  tc._verifiedPaymentHead = async () => 12;
  tc._requestV3 = async () => ({transactions:[{
    lt:'300',hash:B64,mc_block_seqno:10,now:1700000000,
    in_msg:{source:HOT,destination:HOT,value:'1',bounced:false},
  }]});
  const r=await tc.fetchInboundTransfersSince(HOT,{cursorLt:'300',cursorHash:HEX});
  assert.deepEqual(r.transfers,[]);
  assert.equal(r.reachedCursor,true);
});

test('cursor rejects a genuinely different hash', async () => {
  const tc = new TonCenterClient({apiBase:'https://toncenter.com/api/v2',apiKey:'x',maxRetries:0,minIntervalMs:0});
  tc._verifiedPaymentHead = async () => 12;
  tc._requestV3 = async () => ({transactions:[{lt:'300',hash:'cd'.repeat(32),mc_block_seqno:10,now:1700000000,in_msg:{source:HOT,value:'1'}}]});
  await assert.rejects(tc.fetchInboundTransfersSince(HOT,{cursorLt:'300',cursorHash:HEX}),/cursor hash mismatch/);
});
