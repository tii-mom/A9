import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {collectProductionPair} from '../transactions.mjs';
import {failureNotice} from './notices-mini.js';
import {V175_CODE} from '../../../backend/src/v175/constants.mjs';
import {accountReader} from './account-reader.js';

test('Mini defers trade and stake independently, reusing the host UI and retaining the signing checks', async t=>{
  const {mini,web}=await collectProductionPair();
  const live=String(mini.get('live.js')), desktop=String(web.get('live.js'));
  const trade=String(mini.get('account-actions.js')), stake=String(mini.get('stake-actions.js'));
  // Both entries import without an account, a document or a second UI bundle.
  const message=failureNotice({code:'BLIND_INVITE_SHORTAGE'},(_,en)=>en);
  assert.ok(message && live.includes(message));
  for (const [code,name] of [[trade,'renderCardsView'],[stake,'renderRoundView']]) {
    const entry=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
    assert.deepEqual(Object.keys(entry),[name]);
    assert.equal(typeof entry[name],'function');
    assert.ok(live.includes(name) && desktop.includes(name));
    assert.ok(!code.includes(message));
  }
  for (const [marker,expected,unused] of [
    ['/api/cards/stake-intent',stake,trade],
    ['MIN_CLAIM_VALUE',stake,trade],
    ['/api/cards/payment-intents',trade,stake],
  ]) {
    assert.ok(expected.includes(marker) && desktop.includes(marker) && !live.includes(marker) && !unused.includes(marker),marker);
  }
  for (const hash of Object.values(V175_CODE)) assert.ok(stake.includes(hash) && desktop.includes(hash));
  assert.doesNotMatch(trade+stake+live+desktop,/TicketClaimReq|OpenRound|RetryDepositAck/);
  const initial=gzipSync(live).length, cards=gzipSync(trade).length, stakes=gzipSync(stake).length;
  t.diagnostic(JSON.stringify({initial,cards,stakes,both:initial+cards+stakes}));
});

test('one failed view import never retries the other view or its work', async ()=>{
  const {promise,resolve}=Promise.withResolvers();
  let tradeCount=0,stakeCount=0;
  const trade=accountReader('data:text/javascript,export default import.meta.url;//?v=abc',()=>{
    tradeCount++;
    return Promise.reject(new Error('offline'));
  });
  const stake=accountReader('unused',()=>{stakeCount++;return promise});
  const waiting=stake(), failed=trade();
  assert.equal(failed,trade());
  await assert.rejects(failed,/offline/);
  assert.equal(stake(),waiting);
  assert.deepEqual([tradeCount,stakeCount],[1,1]);
  const retry=trade();
  assert.equal(retry,trade());
  assert.match((await retry).default,/\?v=abc#1$/);
  assert.equal(trade(),retry);
  resolve('ready');
  assert.equal(await stake(),'ready');
  assert.deepEqual([tradeCount,stakeCount],[1,1]);
});
