import test from 'node:test';
import assert from 'node:assert/strict';
import {TonCenterClient} from '../src/toncenter.mjs';
import {createV175ChainReader} from '../src/v175/chain-reader.mjs';
import {addr,rc,master,now,rpcFixture} from './helpers/v175-rpc.mjs';

test('browser fixture publishes a new synthetic block after 16 seconds but a stopped head still expires',async()=>{
  let clock=now, head=now;
  const tc=new TonCenterClient({apiBase:'https://rpc.invalid',protocolVersion:'v17.5',
    fetchImpl:()=>assert.fail('external network forbidden')});
  const rpc=await rpcFixture({simulatedBlockTime:()=>head});
  tc._request=rpc.request;
  const reader=createV175ChainReader({tonCenter:tc,network:'mainnet',roundController:rc,
    jettonMaster:master,teamWallet:addr('4'),nowSec:()=>clock});
  const first=await reader.readProtocolAndPool();
  clock+=16;
  await assert.rejects(reader.readProtocolAndPool(),/stale active round/);
  head=clock;
  const next=await reader.readProtocolAndPool();
  assert.ok(next.block.seqno>first.block.seqno);
  assert.notEqual(next.block.root_hash,first.block.root_hash);
  assert.equal(first.syncedAt,now*1000);
  assert.equal(next.syncedAt,head*1000);
  assert.equal(rpc.info.sync_utime,now);
  clock+=61;
  await assert.rejects(reader.readProtocolAndPool(),/stale sync time/);
});
