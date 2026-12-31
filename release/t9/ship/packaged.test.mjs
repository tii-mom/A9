import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {createPublicKey,verify,randomBytes} from 'node:crypto'
import {signerWorkers} from './signing-fixture.mjs'
import {signTelegramInitData} from '../A9/backend/src/auth.mjs'
import {TEST_BOT_TOKEN} from '../A9/backend/tests/helpers/test-env.mjs'
const {Miniflare}=createRequire(import.meta.url)('miniflare')
const str=f=>readFileSync(f,'utf8')
test('Packaged A9 private authority, real Worker RPC and T9 signer bindings, closed intake, local authorization projection',async t=>{
 const {workers,roles,base,rpc}=signerWorkers()
 const conf=JSON.parse(str('ship/bindings.json'))
 assert.equal(conf.A9.vars.A9_T9_ACCOUNT_ONLY,'1')
 assert.equal(conf.A9.vars.A9_T9_INTAKE,'0')
 assert.equal(conf.T9.vars.T9_ACCOUNT_ONLY,'1')
 assert.equal(conf.T9.vars.T9_STARTER,'0')
 assert.equal(conf.A9.vars.A9_T9_REWARD_SENDER,'')
 const env={...conf.A9.vars,A9_T9_ACCOUNT_ONLY:'0',T9_VERIFY_KEY:roles.T9.publicKey,
  A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',A9_BUSINESS_VERSION:'S53-v1',A9_TG_BOT_HANDLE:'A9_TonBot',
  A9_BOT_TOKEN:TEST_BOT_TOKEN,A9_PILOT_MODE:'public'}
 const mf=new Miniflare({workers:[
  {...base,name:'t9',compatibilityFlags:['nodejs_compat'],scriptPath:'candidate/T9-api/worker.mjs',durableObjects:{CAMPAIGNS:{className:'Campaign',useSQLite:true}},
   serviceBindings:{A9_AUTHORITY:{name:'a9',entrypoint:'T9Authority'},T9_SIGNER:rpc.T9_SIGNER},bindings:{
     ...conf.T9.vars,T9_ACCOUNT_ONLY:'0',T9_VERIFY_KEY:roles.T9.publicKey,A9_VERIFY_KEY:roles.A9.publicKey,T9_NAMESPACE:randomBytes(32).toString('hex')}},
  {...base,name:'a9',compatibilityFlags:['nodejs_compat'],scriptPath:'A9/output/services/A9-api/worker.mjs',bindings:env,d1Databases:['DB'],
   kvNamespaces:['A9_T9_LINKS'],serviceBindings:{A9_RECEIPT_SIGNER:rpc.A9_RECEIPT_SIGNER}},...workers]})
 t.after(()=>mf.dispose())
 const {A9_AUTHORITY:a}=await mf.getBindings('t9'),{DB,A9_T9_LINKS:kv}=await mf.getBindings('a9')
 const user='80402',hash='a'.repeat(64),wallet='0:'+'6'.repeat(64),ref=crypto.randomUUID(),now=Math.floor(Date.now()/1000)
 const initData=await signTelegramInitData({auth_date:now,query_id:crypto.randomUUID(),user:{id:80402,first_name:'Test'}},TEST_BOT_TOKEN)
 assert.equal((await a.verify(initData)).telegramUserId,user)
 // Deliberately small read-only fixture. Full migrations, registration and market run in joint.test.
 await DB.batch([
  'CREATE TABLE auth_wallet_sessions(wallet_key,wallet_address,network,tg_user_id,token_hash,expires_at,revoked_at)',
  'CREATE TABLE wallet_bindings(wallet_key,wallet_address,tg_user_id,pending_wallet_address,pending_wallet_key,pending_effective_at)',
  'CREATE TABLE business_profile(id,network,starter_limit)','CREATE TABLE p3_scope(id,domain,room,enabled)',
  'CREATE TABLE rounds_cache(round_id,status,updated_at,stake_open_at)','CREATE TABLE t9_starters(user_id,wallet,club)',
  'CREATE TABLE team_members(wallet_address,team_id)','CREATE TABLE team_groups(team_id,bind_status)',
  "INSERT INTO business_profile VALUES(1,'mainnet',0)","INSERT INTO p3_scope VALUES(1,'t9.lat',1,0)"
 ].map(q=>DB.prepare(q)).concat([
  DB.prepare("INSERT INTO auth_wallet_sessions VALUES(?,?,'-239',?,?,?,NULL)").bind(wallet,wallet,user,hash,now+600),
  DB.prepare('INSERT INTO wallet_bindings VALUES(?,?,?,NULL,NULL,NULL)').bind(wallet,wallet,user)
 ]))
 await kv.put('starter:'+user,JSON.stringify({hash,ref,expires:now+600}))
 assert.equal((await a.paired(user)).ref,ref)
 const reply=await a.reward(user,ref,'/api/t9/rewards/account',{})
 const {raw,signature}=reply.data
 const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:roles.A9.publicKey}})
 assert(verify(null,Buffer.from(raw),key,Buffer.from(signature,'base64url')))
 assert.equal(JSON.parse(raw).starterEligible,false)
 assert.equal((await a.reward(user,ref,'/api/t9/rewards/claim',{})).code,'PAUSED')
 assert.equal((await DB.prepare('SELECT COUNT(*) n FROM t9_starters').first()).n,0)
 await DB.prepare('UPDATE auth_wallet_sessions SET revoked_at=?').bind(now).run()
 assert.equal(await a.paired(user),null)
})
