import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildV15ConfigPayload} from '../../../backend/src/v15-indexer.mjs';
import {QUEST_CARD_TIERS} from '../../../backend/src/quest-card-engine.mjs';
import {V15_GAS} from '../../../backend/src/vendor/v15-constants.js';
import {sampleCards,planLoss,planTotal,ownedChoices,selectionError,planSnapshot,readPlan,validPlanCard} from './preselection-store.js';

const wallet='0:'+'4'.repeat(64);
const other='0:'+'3'.repeat(64);
const config=buildV15ConfigPayload({A9_PROTOCOL_VERSION:'v17.5',A9_NETWORK:'mainnet'},{currentRoundId:0,syncedAt:1});
config.questCards={tiers:QUEST_CARD_TIERS};
const sample=sampleCards(config);
const owned=(n,tier='T1',sourceKind='CHEST')=>({
  cardId:'qc_'+String(n).padStart(12,'0'),tier,sourceKind,faceValueRaw:QUEST_CARD_TIERS[tier].faceValueRaw,
  ownerUserId:wallet,ownerWalletKey:wallet,status:'OWNED',
});
const base={surface:'web',config};
function store(t) {
  const map=new Map();
  const saved=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{value:{
    getItem:key=>map.get(key)??null,
    setItem:(key,v)=>map.set(key,v),
    removeItem:key=>map.delete(key),
  },configurable:true});
  t.after(()=>saved?Object.defineProperty(globalThis,'localStorage',saved):delete globalThis.localStorage);
  return map;
}

test('A9-13/14 · sample tiers use raw units and attach once',()=>{
  assert.equal(sample.length,5);
  assert.deepEqual(planTotal([]),{principal:0n,attached:0n});
  assert.deepEqual(planTotal([sample[0]]),{principal:100000000000n,attached:300000000n});
  const cards=sample.slice(0,3);
  assert.deepEqual(planTotal(cards),{principal:11100000000000n,attached:BigInt(V15_GAS.STAKE_TOTAL_NANO)});
  assert.equal(selectionError(cards,sample[3]),'full');
  assert.deepEqual(cards,sample.slice(0,3));
  assert.equal(sampleCards({...config,questCards:{tiers:{T1:{faceValueRaw:'123456789123'}}}})[0].faceValueRaw,'123456789123');
});

test('A9-15/16 · reject bad owner, source, amount, stale status and duplicate ID, not matching tier',()=>{
  const a=owned(1), b=owned(2), c=owned(3,'T1','NEWBIE_FREE'), d={...owned(4,'T1','NEWBIE_FREE'),tradable:true};
  for(const patch of [{ownerUserId:other},{ownerWalletKey:other},{ownerWalletKey:null},{ownerWalletKey:''},{lockedRoundId:1},{status:'LISTED'},
    {status:'CONSUMED'},{status:'FROZEN'},{tier:'T7'},{sourceKind:null},{sourceKind:''},{sourceKind:'SAMPLE'},
    {sourceKind:'UNDEFINED'},{sourceKind:'UNKNOWN'},{sourceKind:'NULL'},
    {cardId:'sample-T1'},{faceValueRaw:'1000000'},{faceValueRaw:1},{tier:'T2',sourceKind:'NEWBIE_FREE'}]) {
    assert.equal(validPlanCard({...a,...patch},wallet,config),false);
  }
  const choices=ownedChoices([a,b,c,d],wallet,config);
  assert.equal(choices.length,4);
  assert.equal(selectionError([a],b),undefined);
  assert.equal(selectionError([a],a),'duplicate');
  assert.equal(selectionError([c],d),'starter');
  assert.equal(selectionError([d],c),'starter');
  assert.throws(()=>ownedChoices([a,a],wallet,config),/DUPLICATE/);
  assert.throws(()=>ownedChoices(null,wallet,config),/UNAVAILABLE/);
  assert.deepEqual(ownedChoices([a],other,config),[]);
  assert.deepEqual(ownedChoices([],wallet,config),[]);
});

test('A9-17 · max combination, independent loss cases and second boundary',()=>{
  const cards=[1,2,3].map(i=>owned(i,'T5'));
  const {principal,attached}=planTotal(cards);
  assert.equal(principal,3000000000000000n);
  assert.equal(attached,300000000n);
  assert.equal(planLoss(principal,config,21599),150000000000000n);
  assert.equal(planLoss(principal,config,21600),300000000000000n);
  assert.equal(planLoss(principal,config,21600,true),450000000000000n);
  assert.equal(planLoss(101n,config,0),6n);
});

test('A9-18/19 · intent is local, save and clear read back, editing alone does not mutate',async t=>{
  const map=store(t);
  const draft=await planSnapshot(base);
  for (const cards of [[],sample.slice(0,4),[sample[0],sample[0]],[sample[1],owned(1)]]) {
    assert.equal(await draft.write({mode:'sample',cards}),'invalid');
  }
  assert.equal(map.size,0);
  const original={mode:'sample',cards:sample.slice(0,1)};
  assert.equal(await draft.write(original),undefined);
  assert.equal(map.size,1);
  const editing=await readPlan(base);
  editing.cards.push(sample[1],sample[2]);
  assert.deepEqual(await readPlan(base),original);
  assert.equal(await draft.write(editing),undefined);
  assert.deepEqual(await readPlan(base),editing);
  assert.equal(await draft.write(null),undefined);
  assert.equal(map.size,0);
});

test('A9-20 · storage denial, silent write failure, quota, corruption, concurrent change',async t=>{
  const map=store(t);
  const a=await planSnapshot(base), b=await planSnapshot(base);
  const plan={mode:'sample',cards:sample.slice(0,1)};
  const another={mode:'sample',cards:sample.slice(0,2)};
  assert.equal(await a.write(plan),undefined);
  assert.equal(await b.write(another),'conflict');
  assert.deepEqual(await readPlan(base),plan);
  localStorage.setItem=()=>{};
  assert.equal(await a.write(another),'blocked');
  localStorage.setItem=()=>{throw Error('quota')};
  assert.equal(await a.write(another),'blocked');
  assert.deepEqual(await readPlan(base),plan);
  for (const invalid of [map.get(a.key).replace('100000000000','200000000000'),'[','x'.repeat(2050),'{}']) {
    map.set(a.key,invalid);
    assert.equal((await planSnapshot(base)).fault,'corrupt');
    assert.equal(await readPlan(base),null);
  }
  localStorage.getItem=()=>{throw Error('Denied')};
  assert.equal((await planSnapshot(base)).fault,'blocked');
});

test('A9-21 · account, device storage, app, network and round partitions. No profile or raw wallet saved',async t=>{
  const map=store(t);
  const owner={...base,wallet};
  const signed=await planSnapshot(owner);
  const cards=ownedChoices([owned(1),owned(2)],wallet,config);
  const mine={mode:'mine',cards};
  assert.equal(await signed.write(mine,()=>false),'inactive');
  assert.equal(map.size,0);
  assert.equal(await signed.write(mine),undefined);
  assert.ok(!JSON.stringify([...map]).includes(wallet));
  assert.equal(await (await planSnapshot(base)).write(mine),'invalid');
  assert.deepEqual(await readPlan(owner),mine);
  for (const opts of [base,{...owner,wallet:other},{...owner,surface:'mini'},
    {...owner,config:{...config,network:'testnet'}},{...owner,roundId:2},
    {...owner,config:{...config,poolState:{currentRoundId:2}}}]) assert.equal(await readPlan(opts),null);
  const second=await planSnapshot({...owner,wallet:other});
  map.set(second.key,map.get(signed.key));
  assert.equal(await readPlan({...owner,wallet:other}),null);
  map.clear();
  assert.equal(await readPlan(owner),null);
});

test('A9-21 · offline view reads only local guest samples from the same network, surface and first round',async t=>{
  const map=store(t);
  const {offlinePlan}=await import('./preselection.js');
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  const root={lang:'zh-CN',dataset:{surface:'web'}};
  Object.defineProperty(globalThis,'document',{value:{documentElement:root},configurable:true});
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  const data={config,first:{}};
  const signed=await planSnapshot({...base,wallet});
  await signed.write({mode:'mine',cards:ownedChoices([owned(77)],wallet,config)});
  const guest=await planSnapshot(base);
  const reads=[];
  localStorage.getItem=k=>{reads.push(k);return map.get(k)??null};
  assert.equal(await offlinePlan(data),'');
  await guest.write({mode:'sample',cards:sample.slice(0,2)});
  const html=await offlinePlan(data);
  assert.match(html,/只读[\s\S]*新人 T1 \+ T2 · 1,100 A9/);
  assert.doesNotMatch(html,/qc_|href|button|<a /);
  root.lang='en';
  assert.match(await offlinePlan({config,state:'STAKING_OPEN',roundId:1}),/Read only/);
  for (const input of [{...data,config:{...config,firstRound:{enabled:false}}},{config,state:'STAKING_OPEN',roundId:2},{config},{first:{},config:{...config,network:'testnet'}},
    {first:{},config:{...config,network:null}},{first:{},config:{...config,questCards:{}}},null]) {
    assert.equal(await offlinePlan(input),'');
  }
  root.dataset.surface='mini';
  assert.equal(await offlinePlan(data),'');
  assert.ok(reads.every(k=>k.endsWith(':guest')));
  assert.equal(map.size,2);
});
