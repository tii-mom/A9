import test from 'node:test';
import assert from 'node:assert/strict';
import {SocialStore} from '../../backend/src/social-store.mjs';
import {growthSummary} from '../t9-growth.mjs';
import {addressAliases} from '../../backend/src/ton-address.mjs';

const weekStart=Date.parse('2026-12-28T00:00:00.000Z'), week=604800000;
const pilotAccounts=['new-member','existing','unknown','existing'];
const settings={pilotAccounts,weekStart,asOf:weekStart+2*week};

test('current A9 roster supports one limited count, never invented history or identity',()=>{
  const store=new SocialStore();
  const a='0:'+'a'.repeat(64);
  const s=weekStart/1000;
  store.createOrBindTeamGroup({teamId:'T-1005',captainWallet:'outside'},s);
  store.joinTeam({teamId:'T-1005',walletAddress:addressAliases(a)[1]},s+1);
  const currentMembers=store.listTeamMembersWithJoinTime('T-1005');
  const report=growthSummary({...settings,pilotAccounts:[a],currentMembers});
  assert.deepEqual(report.currentJoins,{total:1,new:0,existing:0,unknown:1});
  assert.equal(report.firstJoins,null);
  assert.equal(report.firstChallenges,null);
  assert.equal(report.activeAgainNextWeek,null);
  assert.ok(!JSON.stringify(report).includes('aaaa'));
  assert.throws(()=>growthSummary({...settings,pilotAccounts:[]}));
});

test('anonymous first, returning and next-week accounts require full observation, no click credit',()=>{
  const [a,b,c]=pilotAccounts;
  const join=(account,dt)=>({account,joinedAt:weekStart+dt});
  const quest=(account,dt,result='win')=>({kind:'challenge',account,result,valid:true,
    startedAt:weekStart+dt-1,confirmedAt:weekStart+dt});
  const source={...settings,registeredAt:new Map([[a,weekStart],[b,weekStart-100]]),
    completeJoins:[join(a,1),join(a,2),join(b,5),join(b,-1),join(c,week),join('outside',3)],
    completeChallenges:[quest(a,6,'loss'),quest(a,6),quest(b,3),quest(b,-1),quest(c,0),
      quest(b,week),quest(a,week+1),quest(a,week+2),quest(c,week+3,'early_exit'),quest(c,week*2),
      quest('outside',9),{kind:'click',account:b}]};
  const r=growthSummary(source);
  assert.equal(r.pilotAccounts,3);
  assert.deepEqual(r.registration,{total:3,new:1,existing:1,unknown:1});
  assert.deepEqual(r.firstJoins,{total:1,new:1,existing:0,unknown:0});
  assert.deepEqual(r.firstChallenges,{total:2,new:1,existing:0,unknown:1});
  assert.deepEqual(r.returning,{total:1,new:0,existing:1,unknown:0});
  assert.equal(r.active.total,3);
  assert.equal(r.activeAgainNextWeek.total,2);
  assert.equal(r.firstAgainNextWeek.total,1);
  assert.equal(growthSummary({...source,asOf:weekStart+week+1}).firstAgainNextWeek,null);
  assert.equal(growthSummary({...source,asOf:weekStart+1}).active.total,1);
  assert.doesNotMatch(JSON.stringify(r),/new-member|outside|wallet|telegram|chatId|registeredAt/);
});

const raw = '0:'+'fb'.repeat(32);
const [,bounce,plain] = addressAliases(raw);
const otherChain = '-1:'+'fb'.repeat(32);
const count = {total:1,new:1,existing:0,unknown:0};
const member = walletAddress => ({walletAddress,joinedAt:weekStart/1000});
const joined = (account,dt=0) => ({account,joinedAt:weekStart+dt});
const settled = (account,dt=1) => ({
  account,kind:'challenge',valid:true,result:'loss',startedAt:weekStart+dt-1,confirmedAt:weekStart+dt
});
function oneWallet(account) {
  return {...settings,pilotAccounts:[raw],registeredAt:new Map([[account,weekStart]]),
    currentMembers:[member(account)],completeJoins:[joined(account)],
    completeChallenges:[settled(account),settled(account,week)]};
}

test('one approved wallet has identical growth and registration across TON encodings',()=>{
  const expected=growthSummary(oneWallet(raw));
  for (const k of ['registration','currentJoins','firstJoins','firstChallenges','active','activeAgainNextWeek','firstAgainNextWeek'])
    assert.deepEqual(expected[k],count,k);
  for (const value of [raw.toUpperCase(),bounce,plain,bounce.replaceAll('-','+').replaceAll('_','/')]) {
    const input=oneWallet(value), saved=structuredClone(input);
    assert.deepEqual(growthSummary(input),expected);
    assert.deepEqual(input,saved);
  }
});

test('mixed aliases share earliest history, deduplication and next-week retention',()=>{
  const input={...oneWallet(bounce),currentMembers:[member(raw),member(plain)],
    completeJoins:[joined(plain),joined(raw),joined(bounce,-1)],
    completeChallenges:[settled(plain,week),settled(raw),settled(bounce),settled(plain,-1)]};
  const r=growthSummary(input);
  for (const k of ['currentJoins','active','returning','activeAgainNextWeek']) assert.deepEqual(r[k],count,k);
  for (const k of ['firstJoins','firstChallenges','firstAgainNextWeek']) assert.equal(r[k].total,0,k);
  const fresh=growthSummary({...input,completeChallenges:[settled(raw),settled(plain),settled(bounce,week)]});
  assert.deepEqual(fresh.firstAgainNextWeek,count);
  assert.equal(fresh.returning.total,0);
  assert.equal(growthSummary({...input,asOf:weekStart+week*2-1}).activeAgainNextWeek,null);
  assert.equal(growthSummary({...input,asOf:weekStart}).active.total,0);
});

test('alias collisions never guess a registration date or reveal identities',()=>{
  const times=[[plain,weekStart-1],[raw,weekStart],[bounce,weekStart]];
  for(const rows of [times,[...times].reverse()]){
    const r=growthSummary({...oneWallet(raw),registeredAt:new Map(rows)});
    assert.deepEqual(r.registration,{total:1,new:0,existing:0,unknown:1});
    assert.deepEqual(r.firstChallenges,r.registration);
    for(const [id] of rows) assert.ok(!JSON.stringify(r).includes(id));
  }
  const same=new Map([[plain,weekStart],[raw,weekStart]]);
  assert.deepEqual(growthSummary({...oneWallet(raw),registeredAt:same}).registration,count);
});

test('the cohort stays strict, unknown history stays unknown and aliases cannot bypass validation',()=>{
  assert.throws(()=>growthSummary({...settings,pilotAccounts:[bounce]}),/EXPECTED_APPROVED_COHORT/);
  const invalid=bounce.slice(0,-1)+(bounce.endsWith('A')?'B':'A');
  for (const outsider of [invalid,addressAliases(otherChain)[1],'outside',[raw]]) {
    const r=growthSummary({...oneWallet(raw),currentMembers:[member(outsider)],
      completeJoins:[joined(outsider)],completeChallenges:[settled(outsider)]});
    assert.equal(r.currentJoins.total,0);
    assert.equal(r.firstJoins.total,0);
    assert.equal(r.active.total,0);
  }
  const input=oneWallet(raw);
  assert.throws(()=>growthSummary({...input,completeJoins:[{account:plain}]}),/UNKNOWN_JOIN_TIME/);
  assert.throws(()=>growthSummary({...input,completeChallenges:[{...settled(bounce),valid:undefined}]}),/UNKNOWN_SETTLEMENT/);
  const r=growthSummary({...input,completeJoins:undefined,completeChallenges:[{...settled(plain),result:'pending'},
    {...settled(bounce),valid:false},{...settled(plain),result:'early_exit'}]});
  assert.equal(r.firstJoins,null);
  assert.equal(r.active.total,0);
});

test('distinct workchains and opaque pilot IDs remain separate across all inputs',()=>{
  const accounts=[raw,otherChain,'ID','id'];
  const aliases=[plain,addressAliases(otherChain)[1],'ID','id'];
  const r=growthSummary({...settings,pilotAccounts:accounts,
    currentMembers:aliases.map(member),registeredAt:new Map(aliases.map(a=>[a,weekStart-1])),
    completeJoins:aliases.map(a=>joined(a)),completeChallenges:aliases.map(a=>settled(a))});
  for(const k of ['registration','currentJoins','firstJoins','firstChallenges','active'])
    assert.deepEqual(r[k],{total:4,new:0,existing:4,unknown:0});
  assert.equal(growthSummary({...oneWallet(raw),currentMembers:[{walletAddress:plain}]}).currentJoins,null);
  assert.equal(growthSummary({...oneWallet(raw),currentMembers:[]}).currentJoins.total,0);
});
