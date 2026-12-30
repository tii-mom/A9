// No local identity, wallet listeners, order queue or automatic notification consent.
const app=document.querySelector('meta[name=pwa-app]').content
const online=()=>{document.documentElement.toggleAttribute('data-pwa-offline',!navigator.onLine)}
online()
addEventListener('offline',online)
addEventListener('online',online)
addEventListener('click',event=>{
 if(navigator.onLine)return
 const target=event.target.closest('[data-connect], [data-action], [data-act], button[type=submit], .btn.primary')
 if(!target||target.matches('[data-act=close],[data-action=close],[data-act=retry]'))return
 event.preventDefault();event.stopImmediatePropagation()
},true)
if('serviceWorker' in navigator&&window.isSecureContext){
 navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).then(reg=>{
   const waiting=()=>{if(reg.waiting&&navigator.serviceWorker.controller)document.documentElement.setAttribute('data-pwa-update',app)}
   waiting()
   reg.addEventListener('updatefound',()=>reg.installing?.addEventListener('statechange',waiting))
   let last=Date.now()
   document.addEventListener('visibilitychange',()=>{
     if(!document.hidden&&navigator.onLine&&Date.now()-last>30*60*1000){
       last=Date.now();reg.update().catch(()=>{})
     }
   })
 }).catch(()=>document.documentElement.setAttribute('data-pwa-disabled',''))
}
