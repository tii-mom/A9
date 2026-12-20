// Loaded only by the disposable offline drill, never included in the image.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRunnerD1Client } from '../../../backend/src/d1-http-client.mjs';
import { createPayoutDaemon } from '../../../backend/src/payout-daemon.mjs';
import { leadership, supervise } from '../runtime.mjs';
const call = path => fetch('http://ledger.a9.internal/'+path).then(r=>r.json());
const ctrl = new AbortController();
process.once('SIGTERM',()=>ctrl.abort());
const db = createRunnerD1Client();
const leader = leadership(db,{ttl:10});
const hot = '0:'+'1'.repeat(64), master = '0:'+'2'.repeat(64), hash = 'bc'.repeat(32);
const {sends} = await call('boot');
const time = 1800000000 + (sends ? 310 : 3);
const daemon = createPayoutDaemon({
  db, executeFlag:true, logger:{},
  env:{ A9_NETWORK:'testnet', A9_PROTOCOL_VERSION:'v17.5', A9_PRESALE_OPEN:'1',
    A9_PRESALE_HOT_WALLET_NAME:'isolated', A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_JETTON_MASTER_ADDRESS:master, OPS_EXECUTE:'1', OPS_CONFIRM:'YES',
    A9_PRESALE_SCAN_START_UTIME:'1797727755', TONCENTER_API_BASE:'https://offline.invalid/api/v2' },
  signerCheck:async()=>({signerReady:true,actonVersion:'1.1.0',walletMatched:true,lastPreflightError:null}),
  tonCenter:{
    async fetchInboundTransfersSince(address,opts) {
      assert.equal(address,hot);
      assert.equal(opts.startUtime,1797727755);
      if (sends) {
        assert.equal(opts.cursorLt,'101');
        assert.equal(opts.cursorHash,hash);
        await call('resume');
      }
      return {transfers:opts.cursorLt ? [] : [await call('inbound')],scanComplete:true,reachedCursor:true,
        nextCursor:{lt:'101',hash}};
    },
    fetchAccountBalanceNano:async()=>3000000000n,
    fetchHotWalletInventoryState:async()=>({jettonWallet:'0:'+'4'.repeat(64),walletLt:'100',a9BalanceRaw:'9000000000000'}),
    fetchHotWalletPayoutDebitLt:async()=>'99',
  },
  presaleA9Broadcaster:leader.guard(async () => {
    await call('credit');
    // Crash after simulated delivery, before markPayoutSent. No real signer or chain here.
    process.exit(73);
  }),
  presaleRefundBroadcaster:async()=>assert.fail('unexpected refund'),
  payoutVerifier:async (p,opts) => {
    if (!sends) return {state:'NOT_FOUND',scanComplete:true};
    const txHash = 'aa'.repeat(32);
    return {state:'CONFIRMED',txHash,matchedQueryId:String(p.queryId),scanComplete:true,
      a9Receipt:{chainId:'-3',master,senderOwner:hot,recipientOwner:p.recipient,
        senderWallet:'0:'+'4'.repeat(64),recipientWallet:'0:'+'5'.repeat(64),queryId:String(p.queryId),
        amountRaw:String(p.amount),messageHash:'bb'.repeat(32),senderTxHash:'cc'.repeat(32),recipientTxHash:txHash}};
  },
});
let done=false;
const runOnce = async () => {
  if (done || !(await call('gate')).released) return {};
  const result = await daemon.runOnce(time);
  if (result.errors.length || result.presale?.errors?.length) throw Error('DRILL_TICK_FAILED');
  done = true;
  return result;
};
await supervise({daemon:{runOnce,state:daemon.state},leader,interval:300,signal:ctrl.signal,report:status=>{
  if (status === 'standby') void call('standby');
  console.log('drill',status);
}});
