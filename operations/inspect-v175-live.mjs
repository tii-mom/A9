// No credential, signing, database or mutation path. All origins and RPC routes are fixed.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {TonCenterClient} from '../backend/src/toncenter.mjs';
import {normalizeTonAddress as address} from '../backend/src/ton-address.mjs';
import {parseBoc} from '../backend/src/ton-cell.mjs';
import {pinnedWalletAddress,jettonWalletStorageInitBits} from '../backend/src/v175/address.mjs';
import {V175_CODE} from '../backend/src/v175/constants.mjs';
import {decodeV175ControllerStorage,verifyV174CodeHash,TON_CHAIN_IDENTITIES,V174_TIMING_PROFILES} from '../backend/src/v174-chain-reader.mjs';
import {genesisPayload,multisigAddress} from '../backend/src/card-supply-anchor.mjs';
import {canonicalJson,sha256} from '../backend/src/card-supply-proof.mjs';
import {V175_FIXED_MAINNET as economics,buildOnchainMetadataCell} from './lib/v175-deployment.mjs';
import {readPublic,releaseBlockers} from './release-health.mjs';

const pinned = JSON.parse(readFileSync(new URL('./config/mainnet.roles.v175.json',import.meta.url)));
const {roles,contractInstances:{jettonMaster:master,roundController:controller}} = pinned;
const hash = 'a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f';
const digest = '8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05';
const icon = 'https://app.a9.lat/assets/token/a9-token-2048.png?v=88e69848d0fd001b';
const metadata = 'https://app.a9.lat/a9.json';
const count = n=>Number.isSafeInteger(n) && n>=0;
function check(ok, name) {
  if(!ok) throw new Error(name);
}
function raw(value) {
  check(typeof value==='string' && /^(0|[1-9][0-9]{0,38})$/.test(value),'AMOUNT');
  return BigInt(value);
}

// A sample is an observed scan cycle, never a poll of the same old heartbeat.
// Supply a stable fingerprint of both cursors if available. Without it we report age only.
export function diagnoseProgress(samples) {
  if(!Array.isArray(samples) || samples.length<3) return 'insufficient';
  const rows=samples.slice(-3);
  if(!rows.every(r=>r && count(r.at) && count(r.orders) && count(r.payouts) && count(r.oldestAgeSec)))
    return 'insufficient';
  if(!rows.every(r=>r.orders+r.payouts>0)) return 'idle-or-cleared';
  if(!rows.slice(1).every((r,i)=>r.at>rows[i].at && r.at-rows[i].at<=120)) return 'insufficient';
  if(!rows.slice(1).every((r,i)=>r.oldestAgeSec>rows[i].oldestAgeSec)) return 'no-growth';
  if(!rows.every(r=>typeof r.cursor==='string' && r.cursor.length>0)) return 'age-growing';
  return rows.every(r=>r.cursor===rows[0].cursor)?'stalled':'progress';
}

export function reconcile({state,budget,active,held,inventory,total}) {
  const funded=raw(budget.rewardFundedRaw)+raw(budget.teamFundedRaw);
  check(funded===raw(economics.totalPoolRaw) && budget.rewardFundedRaw===economics.rewardPoolRaw,'FUNDING');
  let floor=['poolRemainingRaw','teamPoolRemainingRaw','carryRaw','teamCarryRaw',
    'pendingBurnRaw','pendingTeamReleaseRaw'].reduce((s,k)=>s+raw(state[k]),0n);
  if(active) floor+=raw(active.rewardBudgetRaw)+raw(active.totalStakeRaw);
  check(count(state.currentRoundId) && held>=floor && (state.currentRoundId!==0 || held===funded && floor===funded),'CONTROLLER_RESERVE');
  check(inventory>=0n && held+inventory<=total && total<=raw(economics.totalSupplyRaw),'SUPPLY');
  // Settled tickets may still have unclaimed funds. Never infer individual liabilities from this floor.
  return {scope:state.currentRoundId===0?'pre-round exact':'reserve lower bound',
    floorRaw:String(floor),heldRaw:String(held),inventoryRaw:String(inventory),supplyRaw:String(total)};
}

// Sum indexed A9 transfers, not a fixed stock snapshot. Ambiguous movements
// need an operator to compare receipts, never an automatic adjustment.
export async function inventoryLedger(readPage, balance) {
  const hot=address(roles.presaleHotWallet);
  const seen=new Set();
  let credits=0n, debits=0n;
  for(let offset=0;offset<10000;offset+=100) {
    const rows=await readPage(offset);
    check(Array.isArray(rows) && rows.length<=100,'LEDGER_PAGE');
    for(const tx of rows){
      const id=tx?.transaction_hash;
      const from=address(tx?.source),to=address(tx?.destination);
      check(typeof id==='string' && id.length>0 && !seen.has(id) && tx.transaction_aborted===false &&
        address(tx.jetton_master)===address(master) && from && to && (from===hot || to===hot),'LEDGER_RECEIPT');
      seen.add(id);
      if(to===hot) credits+=raw(tx.amount);
      if(from===hot) debits+=raw(tx.amount);
    }
    if(rows.length<100){
      check(credits>0n && credits-debits===balance,'RECHECK_INDEX_AND_INVENTORY');
      return {transfers:seen.size,creditsRaw:String(credits),debitsRaw:String(debits)};
    }
  }
  throw Error('LEDGER_INCOMPLETE');
}

export function checkAnchor(d) {
  check(d?.batch?.batchId==='batch_1' && d.migrationRequired===false && Array.isArray(d.anchors),'BATCH');
  const entries=d.anchors.filter(a=>a?.anchorKind==='GENESIS_CAP_COMMITMENT'||a?.snapshotSeq===0||a?.chainTxHash===hash);
  const a=entries[0];
  check(entries.length===1 && a.anchorKind==='GENESIS_CAP_COMMITMENT' && a.batchId==='batch_1' &&
    a.snapshotSeq===0 && a.roundId===null && a.merkleRoot==='0'.repeat(64) &&
    a.payloadSha256===digest && a.chainTxHash===hash && a.anchoredAt===1797913142 &&
    a.anchorAddress===multisigAddress,'GENESIS');
}

function coins(boc) {
  const roots=parseBoc(boc),cell=roots[0];
  check(roots.length===1 && !cell.exotic,'CELL');
  const bits=Number(cell.readBits(0,4))*8;
  return {cell,amount:bits?cell.readBits(4,bits):0n,pos:4+bits};
}
async function publicData(path) {
  const b=await readPublic(path);
  check(b.ok===true && b.data && ![b,b.data].some(x=>x.stale||x.degraded) &&
    count(b.ts) && Math.abs(Date.now()-b.ts)<=30000,'PUBLIC');
  return b.data;
}
export async function inspect() {
  const tc=new TonCenterClient({apiBase:'https://toncenter.com/api/v2',v3ApiBase:'https://toncenter.com/api/v3',
    protocolVersion:'v17.5',testnet:false,minIntervalMs:2250,timeoutMs:14000,maxRetries:2,
    fetchImpl:(url,opts)=>{
      const u=new URL(url);
      check(u.origin==='https://toncenter.com' && (opts.method||'GET')==='GET' &&
        ['/api/v2/getMasterchainInfo','/api/v2/getAddressInformation','/api/v3/masterchainInfo','/api/v3/transactions','/api/v3/jetton/transfers'].includes(u.pathname),'READ_ONLY');
      return fetch(url,{...opts,redirect:'error',headers:{'User-Agent':'A9-Mainnet-ReadOnly/1.0'}});
    }});
  const info=async target=>{
    const res=await tc._request('/getAddressInformation?'+new URLSearchParams({address:target}),{method:'GET'});
    const x=res?.result;
    check(res?.ok===true && x?.state==='active' && !x.suspended && !x.frozen_hash &&
      x.block_id?.workchain===-1 && count(x.sync_utime) && Math.abs(x.sync_utime-Date.now()/1000)<=60,'ACCOUNT');
    return x;
  };
  const wallet=async owner=>{
    const account=await info(await pinnedWalletAddress({owner,jettonMaster:master}));
    await verifyV174CodeHash(account.code,V175_CODE.jettonWallet,'JettonWallet');
    const {cell,pos,amount}=coins(account.data);
    const expected=jettonWalletStorageInitBits({owner,jettonMaster:master}).slice(4);
    check(cell.bits===pos+expected.length && !cell.refs.length &&
      cell.readBits(pos,expected.length)===BigInt('0b'+expected),'WALLET_OWNER');
    return amount;
  };
  const mc=await tc._request('/getMasterchainInfo',{method:'GET'});
  check(mc?.ok && mc.result.init.workchain===-1 && mc.result.init.root_hash===TON_CHAIN_IDENTITIES.mainnet.initRootHash &&
    pinned.network==='mainnet' && pinned.protocolVersion==='v17.5','NETWORK');
  const jm=await info(master);
  await verifyV174CodeHash(jm.code,V175_CODE.jettonMaster,'JettonMaster');
  const {cell,pos,amount:total}=coins(jm.data);
  // MasterStorage has two address? fields. Both must be addr_none after permanent renunciation.
  check(cell.bits===pos+4 && cell.readBits(pos,4)===0n && cell.refs.length===1 &&
    await cell.refs[0].hashHex()===await buildOnchainMetadataCell(metadata).hashHex(),'AUTHORITY_OR_METADATA');
  const rc=await info(controller);
  await verifyV174CodeHash(rc.code,V175_CODE.roundController,'RoundController');
  const s=await decodeV175ControllerStorage(rc.data,{expectedMaster:address(master),nowSec:Math.floor(Date.now()/1000)+5,
    expectedTiming:{...V174_TIMING_PROFILES.regular,roleTimelockSeconds:172800}});
  check(s.keeper===address(multisigAddress) && s.roundOpener===s.keeper && s.treasury===address(roles.treasury) &&
    s.economics.teamWallet===address(roles.teamWallet) && s.economics.p0UsdE8===116000n &&
    s.economics.minStakeRaw===100000000000n && !s.auxFlags.pendingRoleUpdate && !s.auxFlags.failedPayouts,'GOVERNANCE');
  check(await s.walletCodeCell.hashHex()===V175_CODE.jettonWallet &&
    await s.ticketCodeCell.hashHex()===V175_CODE.stakeTicket,'CHILD_CODE');
  console.log('PASS mainnet code, roles, timing, mint authority and on-chain metadata');
  const held=await wallet(controller),inventory=await wallet(roles.presaleHotWallet);
  const movements=await inventoryLedger(async offset=>{
    const params=new URLSearchParams({owner_address:roles.presaleHotWallet,jetton_master:master,sort:'asc',offset,limit:100});
    return (await tc._requestV3('/jetton/transfers?'+params,{method:'GET'})).jetton_transfers;
  },inventory);
  console.log('PASS inventory movements',JSON.stringify(movements));
  const state=s.protocolState;
  const audit=reconcile({state,budget:s.rewardPoolBudget,active:s.poolSchedule.roundActive?s.getRound(state.currentRoundId):null,
    held,inventory,total});
  const cfg=await publicData('config');
  check(cfg.network==='mainnet' && cfg.protocolVersion==='v17.5' && cfg.contracts?.adminRenounced===true &&
    cfg.contracts.jettonMaster===master && cfg.contracts.roundController===controller && cfg.presaleHotWallet.address===roles.presaleHotWallet &&
    cfg.poolState?.dataAvailable===true && count(cfg.syncedAt) && Math.abs(cfg.syncedAt-Date.now())<=60000 &&
    ['currentRoundId','poolRemainingRaw','teamPoolRemainingRaw','carryRaw','teamCarryRaw','pendingBurnRaw','pendingTeamReleaseRaw']
      .every(k=>cfg.poolState[k]===state[k]) && Object.keys(V175_CODE).every(k=>cfg.contractCodeHashes[k]===V175_CODE[k]),'API_CHAIN_MATCH');
  console.log('PASS reserve reconciliation',JSON.stringify(audit));
  const get=async url=>{
    const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000),headers:{'User-Agent':'A9-Mainnet-ReadOnly/1.0'}});
    check(r.status===200,'METADATA_HTTP');
    return Buffer.from(await r.arrayBuffer());
  };
  const meta=await get(metadata);
  check(meta.equals(readFileSync(new URL('../packages/protocol/a9.json',import.meta.url))) &&
    JSON.parse(meta).image===icon && createHash('sha256').update(await get(icon)).digest('hex')===
    '88e69848d0fd001bfd0575b127ce8a16f833de5c6e246ad262ab66b66e6f0eb4','ICON');
  checkAnchor(await publicData('cards/supply-transparency'));
  check(await sha256(canonicalJson(genesisPayload()))===digest,'DIGEST');
  const receipt=await tc.verifySupplyAnchorTx({chainTxHash:hash,expectedSender:multisigAddress,
    expectedComment:'A9_CARD_V1:batch_1:GENESIS_CAP_COMMITMENT:0:'+digest});
  check(receipt.verified===true && receipt.txHash===hash && receipt.anchoredUtime===1797913142,'EXECUTION');
  console.log('PASS frozen icon and unique finalized genesis execution');
  const health=await readPublic('health');
  const errors=releaseBlockers(health);
  check(!errors.length,'HEALTH_'+errors.join('_'));
  const {pending,failed,ambiguous}=health.data.checks.payouts;
  console.log('PASS LIVE runner, alerts, refund OK',JSON.stringify({pending,failed,ambiguous,at:health.ts}));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  inspect().catch(e=>{
    console.error('BLOCK',/^[A-Z_]{1,80}$/.test(e.message)?e.message:'READ_OR_VERIFICATION_FAILED');
    process.exitCode=1;
  });
}
