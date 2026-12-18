import assert from 'node:assert/strict';
import test from 'node:test';
import { TonCenterClient } from '../src/toncenter.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';

const hot = '0:' + '11'.repeat(32), buyer = '0:' + '22'.repeat(32), other = '0:' + '33'.repeat(32);
const sent = 'aa'.repeat(32), message = 'bb'.repeat(32), receipt = 'cc'.repeat(32), now = 1700000000;
const base64 = h => Buffer.from(h, 'hex').toString('base64');
const payout = { kind:'REFUND', payoutId:'fixture', queryId:'42', recipient:buyer, amount:'100',
  txHash:sent, status:'SENT', attempts:1, createdAt:now, updatedAt:now };
const transfer = { source:hot, destination:buyer, value:'100', bounced:false, bounce:false, hash:message };
const candidate = { ...transfer, comment:'refund:42', in_msg_tx_hash:base64(receipt), out_msg_tx_hash:base64(sent) };
const delivered = { hash:receipt, account:buyer, now:now+3, mc_block_seqno:7, finality:'finalized', emulated:false,
  description:{ aborted:false, compute_ph:{success:true,exit_code:0}, action:{success:true,result_code:0}, credit_ph:{credit:'100'} },
  in_msg:{ ...transfer, message_content:{decoded:{type:'text_comment',comment:'refund:42'}} } };

function fixture(t) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const f = { messages:[candidate], transactions:[delivered] };
  const client = new TonCenterClient({ apiBase:'https://fixture.invalid/api/v2', minIntervalMs:0, maxRetries:0,
    fetchImpl:async url => {
      const {pathname,searchParams} = new URL(url);
      if (pathname.endsWith('/messages')) {
        assert.equal(searchParams.get('source'),hot);
        assert.equal(searchParams.get('destination'),buyer);
        const offset = Number(searchParams.get('offset') || 0);
        return Response.json({ messages:f.messages.slice(offset, offset+Number(searchParams.get('limit'))), ...f.flags });
      }
      assert.equal(pathname,'/api/v3/transactions');
      if (searchParams.get('account') === hot) {
        assert.equal(searchParams.get('hash'),sent);
        return Response.json({ transactions:f.outgoing });
      }
      assert.equal(searchParams.get('account'),buyer);
      assert.equal(searchParams.get('hash'),receipt);
      return Response.json({ transactions:f.transactions });
    },
  });
  f.check = (p = payout, opts = {}) => client.verifyOutboundPayout(hot,p,{ nowSec:now+600,...opts });
  return f;
}
async function pending(f, opts = {}) {
  const result = await f.check(payout,opts);
  assert.equal(result.state,'PENDING', JSON.stringify(result));
  assert.equal(result.scanComplete,false);
}

test('refund links the exact sending transaction, memo, message and finalized buyer receipt', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.check(),{state:'CONFIRMED',txHash:receipt,matchedQueryId:'42',scanComplete:true});
  for (const patch of [
    {source:other}, {destination:other}, {comment:'refund:43'}, {comment:null},
    {out_msg_tx_hash:'dd'.repeat(32)}, {out_msg_tx_hash:null}, {hash:receipt}, {out_msg_tx_hash:receipt},
    {finality:'pending'}, {emulated:true}, {transaction_aborted:true}, {bounced:true}, {aborted:true},
    {trace_incomplete:true}, {in_msg_tx_hash:null}, {comment:'refund:43',bounced:true},
  ]) {
    f.messages = [{ ...candidate, ...patch }];
    await pending(f);
    await pending(f,{preflight:true});
  }
});

test('a partial or excess refund cannot count as absent or delivered after the normal timeout', async t => {
  const f = fixture(t);
  for (const value of ['99','101']) {
    f.messages = [{ ...candidate,value }];
    f.transactions = [{ ...delivered,in_msg:{ ...delivered.in_msg,value } }];
    await pending(f);
    await pending(f,{preflight:true});
  }
});

test('pending or contradictory execution, credit, and recipient evidence never closes an order', async t => {
  const f = fixture(t);
  for (const patch of [
    {finality:'pending'}, {emulated:'false'}, {now:now-600}, {trace_incomplete:true}, {account:other},
    {description:{aborted:false,compute_ph:{success:false,exit_code:3}}},
    {description:{aborted:false,compute_ph:{success:true,exit_code:9}}},
    {description:{aborted:false,action:{success:true,result_code:34}}},
    {description:{aborted:false,credit_ph:{credit:'99'}}},
    {description:{aborted:false,bounce:{type:'ok'}}},
    {in_msg:{...transfer,comment:'refund:99'}}, {in_msg:{...transfer,source:other}},
    {in_msg:{...transfer,value:'99'}}, {in_msg:{...transfer,bounced:true}},
  ]) {
    f.transactions = [{...delivered,...patch}];
    await pending(f);
  }
});

test('an uninitialized non-bounceable wallet requires an exact no_state credit', async t => {
  const f = fixture(t);
  const description = { aborted:true, compute_ph:{skipped:true,reason:'no_state'}, credit_ph:{credit:'100'} };
  f.transactions = [{...delivered,description}];
  assert.equal((await f.check()).state,'CONFIRMED');
  f.transactions = [{...delivered,description:{...description,credit_ph:{credit:'99'}}}];
  await pending(f);
});

test('a single-cell text body is valid evidence, conflicting decoded and raw refund memos are not', async t => {
  const f = fixture(t);
  const bits = Array.from(new TextEncoder().encode('refund:42'),b=>b.toString(2).padStart(8,'0')).join('');
  const body = await serializeBoc(cellFromBits('0'.repeat(32)+bits));
  f.messages = [{...candidate,comment:undefined,message_content:{body}}];
  assert.equal((await f.check()).state,'CONFIRMED');
  f.transactions = [{...delivered,in_msg:{...transfer,message_content:{body,decoded:{comment:'refund:43'}}}}];
  await pending(f);
  f.transactions = [delivered];
  f.messages = [{...candidate,message_content:{body,decoded:{comment:'refund:43'}}}];
  await pending(f);
});

test('conflicting hits across pages cannot settle on the first apparently valid refund', async t => {
  const f = fixture(t);
  f.messages = [candidate,{ ...candidate, hash:'dd'.repeat(32), in_msg_tx_hash:'ee'.repeat(32) }];
  await pending(f,{limit:1});
});

test('an ambiguous failure after sending waits for the recipient receipt without rebroadcast', async t => {
  const f = fixture(t);
  const db = await createMigratedSqliteD1();
  const store = new D1PresaleStore({ db,hotWalletAddress:hot,open:true });
  const order = await store.createOrderIntent(buyer,null,now,{skuId:'chest_bronze'});
  const at = order.expiresAt+1;
  const {action} = await store.ingestInbound({ txHash:'de'.repeat(32),from:buyer,to:hot,
    finality:'finalized',valueNano:order.payTonNano,memo:order.memo,utime:at },at);
  assert.equal(action,'REFUND');
  let sends = 0;
  f.messages = [];
  const callbacks = {
    verifier:(p,opts)=>f.check(p,{...opts,nowSec:at+600}),
    refundBroadcaster:async instruction=>{
      sends++;
      const value = instruction.tonNano;
      f.messages = [{...candidate,value,comment:instruction.memo,aborted:true}];
      f.transactions = [];
      return {txHash:sent};
    },
  };
  await store.processPayouts(at+1,callbacks);
  assert.equal(sends,1);
  await store.processPayouts(at+2,callbacks);
  assert.equal((await store.getOrder(order.orderId)).status,'REFUND_SENT');
  const [m] = f.messages;
  f.messages = [{...m,aborted:false}];
  await store.processPayouts(at+120,callbacks);
  assert.equal((await store.getOrder(order.orderId)).status,'REFUND_SENT');
  f.transactions = [{...delivered,now:at+121,description:{aborted:false},in_msg:{...transfer,value:m.value,comment:m.comment}}];
  await store.processPayouts(at+122,callbacks);
  const final = await store.getOrder(order.orderId);
  assert.equal(final.status,'REFUNDED');
  assert.equal(final.payoutTxHash,receipt);
  assert.equal(sends,1);
});

test('a full but empty index cannot authorize another payment after a broadcast', async t => {
  const f = fixture(t);
  f.messages = [];
  await pending(f);
  await pending(f,{preflight:true});
  for (const patch of [{status:'BROADCASTING'},{status:'RETRY',ambiguous:true}]) {
    const res = await f.check({...payout,txHash:null,...patch},{preflight:true});
    assert.equal(res.state,'PENDING');
    assert.equal(res.scanComplete,false);
  }
});

test('malformed index flags cannot turn an unknown first scan into send permission', async t => {
  const f = fixture(t);
  const fresh = {...payout,status:'PENDING',attempts:0,txHash:null};
  f.messages = [];
  for (const flags of [{ok:'false'},{success:0},{ok:false}]) {
    f.flags = flags;
    const res = await f.check(fresh,{preflight:true});
    assert.equal(res.state,'PENDING');
    assert.equal(res.scanComplete,false);
  }
  f.flags = {};
  assert.equal((await f.check(fresh,{preflight:true})).state,'NOT_FOUND');
});

test('inbound-only message index requires the signed wallet transaction and its exact outbound message', async t => {
  const f = fixture(t);
  const incoming = { ...candidate };
  delete incoming.out_msg_tx_hash;
  f.messages = [incoming];
  const out = { ...transfer, comment:'refund:42' };
  const sender = { ...delivered, account:hot, hash:sent, now, mc_block_seqno:6, out_msgs:[out] };
  f.outgoing = [sender];
  assert.equal((await f.check()).state,'CONFIRMED');
  for (const bad of [[], [sender,sender], ...[
    { hash:receipt }, { account:other }, { mc_block_seqno:9 }, { now:now+4 }, { finality:'pending' },
    { description:{aborted:true} }, { out_msgs:[] }, { out_msgs:[out,out] },
    ...[{source:other},{destination:other},{value:'101'},{hash:receipt},{bounced:true},{comment:'refund:41'}]
      .map(change=>({out_msgs:[{...out,...change}]})),
  ].map(change=>[{ ...sender, ...change }])]) {
    f.outgoing=bad;
    await pending(f);
  }
});
