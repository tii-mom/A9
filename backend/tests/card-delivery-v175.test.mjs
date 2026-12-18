import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddressSliceBoc, TonCenterClient } from '../src/toncenter.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { encodeAddressBits, pinnedWalletAddress } from '../src/v175/index.mjs';

const sender = '0:' + '1'.repeat(64), recipient = '0:' + '2'.repeat(64), master = '0:' + '3'.repeat(64);
const now = 1788800000, memo = 'market:one';
const bits = (v, n) => BigInt(v).toString(2).padStart(n, '0');
async function sample({ comment = memo, inline = false } = {}) {
  const [from, to] = await Promise.all([sender, recipient].map(owner => pinnedWalletAddress({ owner, jettonMaster:master })));
  const payload = bits(0,32) + [...new TextEncoder().encode(comment)].map(b => bits(b,8)).join('');
  const base = bits(0x178d4519,32) + bits(45,64) + bits(1,4) + bits(100,8) + encodeAddressBits(sender)
    + encodeAddressBits(sender) + '0000';
  const cell = inline ? cellFromBits(base + '0' + payload) : cellFromBits(base + '1',[cellFromBits(payload)]);
  const msg = { source:from,destination:to,bounced:false,hash:'a'.repeat(64),message_content:{body:await serializeBoc(cell)} };
  const status = { finality:'finalized',emulated:false,trace_id:'b'.repeat(64),description:{aborted:false,
    compute_ph:{success:true,exit_code:0},action:{success:true,result_code:0}} };
  const sent = { ...status,hash:'c'.repeat(64),lt:'100',account:from,now,mc_block_seqno:10,
    in_msg:{source:sender,destination:from,bounced:false},out_msgs:[msg] };
  const received = { ...status,hash:'d'.repeat(64),lt:'101',account:to,now:now+1,mc_block_seqno:11,in_msg:structuredClone(msg) };
  const transfer = { transaction_hash:sent.hash,source:sender,destination:recipient,jetton_master:master,query_id:'45',
    amount:'100',transaction_now:now,comment:memo,transaction_aborted:false };
  const inbound = [received];
  const tc = new TonCenterClient({apiBase:'https://offline.invalid/api/v2',protocolVersion:'v17.5',fetchImpl:async()=>assert.fail()});
  tc._request = async () => ({ok:true,result:{last:{workchain:-1,seqno:12},
    init:{workchain:-1,root_hash:'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk='}}});
  tc.runGetMethod = async (_m,_method,[[,key]]) =>
    [['slice',{bytes:encodeAddressSliceBoc(key === encodeAddressSliceBoc(sender) ? from : to)}]];
  tc._requestV3 = async path => {
    if (path.startsWith('/jetton/')) return {jetton_transfers:[transfer]};
    if (path === '/masterchainInfo') return {last:{workchain:-1,global_id:-239,seqno:12}};
    if (path.startsWith('/transactionsByMessage?')) return {transactions:inbound};
    if (path.startsWith('/transactions?')) return {transactions:[sent]};
    throw Error(path);
  };
  const args = {senderAddress:sender,jettonMasterAddress:master,expectedTransfers:[{destination:recipient,minAmountRaw:'100',memo}],minUtime:now};
  return {sent,received,transfer,inbound,check:() => tc.verifyA9JettonTransfers(args)};
}

test('v17.5 card payments require a finalized debit and receipt with the same TEP-74 memo', async () => {
  for (const inline of [true,false]) {
    const f = await sample({inline});
    const positive = await f.check();
    assert.equal(positive.verified,true,JSON.stringify(positive));
    assert.equal(positive.matchedTransfers[0].receipt.recipientTxHash,f.received.hash);
    assert.equal((await (await sample({inline,comment:'market:other'})).check()).verified,false);
  }
  for (const mutate of [
    f=>f.inbound.pop(), f=>{f.transfer.jetton_master=recipient;}, f=>{f.sent.finality='pending';},
    f=>{f.received.emulated=true;}, f=>{f.transfer.emulated=true;}, f=>{f.received.in_msg.message_content.hash='e'.repeat(64);},
    f=>{f.received.trace_id='e'.repeat(64);}, f=>{f.transfer.transaction_now=null;},
    f=>{f.received.description.aborted=true;}, f=>{f.received.finality='pending';},
  ]) {
    const f = await sample();
    mutate(f);
    assert.equal((await f.check()).verified,false,String(mutate));
  }
});
