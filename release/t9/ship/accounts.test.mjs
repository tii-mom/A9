import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {generateKeyPairSync,randomBytes} from 'node:crypto'
import {signerBinding,profile} from '../finish/services.mjs'
import {a9Ports} from './host.mjs'
import {guardedCheckout} from '../A9/backend/tests/helpers/direct-checkout.mjs'
import {migrateClosed} from '../A9/backend/db/business/migrate.mjs'
import {BLIND_CHEST_VERSION} from '../A9/backend/src/paid-chest-rewards.mjs'
import {signTelegramInitData} from '../A9/backend/src/auth.mjs'
import {privateClient as mini} from '../A9/packages/pulse/transactions/client-mini.js'
import {privateClient} from '../A9/packages/pulse/transactions/client.js'
import {TonCenterClient} from '../A9/backend/src/toncenter.mjs'
import {starterPort} from '../A9/backend/src/t9-consent.mjs'
import {startT9} from './runtime.mjs'
import {checkBusiness} from '../A9/backend/src/v175/business.mjs'
import {build} from '../product/build.mjs'
import {origins} from '../finish/host.mjs'
const id=()=>randomBytes(32).toString('hex')
import {edgeFixture} from './edge-fixture.mjs'
for(const edge of [false,true])test((edge?'Worker SQLite':'Node SQLite')+' T9 login and A9 consent, revocation and awards closed',async t=>{
 const room=1,namespace=id(),dbPath=resolve('tmp/isolated-'+id().slice(0,8)+'.sqlite')
 const now=Math.floor(Date.now()/1000);let elapsed=0,round=0
 const clock=()=>edge?Date.now():now*1000+elapsed
 const h=await guardedCheckout(t,edge,false,true,{chestRewardVersion:BLIND_CHEST_VERSION})
 const {env,DB,wallet}=h;env.DB=DB
 const run=(s,...a)=>DB.prepare(s).bind(...a).run()
 const one=(s,...a)=>DB.prepare(s).bind(...a).first()
 const {lease_until}=await one('SELECT lease_until FROM runner_leases')
 await run('UPDATE direct_control SET enabled=0');await run('UPDATE runner_leases SET lease_until=1')
 await migrateClosed(DB,'mainnet');await run('UPDATE runner_leases SET lease_until=?',lease_until)
 const roles={}
 const kv=new Map()
 let amount='99999999999',lt=0,offline=false
 t.mock.method(TonCenterClient.prototype,'fetchStarterBalance',async (m,w)=>{
   assert.equal(m,env.A9_JETTON_MASTER_ADDRESS);assert.equal(w,wallet)
   if(offline)throw Error('READ_UNAVAILABLE')
   return {amount,lt:String(++lt),at:Math.floor(Date.now()/1000)}
 })
 Object.assign(env,{A9_TG_BOT_HANDLE:profile.bot,A9_BUSINESS_VERSION:'S53-v1',A9_ORDINARY_ORDER_GUARD:'1',
   A9_STARTER_BALANCE:'wallet-v1',A9_CARD_MARKET_ENABLED:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1',
   A9_PILOT_MODE:'public',A9_PROTOCOL_VERSION:'v17.5',A9_T9_DOMAIN:profile.domain,A9_T9_ROOM:'1',
   A9_T9_LINK:'1',A9_T9_INTAKE:'0',A9_T9_ACCOUNT_ONLY:'1',
   A9_T9_LINKS:{put:(k,v)=>kv.set(k,v),get:k=>JSON.parse(kv.get(k)||'null')}})
 await run('update p0_market set active=1')
 const origin=edge?'https://app.a9.lat':profile.a9
 const response=await h.transport(origin)('/api/config?fresh=1')
 assert.equal(response.status,200)
 assert.equal((await response.json()).data.t9Entry,'https://t.me/A9_TonBot?start=t9')
 const client=(edge?mini:privateClient)({surface:edge?'mini':'web',origin,request:h.transport(origin,{telegramUserId:'80402'})})
 t.after(()=>client.clear())
 await client.login(h.connect(origin))
 const ports=a9Ports({env:{...env,A9_ENVIRONMENT:'production',A9_PROTOCOL_VERSION:'v17.5',DB},clock,
  configuration:async()=>({network:'mainnet',protocolVersion:'v17.5',poolState:{currentRoundId:round}})})
 const authority={...ports.telegram,...ports.activity,...starterPort(env,clock)}
 const connect=()=>(edge?edgeFixture:startT9)({authority,namespace,room,dbPath,clock,accountOnly:true})
 let host=await connect()
 t.after(()=>host.close())
 const files=await build('T9',origins)
 const worker=(await import('data:text/javascript;base64,'+Buffer.from(files.get('_worker.js')).toString('base64'))).default
 let cookie=''
 async function post(path,body,expected=200){
   const r=await worker.fetch(new Request(origins.T9+'/api/v43/'+path,{method:body?'POST':'GET',
    headers:{origin:origins.T9,cookie,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}),host)
   const data=await r.json()
   assert.equal(r.status,expected,path+' '+(data.code||''))
   if(path==='launch'&&r.ok)cookie=r.headers.getSetCookie()[0].split(';')[0]
   return data
 }
 await post('state',null,401)
 const launch=await signTelegramInitData({auth_date:now,query_id:id(),user:{id:80402,first_name:'Local'}},env.A9_BOT_TOKEN)
 await post('launch',{initData:launch})
 await post('event',{},404)
 const state=async()=> (await post('state')).state
 assert.equal((await state()).a9Linked,false)
 await post('rewards/starter',{},503)
 await post('intent',{id:id().slice(0,32)},503)
 await assert.rejects(client.post('/api/t9/rewards/claim',{}),{code:'PAUSED'})
 const approved=await client.post('/api/t9/rewards/link',{confirm:true})
 assert.equal(approved.entry,'https://t.me/A9_TonBot?start=t9')
 assert.equal((await state()).a9Linked,true)
 assert.equal(await authority.paired('80403'),null)
 assert.equal((await state()).canInvite,false)
 assert.equal((await state()).accountOnly,true)
 await client.logout()
 assert.equal((await state()).a9Linked,false)
 await post('exit',{})
 await post('state',null,401)
 assert.equal((await one('select count(*) n from t9_starters')).n,0)
 assert.equal((await one('select starter_limit n from business_profile')).n,0)
 assert.equal((await one('select enabled n from p3_scope')).n,0)
 assert.equal((await one('select count(*) n from p0_receipts')).n,0)
 assert.deepEqual(await checkBusiness(DB,'mainnet'),[])
})
