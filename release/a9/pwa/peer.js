// Only a fixed public path crosses origins. Never forward search, wallet params, identity or a redirect.
const peer=document.querySelector('meta[name=pwa-peer]').content
const a9=document.querySelector('meta[name=pwa-app]').content==='A9'
function link(){
 const host=document.querySelector(a9?'#header .tools':'#mast .shell')
 if(!host||host.querySelector('.pwa-peer'))return
 const a=document.createElement('a')
 a.className='pwa-peer'
 a.href=peer+(a9?(location.hash.startsWith('#/team')?'#team':''):'#/round')
 a.rel='noreferrer noopener'
 a.textContent=a9?'T9':'A9'
 a.setAttribute('aria-label',a9?'前往 T9':'回 A9 冲关')
 host.insertBefore(a,a9?host.firstChild:host.querySelector('.rules'))
}
const mast=document.querySelector(a9?'#header':'#mast')
if(mast){
 new MutationObserver(link).observe(mast,{childList:true,subtree:true})
 addEventListener('hashchange',()=>{mast.querySelector('.pwa-peer')?.remove();link()})
 link()
}
