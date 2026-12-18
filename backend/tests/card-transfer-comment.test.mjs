import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';

const sender = '0:' + 'aa'.repeat(32), recipient = '0:' + 'cc'.repeat(32);
const master = '0:' + '99'.repeat(32);
const memo = 'fuse:T1:4043320012012012012012012';
function payload(text, op = 0) {
  const b = Buffer.concat([Buffer.from([0, 0, 0, op]), Buffer.from(text)]);
  return Buffer.concat([Buffer.from('b5ee9c720101010100','hex'), Buffer.from([b.length+2,0,0,2*b.length]), b]).toString('base64');
}
function transfer(id, amount, changes = {}) {
  return { query_id: String(id), source: sender, destination: recipient, jetton_master: master,
    transaction_hash: String(id).repeat(64), transaction_now: 1750000001, transaction_aborted: false,
    amount, forward_payload: payload(memo), decoded_forward_payload: { '@type':'text_comment', comment:memo }, ...changes };
}
async function verify(rows, amounts = ['5000000000']) {
  const tc = new TonCenterClient({apiBase:'https://testnet.toncenter.com/api/v2',testnet:true,minIntervalMs:0,
    fetchImpl:async()=>Response.json({jetton_transfers:rows})});
  const expectedTransfers = amounts.map(n=>({destination:recipient,minAmountRaw:n,exactAmountRaw:n,memo}));
  return tc.verifyA9JettonTransfers({senderAddress:sender,jettonMasterAddress:master,expectedTransfers,minUtime:1750000000});
}

test('v3 card payment reads the TEP-74 forward comment and checks decoded values', async()=>{
  for (const changes of [{},{decoded_forward_payload:null},{forward_payload:null},
    {decoded_forward_payload:{decoded:{comment:memo}}}]) {
    assert.equal((await verify([transfer(1,'5000000000',changes)])).verified,true);
  }
});

test('different representations must agree and a malformed raw payload cannot be ignored', async()=>{
  for (const changes of [{forward_payload:'not-a-boc'}, {forward_payload:payload(memo,1)},
    {decoded_forward_payload:{comment:'other'}}, {forward_payload:payload('other')},
    {comment:'other'}, {decoded_payload:{comment:'other'}}, {forward_payload:payload(' '+memo)},
    {forward_payload:null,decoded_forward_payload:null}]) {
    assert.equal((await verify([transfer(1,'5000000000',changes)])).verified,false);
  }
});

test('two payments to the same wallet require separate amounts and unique transactions', async()=>{
  const legs = ['9600000000','400000000'];
  const a = transfer(1,legs[0]), b = transfer(2,legs[1]);
  assert.deepEqual((await verify([b,a],legs)).txHashes,[a.transaction_hash,b.transaction_hash]);
  assert.equal((await verify([a],legs)).partialMatch,true);
  assert.equal((await verify([a,{...b,transaction_hash:a.transaction_hash}],legs)).verified,false);
});
