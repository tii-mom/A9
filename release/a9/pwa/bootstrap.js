// No local identity, wallet listeners, order queue or automatic notification consent.
const app=document.querySelector('meta[name=pwa-app]').content
const root=document.documentElement
const notice=document.querySelector('.pwa-status')
// Stay in normal flow below the controls, including under the previous
// worker's stylesheet, where .pwa-status was a fixed overlay.
notice.className='pwa-notice'
document.getElementById('header').after(notice)
function statusText(){
 const en=root.lang==='en'
 if(!navigator.onLine)return en?'Offline · Orders won’t be resubmitted.':'已离线，订单不会自动重提。'
 if(root.hasAttribute('data-pwa-update'))return en?'Update ready. Finish your task, then close all A9 windows.':'新版已就绪。完成操作后，请关闭所有 A9 窗口。'
 if(root.hasAttribute('data-pwa-disabled'))return en?'Offline mode unavailable.':'离线功能暂不可用。'
 return ''
}
function paint(){
 root.toggleAttribute('data-pwa-offline',!navigator.onLine)
 const text=statusText()
 if(notice.textContent!==text)notice.textContent=text
}
new MutationObserver(paint).observe(root,{attributes:true,attributeFilter:['lang']})
paint()
addEventListener('offline',paint)
addEventListener('online',paint)
addEventListener('click',event=>{
 if(navigator.onLine)return
 const target=event.target.closest('[data-connect], [data-action], [data-act], button[type=submit], .btn.primary')
 if(!target||target.matches('[data-act=close],[data-act=retry],[data-action=close],[data-action=language],[data-action=theme],[data-action=rules]'))return
 event.preventDefault();event.stopImmediatePropagation()
},true)
if('serviceWorker' in navigator&&window.isSecureContext){
 navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).then(reg=>{
   const update=()=>{
     if(reg.waiting&&navigator.serviceWorker.controller)root.setAttribute('data-pwa-update',app)
     else root.removeAttribute('data-pwa-update')
     root.toggleAttribute('data-pwa-disabled',!reg.active&&!reg.waiting&&!reg.installing)
     paint()
   }
   const watch=()=>{
     reg.installing?.addEventListener('statechange',update)
     update()
   }
   watch()
   reg.addEventListener('updatefound',watch)
   navigator.serviceWorker.addEventListener('controllerchange',update)
   let last=Date.now()
   document.addEventListener('visibilitychange',()=>{
     if(!document.hidden&&navigator.onLine&&Date.now()-last>30*60*1000){
       last=Date.now();reg.update().catch(()=>{})
     }
   })
 }).catch(()=>{root.setAttribute('data-pwa-disabled','');paint()})
}
