// Private T9_V43 service for t9.lat. A single campaign owns its transactional
// SQLite store. D1, Telegram bot credentials and wallet access remain at A9.
import {DurableObject} from 'cloudflare:workers'
import {startT9} from './runtime.mjs'
function sqlite(storage){
 const sql=storage.sql
 return {
  atomic:operation=>storage.transactionSync(operation),
  exec(ddl){
   const text=ddl.replace(/^PRAGMA (?:busy_timeout|journal_mode|foreign_keys)=[^;]+;?/gmi,'').trim()
   if(text)sql.exec(text)
  },
  prepare(query){
   return {
    get:(...args)=>sql.exec(query,...args).toArray()[0],
    all:(...args)=>sql.exec(query,...args).toArray(),
    run(...args){
     sql.exec(query,...args)
     return sql.exec('SELECT changes() changes, last_insert_rowid() lastInsertRowid').one()
    }
   }
  },
  close(){}
 }
}
export class Campaign extends DurableObject {
 constructor(ctx,env){
  super(ctx,env)
  const room=Number(env.T9_ROOM)
  const accountOnly=env.T9_ACCOUNT_ONLY==='1',enabled=env.T9_STARTER==='1'
  if(!env.A9_AUTHORITY||!env.T9_NAMESPACE||!(accountOnly&&env.T9_STARTER==='0'||
     env.T9_ACCOUNT_ONLY==='0'&&['0','1'].includes(env.T9_STARTER)&&env.T9_SIGNER&&env.A9_VERIFY_KEY))
    throw Error('T9_UNCONFIGURED')
  this.app=startT9({authority:env.A9_AUTHORITY,room,namespace:env.T9_NAMESPACE,
    database:sqlite(ctx.storage),dbPath:'/t9.lat',accountOnly,enabled,a9PublicKey:env.A9_VERIFY_KEY,
    signer:accountOnly?null:{role:'T9',room,publicKey:env.T9_VERIFY_KEY,sign:raw=>env.T9_SIGNER.sign(raw)}})
 }
 fetch(req){return this.app.T9_V43.fetch(req)}
}
export default {async fetch(req,env){
 const u=new URL(req.url)
 if(u.origin!=='https://t9.lat'||!u.pathname.startsWith('/api/v43/')||!/^[1-9][0-9]{0,8}$/.test(env.T9_ROOM))
   return Response.json({code:'SCOPE'},{status:403})
 const id=env.CAMPAIGNS.idFromName('t9.lat:'+env.T9_ROOM)
 return env.CAMPAIGNS.get(id).fetch(req)
}}
