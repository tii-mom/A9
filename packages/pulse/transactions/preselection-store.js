// Read and write intent only. There is no transaction client or account API here.
import {V15_GAS} from '../../../backend/src/vendor/v15-constants.js';

const starter = c=>c.sourceKind==='NEWBIE_FREE';
const valueOK = n=>typeof n==='string' && /^[1-9]\d{0,35}$/.test(n);
const tierOK = s=>typeof s==='string' && /^T[1-5]$/.test(s);
const validIdentity = c=>tierOK(c?.tier) && valueOK(c.faceValueRaw) &&
  typeof c.cardId==='string' && /^qc_[a-f0-9]{12}$/.test(c.cardId) &&
  typeof c.sourceKind==='string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(c.sourceKind) &&
  !['SAMPLE','UNKNOWN','UNDEFINED','NULL'].includes(c.sourceKind) && (!starter(c) || c.tier==='T1');

export function validPlanCard(c,wallet,config) {
  return !!wallet && validIdentity(c) && c.status==='OWNED' && c.lockedRoundId==null &&
    c.ownerUserId===wallet && c.ownerWalletKey===wallet &&
    c.faceValueRaw===config?.questCards?.tiers?.[c.tier]?.faceValueRaw;
}

export function sampleCards(config) {
  return ['T1','T2','T3','T4','T5'].map(tier=>({
    tier,cardId:'sample-'+tier,sourceKind:tier==='T1'?'NEWBIE_FREE':'SAMPLE',
    faceValueRaw:config?.questCards?.tiers?.[tier]?.faceValueRaw,
  })).filter(c=>valueOK(c.faceValueRaw));
}

// Retain no wallet, inventory, balance or status fields in a stored record.
const reference = ({tier,cardId,sourceKind,faceValueRaw})=>({tier,cardId,sourceKind,faceValueRaw});
export function ownedChoices(items,wallet,config) {
  if (!Array.isArray(items)) throw Error('UNAVAILABLE');
  const seen=new Set(), choices=[];
  for (const c of items) {
    if (!validPlanCard(c,wallet,config)) continue;
    if (seen.has(c.cardId)) throw Error('DUPLICATE');
    seen.add(c.cardId);
    choices.push(reference(c));
  }
  return choices;
}

export function selectionError(cards,extra) {
  if (cards.some(c=>c.cardId===extra.cardId)) return 'duplicate';
  if (cards.length>=3) return 'full';
  if (starter(extra) && cards.some(starter)) return 'starter';
}

function validDraft(plan,wallet) {
  if (!Array.isArray(plan?.cards) || !plan.cards.length || plan.cards.length>3 ||
      !(plan.mode==='sample' || plan.mode==='mine' && wallet)) return false;
  return plan.cards.every((c,i)=>{
    if (!tierOK(c?.tier) || !valueOK(c.faceValueRaw) || selectionError(plan.cards.slice(0,i),c)) return false;
    return plan.mode==='mine' ? validIdentity(c) :
      c.cardId==='sample-'+c.tier && c.sourceKind===(c.tier==='T1'?'NEWBIE_FREE':'SAMPLE');
  });
}

export function planTotal(cards) {
  return {principal:cards.reduce((sum,c)=>sum+BigInt(c.faceValueRaw),0n),
    attached:cards.length?BigInt(V15_GAS.STAKE_TOTAL_NANO):0n};
}

// The contract rounds the refund down. Each figure is an alternative outcome.
export function planLoss(principal,config,elapsedSeconds,exit=false) {
  const rate = exit ? config.earlyExitBurnBps :
    elapsedSeconds<config.earlyWindowSeconds ? config.failEarlyBurnBps : config.failLateBurnBps;
  return principal - principal * BigInt(10000-rate) / 10000n;
}

async function digest(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('');
}

export async function planSnapshot({wallet,config,surface=globalThis.document?.documentElement.dataset.surface,roundId=1}) {
  let key, original, storage;
  const network=config?.network;
  const scope='a9:plan:1:'+network+':'+surface+':'+roundId+':';
  if (roundId!==1 || config?.poolState?.currentRoundId>1 ||
      !['web','mini'].includes(surface) || !['mainnet','testnet'].includes(network)) return {fault:'scope'};
  try {
    key=scope+(wallet?await digest(scope+wallet):'guest');
    storage=localStorage;
    original=storage.getItem(key);
  } catch {return {fault:'blocked'};}

  // Compare the exact snapshot the user started editing, including under a
  // Web Lock when available. Two tabs must not silently replace one another.
  async function write(plan,current) {
    let next=null;
    if (plan) {
      if (!validDraft(plan,wallet) || plan.cards.some(c=>c.faceValueRaw!==config.questCards?.tiers?.[c.tier]?.faceValueRaw)) return 'invalid';
      const body=JSON.stringify({mode:plan.mode,cards:plan.cards.map(reference)});
      next=JSON.stringify([body,await digest(key+body)]);
    }
    const apply=()=>{
      // Return from inside the lock even when storage throws (e.g. quota).
      try {
        if (!current()) return 'inactive';
        if (storage.getItem(key)!==original) return 'conflict';
        if (next===null) storage.removeItem(key);
        else storage.setItem(key,next);
        if (storage.getItem(key)!==next) return 'blocked';
        original=next;
      } catch { return 'blocked'; }
    };
    const locks=globalThis.navigator?.locks;
    return locks ? locks.request(key,apply) : apply();
  }
  const snapshot={key,plan:null,write:(next,current=()=>true)=>write(next,current).catch(()=>'blocked')};
  if (original!==null) {
    try {
      if (original.length>2048) throw Error();
      const [body,checksum]=JSON.parse(original);
      // Detect corruption and accidental copies between account partitions.
      // This is never evidence of ownership. Opening always checks fresh cards.
      if (typeof body!=='string' || checksum!==await digest(key+body)) throw Error();
      const stored=JSON.parse(body);
      if (!validDraft(stored,wallet)) throw Error();
      snapshot.plan={mode:stored.mode,cards:stored.cards.map(reference)};
    } catch {snapshot.fault='corrupt';}
  }
  return snapshot;
}

export async function readPlan(options) {
  return (await planSnapshot(options)).plan ?? null;
}
