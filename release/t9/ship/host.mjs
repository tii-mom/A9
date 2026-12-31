// Private T9 host. Keep the existing A9 login, balance and reward endpoints.
// No bot tokens, payment keys, DNS changes or external HTTP listeners here.
import {FormalActivity} from '../T9/server/v43/intake.mjs'
import {bindT9} from '../finish/host.mjs'
import {t9Bindings,profile} from '../finish/services.mjs'
import {activitySource} from '../A9/backend/src/t9-activity.mjs'
import {t9Identity} from '../A9/backend/src/t9-identity.mjs'
const json=(body,status=200,cookies=[])=>{
 const headers=new Headers({'cache-control':'no-store'})
 for(const c of cookies)headers.append('set-cookie',c)
 return Response.json(body,{status,headers})
}
const deny=(status=403,code='RECHECK')=>json({code,message:status===401?'请从 Telegram 重新进入':'等待 A9 确认，请稍后刷新'},status)
const check=(ok,code)=>{if(!ok)throw Error(code)}
// Mount these two methods on A9. Only private service ports cross to T9.
export function a9Ports({env,configuration,clock=Date.now}){
 check(env.A9_ENVIRONMENT==='production'&&env.A9_NETWORK==='mainnet'&&env.A9_PROTOCOL_VERSION==='v17.5','A9_PROFILE')
 return {telegram:t9Identity(env,clock),activity:activitySource({db:env.DB,configuration,now:clock})}
}
function refreshFact(actor,next,person,member,enabled){
 const {room,store:s}=actor
 s.atomic(()=>{
  if(!next){
   s.run('UPDATE round_data SET expires=0 WHERE room=?',room)
   s.run('UPDATE campaigns SET paused=1 WHERE room=?',room)
   return
  }
  const {d,expires}=next
  const old=s.one('SELECT * FROM round_data WHERE room=?',room)
  const current=s.room(room)
  check(Number.isSafeInteger(expires)&&expires>actor.now()&&expires<=actor.now()+90000&&
    Number.isSafeInteger(d.seq)&&d.seq<=actor.now()+3000&&d.seq>=actor.now()-90000,'STALE')
  if(!old||d.seq>old.seq){
   actor.round(d,expires)
   if(!old)s.run('UPDATE campaigns SET started=? WHERE room=?',actor.now(),room)
  }else{
   const last=JSON.parse(old.payload)
   check(d.seq===old.seq&&d.round===current.round&&last.phase===d.phase&&
     (d.result??null)===last.result&&JSON.stringify(d.price)===JSON.stringify(last.price),'ROUND_CHANGED')
   s.run('UPDATE round_data SET expires=? WHERE room=?',expires,room)
  }
  s.run('UPDATE campaigns SET paused=? WHERE room=?',enabled?0:1,room)
  if(member.team){
   check(/^[A-Za-z0-9_-]{2,32}$/.test(member.team)&&typeof member.name==='string'&&member.name.length<=64,'TEAM')
   s.run("INSERT INTO teams(room,id,name,avatar) VALUES(?,?,?,'02') ON CONFLICT(room,id) DO UPDATE SET name=excluded.name",room,member.team,member.name)
   s.run("INSERT INTO bindings(room,team,chat) VALUES(?,?,?) ON CONFLICT(room,team) DO UPDATE SET active=1",room,member.team,'a9:'+member.team)
  }
  s.run('UPDATE people SET team=? WHERE room=? AND id=?',member.team,room,person.id)
  if(member.stake&&['lock','price','settle'].includes(d.phase)){
   const first=member.first===true?1:0
   s.run('INSERT OR IGNORE INTO starts VALUES(?,?,?,?)',person.id,d.round,member.stakeTeam,first)
  }
 })
}
export function mount({telegram,activity,signer,a9PublicKey,room,namespace,dbPath,database,pairing,clock=Date.now,
  shortName=null,enabled=false,envelopes=false,accountOnly=false}){
 check(typeof activity?.current==='function'&&typeof activity.member==='function'&&typeof pairing?.read==='function'&&
  typeof pairing.resolve==='function'&&typeof enabled==='boolean','HOST_PORTS')
 check(shortName===null||/^[A-Za-z0-9_]{3,30}$/.test(shortName),'BOT_ENTRY')
 const actor=new FormalActivity({telegram,room,namespace,dbPath,database,now:clock})
 const {store:s}=actor
 const linkBase=shortName?'https://t.me/'+profile.bot+'/'+shortName:null
 try{
  const rewards=accountOnly?null:t9Bindings({actor,signer,a9PublicKey,clock})
  const readSession=async id=>{
   const row=s.one('SELECT uid,expires,revoked FROM t9_tickets WHERE digest=?',id)
   if(row)return {app:'T9',account:row.uid.slice(3),verified:true,expires:row.expires*1000,revoked:Boolean(row.revoked)}
   return pairing.read(id)
  }
  const resolver=async ref=>{
   const ticket=await readSession(ref)
   if(ticket?.app!=='T9'||ticket.revoked||ticket.expires<=clock())return null
   return pairing.resolve(ref,ticket.account)
  }
  const joint=accountOnly?null:bindT9({actor,rewards,upstream:{fetch:()=>deny(404)},readSession,resolveA9:resolver})
  // A9 has the only authoritative activity transport. There is no /event route.
  let cache,pending
  async function current(){
   if(cache&&cache.until>clock())return cache.row
   if(!pending)pending=activity.current().then(row=>{
    cache={row,until:Math.min(clock()+(row?5000:1500),row?.expires??Infinity)}
    return row
   }).finally(()=>{pending=null})
   return pending
  }
  async function fetch(req){
   const u=new URL(req.url),path=u.pathname.slice('/api/v43/'.length)
   if(u.origin!==profile.t9||!u.pathname.startsWith('/api/v43/')||u.search||req.headers.get('sec-fetch-site')==='cross-site')return deny()
   const read=path==='state'&&req.method==='GET'
   if(!read&&(req.method!=='POST'||req.headers.get('origin')!==profile.t9||
     !/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||'')))return deny()
   if(!['state','launch','exit','action','intent','rewards/status','rewards/starter'].includes(path)||(!read&&path==='state'))return deny(404)
   const h={cookie:req.headers.get('cookie')||''}
   try{
    if(path==='launch'){
     const raw=await req.text()
     if(raw.length>10000)return deny(400)
     const b=JSON.parse(raw)
     if(!b?.initData||Object.keys(b).length!==1)return deny(400)
     const login=await actor.launch(b.initData,h)
     return json({authenticated:true},200,login.cookies)
    }
    const t=actor.auth.read(h)
    if(!t)return json({code:'NO_SESSION',entry:linkBase||'https://t.me/A9_TonBot?start=t9'},401)
    if(path==='exit'){
     const bye=await actor.auth.exit(t)
     s.run('DELETE FROM device_context WHERE session=?',t.hash)
     return json({revoked:true},200,bye.cookies)
    }
    if(accountOnly&&!read)return deny(503,'PAUSED')
    if(path==='rewards/status')return joint.fetch(req)
    const key=actor.getActor(h),p=s.actor(key)
    let next,member
    try{
     next=await current()
     if(next)member=await activity.member(t.uid.slice(3),next.d.round)
     if(actor.auth.read(h)?.hash!==t.hash)return deny(401,'NO_SESSION')
     refreshFact(actor,next,p,member,enabled)
    }catch{
     refreshFact(actor,null)
     next=null
    }
    const ctx=actor.context(h)
    if(read){
     let data
     try{data=s.state(key,ctx.invite||'')}
     catch(e){if(e.code!=='INVITE_EXPIRED')throw e;data=s.state(key);data.inviteExpired=true}
     if(accountOnly||!envelopes){
      let paired=null
      try{paired=await pairing.resolve(t.hash,t.uid.slice(3))}catch{}
      if(actor.auth.read(h)?.hash!==t.hash)return deny(401,'NO_SESSION')
      data.state.a9Linked=Boolean(paired)
      data.state.accountOnly=accountOnly
      if(!accountOnly)data.state.starterOnly=true
      data.state.canHelp=false
     }
     data.state.linkBase=linkBase
     if(!linkBase||!envelopes)data.state.canInvite=false
     if(!envelopes&&data.invite){data.invite.available=false;data.invite.reason='红包活动暂未开放'}
     return json({...data,view:ctx.view})
    }
    if((!next||!enabled)&&path!=='rewards/starter')return deny(503,'PAUSED')
    if(path==='action'){
     const raw=await req.text()
     if(raw.length>512||actor.auth.read(h)?.hash!==t.hash)return deny()
     const b=JSON.parse(raw)
     if((b.action==='help'&&!envelopes)||!['help','remind'].includes(b.action)||b.action==='help'&&(!ctx.invite||ctx.invite!==b.token))return deny()
     const result=s.action(key,b)
     result.state.linkBase=linkBase
     return json(result)
    }
    return joint.fetch(req)
   }catch(e){return deny(e.status===401?401:e.status===409?409:503,e.status===401?'NO_SESSION':'RECHECK')}
  }
  return {T9_V43:{fetch},close:()=>s.close()}
 }catch(e){s.close();throw e}
}
