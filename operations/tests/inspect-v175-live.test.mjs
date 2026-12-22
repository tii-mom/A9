import test from 'node:test';
import assert from 'node:assert/strict';
import {inventoryLedger,checkAnchor,diagnoseProgress,reconcile} from '../inspect-v175-live.mjs';
import {multisigAddress} from '../../backend/src/card-supply-anchor.mjs';

test('a decrease in hot stock is normal, treasury reserves and supply still reconcile',()=>{
  const state={currentRoundId:0,poolRemainingRaw:'7000000000000000000',teamPoolRemainingRaw:'1200000000000000000',
    carryRaw:'0',teamCarryRaw:'0',pendingBurnRaw:'0',pendingTeamReleaseRaw:'0'};
  const budget={rewardFundedRaw:state.poolRemainingRaw,teamFundedRaw:state.teamPoolRemainingRaw};
  const row={state,budget,total:10000000000000000000n,held:8200000000000000000n,inventory:9998500000000000n};
  assert.equal(reconcile(row).scope,'pre-round exact');
  assert.throws(()=>reconcile({...row,held:row.held-1n}));
  assert.throws(()=>reconcile({...row,total:row.held}));
  state.currentRoundId=1;
  const active={totalStakeRaw:'50',rewardBudgetRaw:'5'};
  assert.throws(()=>reconcile({...row,active}));
  assert.equal(reconcile({...row,held:row.held+55n,active}).scope,'reserve lower bound');
});
test('only one exact genesis in the public list',()=>{
  const a={anchorKind:'GENESIS_CAP_COMMITMENT',snapshotSeq:0,batchId:'batch_1',roundId:null,merkleRoot:'0'.repeat(64),
    payloadSha256:'8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05',
    chainTxHash:'a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f',
    anchoredAt:1797913142,anchorAddress:multisigAddress};
  const verify=anchors=>checkAnchor({batch:{batchId:a.batchId},migrationRequired:false,anchors});
  verify([a]);
  for(const entries of [[],{},[a,a],[{...a,anchoredAt:a.anchoredAt+1}],[{...a,snapshotSeq:'0'}],[{...a,chainTxHash:'0'.repeat(64)}]])
    assert.throws(()=>verify(entries));
});
test('stall requires three distinct cycles with pending work, aging and frozen cursors',()=>{
  const rows=[1,2,3].map(n=>({at:60*n,orders:1,payouts:0,oldestAgeSec:60*n,cursor:'same'}));
  assert.equal(diagnoseProgress(rows),'stalled');
  assert.equal(diagnoseProgress(rows.map(r=>({...r,orders:0,payouts:1}))),'stalled');
  for(const patch of [{orders:0},{at:120},{at:900},{cursor:'moved'},{cursor:null},{oldestAgeSec:120}]){
    assert.notEqual(diagnoseProgress([...rows.slice(0,2),{...rows[2],...patch}]),'stalled');
  }
  assert.notEqual(diagnoseProgress(rows.slice(1)),'stalled');
});

test('inventory ties to indexed movements, rejecting missing, duplicated and ambiguous records',async()=>{
  const {readFileSync}=await import('node:fs');
  const {roles,contractInstances}=JSON.parse(readFileSync(new URL('../config/mainnet.roles.v175.json',import.meta.url)));
  const credit={transaction_hash:'in',transaction_aborted:false,amount:'50',source:roles.teamWallet,
    destination:roles.presaleHotWallet,jetton_master:contractInstances.jettonMaster};
  const debit={...credit,transaction_hash:'out',source:credit.destination,destination:credit.source,amount:'5'};
  const verify=rows=>inventoryLedger(async()=>rows,45n);
  assert.equal((await verify([credit,debit])).transfers,2);
  for(const rows of [[],null,[credit],[credit,credit,debit],[credit,{...debit,transaction_aborted:true}],
    [credit,{...debit,jetton_master:roles.teamWallet}]]) await assert.rejects(verify(rows));
});
