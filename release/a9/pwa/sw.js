// Scope and integrity list are injected by the product build. There is deliberately no background sync.
const {root,assets,ver,prefix,disabled}=config
const current=prefix+ver,offline=root+'offline.html'
async function checked(r,path){
 if(!r||r.status!==200||r.redirected||!r.url||r.url!==location.origin+path||r.headers.has('Content-Range'))return false
 const bytes=await crypto.subtle.digest('SHA-256',await r.clone().arrayBuffer())
 return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('')===assets[path]
}
// Late requests from a retiring worker must never recreate a deleted version.
let handle
async function asset(path,installing=false){
 const url=location.origin+path
 let cache
 try{
  if(!handle&&(installing||await caches.has(current))){
   handle??=caches.open(current).catch(e=>{handle=null;throw e})
  }
  cache=await handle
  const r=await cache?.match(url)
  if(await checked(r,path))return r
  if(r)await cache.delete(url)
 }catch(error){
  // Storage can be evicted or blocked after activation. A verified network
  // response is still usable, but a partial installation must never activate.
  if(installing)throw error
 }
 const net=await fetch(url,{cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'})
 if(!await checked(net,path))throw Error('resource mismatch')
 try{await cache?.put(url,net.clone())}catch(error){if(installing)throw error}
 return net
}
self.addEventListener('install',ev=>ev.waitUntil((async()=>{
 if(disabled)return
 // Limit concurrent downloads and settle every write before a rollback.
 const paths=Object.keys(assets)
 for(let i=0;i<paths.length;i+=3){
  const batch=await Promise.allSettled(paths.slice(i,i+3).map(path=>asset(path,true)))
  const failed=batch.find(r=>r.status==='rejected')
  if(failed){await caches.delete(current);throw failed.reason}
 }
})()))
self.addEventListener('activate',ev=>ev.waitUntil((async()=>{
 for(const k of await caches.keys())if(k.startsWith(prefix)&&(disabled||k!==current))await caches.delete(k)
 if(disabled)await self.registration.unregister()
 else await self.clients.claim()
})()))
self.addEventListener('fetch',e=>{
 const r=e.request,u=new URL(r.url)
 if(disabled||r.method!=='GET'||u.origin!==location.origin||r.headers.has('Range')||r.headers.has('Authorization'))return
 if(r.mode==='navigate'&&[config.home,'/index.html','/'].includes(u.pathname)){
  const fallback=u.searchParams.get('lang')==='en'
   ?'Reconnect and reopen A9. Check the original order. Do not pay again.'
   :'请联网重新打开 A9，核对原订单，勿重复付款。'
  e.respondWith(fetch(r,{cache:'no-store'}).catch(()=>asset(offline).catch(()=>new Response(fallback,{headers:{'Content-Type':'text/plain;charset=utf-8','Cache-Control':'no-store'}}))))
 }else if(u.href===u.origin+u.pathname&&Object.hasOwn(assets,u.pathname)){
  e.respondWith(asset(u.pathname).catch(()=>new Response('Public resource unavailable',{status:503,headers:{'Cache-Control':'no-store'}})))
 }
})
// No arbitrary body, route or identifiers from the sender reach the OS.
const shown=new Set()
self.addEventListener('push',event=>{
 if(disabled||!event.data)return
 let p
 try{p=event.data.json()}catch{return}
 if(p?.app!==config.app||!['round','receipt','reward'].includes(p.kind))return
 if(typeof p.id!=='string'||!/^[-a-f0-9]{16,64}$/.test(p.id)||shown.has(p.id)||
    !Number.isSafeInteger(p.expires)||p.expires<=Date.now()||p.expires>Date.now()+86400000)return
 if(shown.size>=128)shown.delete(shown.values().next().value)
 shown.add(p.id)
 event.waitUntil(self.registration.showNotification(config.app,{
   body:'有新进度，请登录后查看。',tag:config.app+'-'+p.kind,renotify:false,
   icon:'/pwa/192.png',badge:'/pwa/192.png'
 }))
})
self.addEventListener('notificationclick',event=>{
 event.notification.close()
 if(disabled)return
 event.waitUntil((async()=>{
   const wins=await clients.matchAll({type:'window',includeUncontrolled:true})
   const win=wins.find(c=>new URL(c.url).origin===location.origin&&new URL(c.url).pathname===config.home)
   if(win)return win.focus()
   return clients.openWindow(new URL(config.home,location.origin).href)
 })())
})
