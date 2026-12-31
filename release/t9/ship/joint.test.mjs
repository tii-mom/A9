import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {generateKeyPairSync,randomBytes} from 'node:crypto'
import {signingFixture} from './signing-fixture.mjs'
import {simulatedReceipt} from './receipt-fixture.mjs'
import {pinnedWalletAddress} from '../A9/backend/src/v175/address.mjs'
import {D1QuestCardEngine} from '../A9/backend/src/d1-quest-card-store.mjs'
import {walletMarket} from '../A9/backend/src/starter-balance.mjs'
import {profile} from '../finish/services.mjs'
import {phone} from './phone.mjs'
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
for(const edge of [false,true])test((edge?'Worker SQLite':'Node SQLite')+' formal T9 root, A9 authority, wallet-v1, allocation, receipt, restart and revocation on local fixtures',async t=>{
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
 const roles=await signingFixture(t)
 const kv=new Map()
 let amount='0',lt=0,offline=false
 const master=env.A9_JETTON_MASTER_ADDRESS,sender='0:'+'8'.repeat(64)
 const jettonWallet=await pinnedWalletAddress({owner:wallet,jettonMaster:master})
 const buyer='0:'+'5'.repeat(64)
 let buyerAmount='99999999999'
 const balance=async(m,w)=>{
   assert.equal(m,master);assert([wallet,buyer].includes(w))
   if(offline)throw Error('READ_UNAVAILABLE')
   return {balanceAvailable:true,jettonWallet:w===wallet?jettonWallet:await pinnedWalletAddress({owner:w,jettonMaster:master}),
    a9BalanceRaw:w===wallet?amount:buyerAmount,walletLt:String(++lt),at:Math.floor(Date.now()/1000)}
 }
 t.mock.method(TonCenterClient.prototype,'fetchUserJettonWallet',balance)
 t.mock.method(TonCenterClient.prototype,'fetchHotWalletInventoryState',balance)
 t.mock.method(TonCenterClient.prototype,'_requestV3',async()=>({jetton_transfers:[]}))
 Object.assign(env,{A9_TG_BOT_HANDLE:profile.bot,A9_BUSINESS_VERSION:'S53-v1',A9_ORDINARY_ORDER_GUARD:'1',
   A9_STARTER_BALANCE:'wallet-v1',A9_CARD_MARKET_ENABLED:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1',
   A9_PILOT_MODE:'public',A9_PROTOCOL_VERSION:'v17.5',A9_T9_DOMAIN:profile.domain,A9_T9_ROOM:'1',
   A9_T9_LINK:'1',A9_T9_INTAKE:'0',A9_T9_ACCOUNT_ONLY:'0',A9_T9_REWARD_SENDER:sender,TONCENTER_API_BASE:'https://rpc.invalid/api/v2',A9_RECEIPT_SIGNER:roles.A9,T9_VERIFY_KEY:roles.T9.publicKey,
   A9_T9_LINKS:{put:(k,v)=>kv.set(k,v),get:k=>JSON.parse(kv.get(k)||'null')}})
 await run('update p0_market set active=1')
 await run(readFileSync('release/starter.sql','utf8'))
 await run('update p3_scope set domain=?,room=?,enabled=1',profile.domain,room)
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
 const connect=()=>(edge?edgeFixture:startT9)({authority,namespace,room,dbPath,clock,signer:roles.T9,a9PublicKey:roles.A9.publicKey,
  enabled:true})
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
 const zero=await post('state')
 assert.equal(zero.state.mode,'mainnet')
 assert.equal(zero.state.round,null)
 assert.equal(zero.state.canInvite,false)
 assert.equal((await post('rewards/starter',{},401)).code,'RECHECK')
 assert.equal((await one('SELECT count(*) n FROM p0_receipts')).n,0)
 await run("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(1,'ACTIVE','174000','116000',?,?,?)",now-50,now+86350,now)
 // Prime the A9 checkout fixture's own chain reader before T9 observes lock deadlines.
 const sourceRes=await h.transport(profile.a9)('/api/rounds/1?fresh=1');assert.equal(sourceRes.status,200)
 round=1;elapsed=1600
 if(edge)await new Promise(r=>setTimeout(r,1600))
 const snapshot=await ports.activity.current()
 assert.equal(snapshot.d.phase,'lock')
 const member=await ports.activity.member('80402',1)
 assert.equal(member.stake,false)
 const current=await post('state')
 assert.equal(current.state.stage,'lock')
 assert.equal(current.state.price.current,snapshot.d.price.current)
 assert.equal(current.state.round,1)
 assert.equal((await post('rewards/starter',{},401)).code,'RECHECK')
 await assert.rejects(client.post('/api/t9/rewards/link',{confirm:false}),{code:'CONSENT'})
 assert.equal((await client.post('/api/t9/rewards/mine',{})).registration,null)
 const linked=await client.post('/api/t9/rewards/link',{confirm:true})
 assert.equal(linked.entry,'https://t.me/A9_TonBot?start=t9')
 assert.equal(await authority.paired('80403'),null)
 const oldGrant=await authority.paired('80402')
 const later=starterPort(env,()=>clock()+901000)
 assert.equal(await later.paired('80402',oldGrant.ref),null)
 await client.post('/api/t9/rewards/link',{confirm:true})
 assert.equal(await authority.paired('80402',oldGrant.ref),null)
 await assert.rejects(client.post('/api/t9/rewards/account',{}),{code:'CONSENT'})
 assert.equal((await post('rewards/starter',{})).eligible,false)
 env.A9_T9_INTAKE='1'
 const configured=env.A9_RECEIPT_SIGNER
 delete env.A9_RECEIPT_SIGNER
 await post('rewards/starter',{},503)
 env.A9_RECEIPT_SIGNER=configured
 env.A9_T9_REWARD_SENDER=''
 assert.equal((await post('rewards/starter',{})).eligible,false)
 env.A9_T9_REWARD_SENDER=sender
 await run('update rounds_cache set updated_at=? where round_id=1',now-180)
 assert.equal((await post('rewards/starter',{})).eligible,false)
 await run('update rounds_cache set updated_at=? where round_id=1',now)
 assert.equal((await one('SELECT count(*) n FROM t9_starters')).n,0)
 const cards=await client.post('/api/cards/claim-newbie',{})
 assert.equal(cards.cards.length,20)
 const sell=()=>client.post('/api/market/listings',{cardId:cards.cards[0].cardId,walletAddress:wallet,askA9Raw:'1000000000'},crypto.randomUUID())
 const cancel=sale=>client.post('/api/market/listings/'+sale.listingId+'/cancel',{})
 amount='100000000000'
 assert.equal((await post('rewards/starter',{})).eligible,false)
 await cancel(await sell())
 amount='0'
 offline=true
 await post('rewards/starter',{},503)
 offline=false
 const g=await post('rewards/starter',{})
 await post('rewards/starter',{amount:'500'},400)
 await post('intent',{id:g.ref,wallet},400)
 await post('intent',{id:g.ref,amount:'900000000000'},400)
 assert(g.eligible)
 if(edge)await phone(host,await signTelegramInitData({auth_date:now,query_id:id(),user:{id:80402,first_name:'体验'}},env.A9_BOT_TOKEN))
 if(!edge){
   // Interrupt only the countersignature after the local D1 commit.
   const original=env.A9_RECEIPT_SIGNER
   env.A9_RECEIPT_SIGNER={sign:s=>JSON.parse(s).purpose==='A9_CREDIT'?Promise.reject(Error('SYNTHETIC_INTERRUPTION')):original.sign(s)}
   assert.equal((await post('intent',{id:g.ref},202)).status,'PENDING')
   assert.equal((await one('SELECT COUNT(*) n FROM t9_starters')).n,1)
   env.A9_RECEIPT_SIGNER=original
   env.A9_T9_INTAKE='0'
   assert.equal((await post('rewards/status',{ref:g.ref})).status,'CREDITED')
   env.A9_T9_INTAKE='1'
 }
 const first=await post('intent',{id:g.ref},202)
 assert.equal(first.status,'CREDITED')
 if(edge)await host.restart()
 else{host.close();host=await connect()}
 assert.equal((await post('intent',{id:g.ref},202)).status,'CREDITED')
 assert.equal((await one('SELECT count(*) n FROM p0_receipts')).n,1)
 const funds=async()=> (await one('select available from p0_balances where wallet=?',wallet)).available
 assert.equal(await funds(),'0')
 const mine=(await client.post('/api/t9/rewards/mine',{})).registration
 assert.equal(mine.ledger,'reward-only')
 assert.equal(mine.amount,'100000000000')
 assert.equal(mine.receipt,(await one('select receipt from t9_starters')).receipt)
 assert.equal(mine.round,1)
 assert.equal((await one('select club from t9_starters')).club,'solo:80402')
 assert.equal((await post('rewards/starter',{})).eligible,false)
 await assert.rejects(sell(),{code:'STARTER_MINIMUM'})
 assert.equal(mine.delivery,'PENDING')
 const query=async()=> (await client.post('/api/t9/rewards/mine',{})).registration.delivery
 // Separate simulated funding wallet. Replay the same instruction against an
 // idempotent local balance sheet. Nothing here is part of a Worker bundle.
 const sim={reserve:10000000000000n,wallet:0n,paid:new Set()}
 const settle=async()=>{
  const row=await one("SELECT t.ref,t.wallet,t.created,r.amount FROM t9_starters t JOIN p0_receipts r ON t.ref=r.ref AND t.receipt=r.receipt WHERE t.ref=?",g.ref)
  assert.equal(row.wallet,wallet);assert.equal(row.amount,'100000000000')
  if(sim.paid.has(row.ref))return null
  sim.paid.add(row.ref)
  sim.reserve-=BigInt(row.amount);sim.wallet+=BigInt(row.amount)
  return simulatedReceipt({sender,recipient:row.wallet,master,now:row.created,ref:row.ref})
 }
 const {tc,inbound,received,transfer}=await settle()
 assert.equal(transfer.amount,String(sim.wallet))
 const original=TonCenterClient.prototype.verifyA9JettonTransfers
 t.mock.method(TonCenterClient.prototype,'verifyA9JettonTransfers',function(args){
   assert.equal(this.protocolVersion,'v17.5');assert.equal(this.testnet,false)
   return original.call(tc,args)
 })
 const reread=()=>post('rewards/status',{ref:g.ref})
 const saved=inbound.pop()
 assert.notEqual(await query(),'DELIVERED')
 inbound.push(saved)
 received.finality='pending';assert.notEqual(await query(),'DELIVERED')
 received.finality='finalized'
 for(const field of ['source','destination','comment','amount','jetton_master']){
  const save=transfer[field]
  transfer[field]=field==='amount'?'100000000001':field==='comment'?'T9:'+'e'.repeat(32):buyer
  assert.notEqual(await query(),'DELIVERED',field)
  transfer[field]=save
 }
 assert.equal(await funds(),'0')
 const [status,check]=await Promise.all([reread(),query()])
 assert.equal(status.delivery,'DELIVERED')
 assert.equal(check,'DELIVERED')
 assert.equal([...kv.keys()].filter(k=>k.startsWith('starter-final:')).length,1)
 await assert.rejects(sell(),{code:'STARTER_MINIMUM'})
 amount=String(sim.wallet)
 if(edge)await phone(host,await signTelegramInitData({auth_date:now,query_id:id(),user:{id:80402,first_name:'体验'}},env.A9_BOT_TOKEN),true)
 const repeats=await Promise.all(Array.from({length:3},()=>post('intent',{id:g.ref},202)))
 assert(repeats.every(r=>r.status==='CREDITED'))
 assert.deepEqual(await Promise.all(repeats.map(settle)),[null,null,null])
 assert.equal(sim.reserve,9900000000000n);assert.equal(sim.wallet,100000000000n)
 assert.equal(sim.paid.size,1)
 assert.equal((await one('select count(*) n from t9_starters')).n,1)
 assert.equal((await one('select count(*) n from p0_receipts')).n,1)
 assert.equal((await reread()).delivery,'DELIVERED')
 const engine=new D1QuestCardEngine({db:DB,teamWalletAddress:env.A9_TEAM_WALLET_ADDRESS,requireOnchainVerification:true,
  starterFunds:walletMarket(env,new TonCenterClient({apiBase:'https://offline.invalid',protocolVersion:'v17.5',testnet:false})),
  onchainTransferVerifier:({expectedTransfers})=>{
    const txHashes=['5'.repeat(64),'6'.repeat(64)]
    return {verified:true,txHash:txHashes[0],txHashes,matchedTransfers:expectedTransfers.map((leg,i)=>({
     txHash:txHashes[i],destination:leg.destination,amountRaw:leg.minAmountRaw}))}
  }})
 const {listingId}=await sell()
 assert.equal((await one("SELECT COUNT(*) n FROM quest_cards WHERE source_kind='NEWBIE_FREE' AND tradable=1")).n,20)
 const lock=()=>engine.lockListingForBuy({listingId,buyerUserId:buyer,buyerWalletAddress:buyer})
 await assert.rejects(lock(),{code:'STARTER_MINIMUM'})
 buyerAmount='100000000000'
 const buy=await lock()
 const pay={listingId,buyerUserId:buyer,walletAddress:buyer,memo:buy.dualTransferPlan.memo}
 const sec=()=>Math.floor(Date.now()/1000)
 assert.ok((await engine.prepareListingPayment(pay,sec())).prepared)
 const fill=()=>engine.confirmListingTrade({...pay,paymentSubmitted:true},sec())
 assert.equal((await fill()).listing.status,'FILLED')
 assert.ok((await fill()).alreadyFilled)
 assert.equal((await one('SELECT count(*) n FROM p0_fills')).n,1)
 assert.equal((await one('SELECT owner_user_id user FROM quest_cards WHERE card_id=?',cards.cards[0].cardId)).user,buyer)
 cards.cards.shift()
 amount='100950000000'; buyerAmount='99000000000'
 env.A9_T9_INTAKE='0'
 await run('update p3_scope set enabled=0')
 assert.equal((await post('rewards/status',{ref:g.ref})).status,'CREDITED')
 await cancel(await sell())
 amount='99000000000'
 await assert.rejects(sell(),{code:'STARTER_MINIMUM'})
 assert.deepEqual(await checkBusiness(DB,'mainnet'),[])
 assert.ok((await client.logout()).revoked)
 assert.equal(await authority.paired('80402'),null)
 await post('rewards/status',{ref:g.ref},401)
 await post('exit',{})
 await post('state',null,401)
 writeFileSync(edge?'evidence/edge.json':'evidence/flow.json',JSON.stringify({mode:'isolated synthetic fixtures',production:false,zeroRound:'paused',liveMode:current.state.mode,stage:current.state.stage,receiptAfterRestart:first.status,receiptCount:1,registrationOnlyBeforeDelivery:true,liveChainUsed:false,quantity:20,tradeAt100:true,tradeAt99:false,registrationBalance:0,walletReceipt:'DELIVERED',afterCredit:Number(sim.wallet/1000000000n),reserveStart:10000,reserveEnd:Number(sim.reserve/1000000000n),payoutCount:sim.paid.size,duplicateIntents:3,verifiedFills:1,wrongTransactionBlocked:true,buyerBelow100Blocked:true,logout:'401',testFile:edge?'ephemeral':dbPath.split('/').at(-1)},null,2))
})
