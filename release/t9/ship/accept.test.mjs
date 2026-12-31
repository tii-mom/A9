import test from 'node:test'
import assert from 'node:assert/strict'
import {guardedCheckout} from '../A9/backend/tests/helpers/direct-checkout.mjs'
import {migrateClosed} from '../A9/backend/db/business/migrate.mjs'
import {BLIND_CHEST_VERSION} from '../A9/backend/src/paid-chest-rewards.mjs'
import {checkBusiness} from '../A9/backend/src/v175/business.mjs'
import {mainnetMenu} from '../A9/backend/src/mainnet-bot-menu.mjs'
import {starterCap} from '../A9/backend/src/season.mjs'
import {writeFileSync,readFileSync} from 'node:fs'
import {grantTerms} from '../A9/backend/src/grant-terms.mjs'
import {t9Entry} from '../A9/backend/src/t9-consent.mjs'

test('menu adds one optional T9 row, A9 primary button and invite payload remain unchanged',()=>{
 const env={A9_T9_LINK:'0',A9_T9_ROOM:'1',A9_STARTER_BALANCE:'wallet-v1',A9_NETWORK:'mainnet',A9_T9_DOMAIN:'t9.lat',A9_TG_BOT_HANDLE:'A9_TonBot',
  A9_T9_LINKS:{get(){},put(){}},A9_RECEIPT_SIGNER:{sign(){}},T9_VERIFY_KEY:'fixture',A9_T9_ACCOUNT_ONLY:'1',A9_T9_INTAKE:'0'}
 assert.equal(t9Entry(env),null)
 const buttons=t9=>mainnetMenu({entry:(text,payload)=>({text,payload}),command:'start',safePayload:'a9_team',blindShop:true,t9}).inlineKeyboard
 const old=buttons(t9Entry(env))
 env.A9_T9_LINK='1'
 const next=buttons(t9Entry(env))
 assert.deepEqual(next.slice(0,-1),old)
 assert.equal(next.at(-1)[0].web_app.url,'https://t9.lat/')
 assert.equal(next[0][0].payload,'a9_team')
})
test('all release ceilings including final 100, with no invitation or purchase prerequisite',()=>{
 const caps=Array.from({length:53},(_,i)=>starterCap(i+1))
 assert.deepEqual(caps,[20,...Array.from({length:52},(_,i)=>20+Math.floor(80*(i+1)/52))])
 for(const [i,cap] of caps.entries()){
  const term={kind:'starter',round:i+1,amount:'100000000000',card:null}
  assert.equal(grantTerms(term,'0',{team:0,n:cap-1}),'')
  assert.equal(grantTerms(term,'0',{team:0,n:cap}),'GRANT_LIMIT')
  assert.equal(grantTerms(term,'100000000000',{team:0,n:0}),'INELIGIBLE')
 }
})
test('D1 final barrier independent of T9 service and UI, team and wallet uniqueness',async t=>{
 const {DB}=await guardedCheckout(t,true,false,true,{chestRewardVersion:BLIND_CHEST_VERSION})
 const sql=(q,...args)=>DB.prepare(q).bind(...args).run()
 const one=q=>DB.prepare(q).first()
 const now=Math.floor(Date.now()/1000)
 await sql('UPDATE direct_control SET enabled=0')
 await sql('UPDATE runner_leases SET lease_until=1')
 await migrateClosed(DB,'mainnet')
 await sql(readFileSync('release/starter.sql','utf8'))
 await sql("UPDATE p3_scope SET domain='t9.lat',room=1,enabled=1")
 const round=n=>sql("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'ACTIVE','174000','116000',?,?,?)",n,now-10,now+86390,now)
 const wallet=i=>'0:'+i.toString(16).padStart(64,'0')
 const fund=i=>sql("INSERT INTO p0_balances(account,wallet,available) VALUES(?,?,'0')",wallet(i),wallet(i))
 const insert=(i,r,club='T-1000',uid=i,w=i)=>sql("INSERT INTO t9_starters VALUES(?,?,?,?,?,?,1,'t9.lat',?,?)",
   i.toString(16).padStart(32,'0'),i.toString(16).padStart(64,'0'),String(uid),wallet(w),club,r,'test-'+i,now)
 await round(1)
 for(let i=1;i<=20;i++){await fund(i);await insert(i,1)}
 await fund(21)
 await assert.rejects(insert(21,1),/STARTER_LIMIT/)
 await round(53)
 await assert.rejects(insert(21,53,'T-1000',1),/UNIQUE/)
 await assert.rejects(insert(21,53,'T-1000',21,1),/UNIQUE/)
 await insert(21,53)
 for(let i=22;i<=50;i++){await fund(i);await insert(i,53)}
 await fund(51)
 await assert.rejects(insert(51,53),/STARTER_LIMIT/)
 await insert(51,53,'T-2000')
 for(let i=52;i<=100;i++){await fund(i);await insert(i,53,'T-2000')}
 await fund(101)
 await assert.rejects(insert(101,53,'T-3000'),/STARTER_LIMIT/)
 assert.deepEqual(await checkBusiness(DB,'mainnet'),[])
 const totals=await one("SELECT count(*) n,sum(CAST(amount AS INTEGER)) nano FROM p0_receipts WHERE kind='starter'")
 assert.equal(totals.n,100);assert.equal(totals.nano,10000000000000)
 writeFileSync('evidence/limits.json',JSON.stringify({isolated:true,d1:'local',round1:20,team:50,dualUnique:true,total:totals.n,budgetA9:totals.nano/1e9}))
})
