const retry=document.getElementById('retry')
const statusLine=document.querySelector('[role=status]')
const prefs=new URLSearchParams(location.search)
const en=prefs.get('lang')==='en'
const light=prefs.get('theme')==='light'
if(en){
 document.documentElement.lang='en'
 document.title='A9 · Offline'
 document.querySelector('h1').textContent='You’re offline'
 document.getElementById('privacy').textContent='Account and order details are hidden while offline.'
 document.getElementById('receipt').textContent='Returning from your wallet doesn’t confirm payment. Check the original order in Vault. Do not pay again.'
 retry.textContent='Reconnect'
}
if(light)document.documentElement.dataset.theme='light'
// Recover only fixed public destinations. Never repeat a checkout, login,
// wallet callback, Telegram payload or arbitrary URL on reconnect.
const target=new URL(retry.getAttribute('href'),location.origin)
if(en)target.searchParams.set('lang','en')
if(light)target.searchParams.set('theme','light')
const route=location.hash.slice(1).split(/[?#]/,1)[0]
if(/^\/(round|market|rewards|vault|records|team|rules)$/.test(route))target.hash=route
if(/^#\/(market\/history|rewards\?view=(orders|boxes)|market\?tab=(fusion|chests|trade&view=(buy|sell|orders)))$/.test(location.hash)){
 target.hash=location.hash
}
retry.href=target.href
retry.onclick=event=>{
 event.preventDefault()
 if(!navigator.onLine){
  statusLine.textContent=en?'Still offline. Check your connection and try again.':'仍未联网，请检查网络后重试。'
  return
 }
 history.replaceState(null,'',target.href)
 location.reload()
}
addEventListener('online',()=>{statusLine.textContent=en?'Back online. Tap Reconnect to continue.':'网络已恢复，请点「重新连接」。'})
addEventListener('offline',()=>{statusLine.textContent=''})
