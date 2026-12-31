import {readFileSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve,extname} from 'node:path'
import assert from 'node:assert/strict'
import {profile} from '../finish/services.mjs'
const {chromium}=createRequire(import.meta.url)('playwright')
const worker=(await import('data:text/javascript;base64,'+readFileSync('candidate/T9/_worker.js').toString('base64'))).default
const origin=profile.t9
const headers={'.js':'text/javascript','.css':'text/css','.html':'text/html; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.webp':'image/webp','.mjs':'text/javascript'}
const assets={fetch(req){
 const path=new URL(req.url).pathname, file=resolve('candidate/T9',path==='/'?'index.html':path.slice(1))
 assert(file.startsWith(resolve('candidate/T9')+'/'))
 return new Response(readFileSync(file),{headers:{'content-type':headers[extname(file)]||'application/octet-stream'}})
}}
export async function phone(host,signed,delivered=false){
 const env={...host,ASSETS:assets}
const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
const events=[],errors=[]
try{
 const ctx=await browser.newContext({viewport:{width:390,height:844},isMobile:true,serviceWorkers:'block'})
 await ctx.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url())
  if(url.origin!==origin){errors.push('external');return route.abort()}
  const res=await worker.fetch(new Request(url,{headers:await req.allHeaders(),method:req.method(),body:req.postData()||undefined}),env)
  const h=Object.fromEntries(res.headers)
  if(res.headers.getSetCookie().length)h['set-cookie']=res.headers.getSetCookie().join('\n')
  if(url.pathname==='/'||url.pathname.startsWith('/api/'))events.push([url.pathname,res.status])
  await route.fulfill({status:res.status,headers:h,body:Buffer.from(await res.arrayBuffer())})
 })
 const p=await ctx.newPage()
 p.on('pageerror',e=>errors.push(e.message.slice(0,90)))
 p.setDefaultTimeout(4000)
 await p.goto(origin+'/#tgWebAppData='+encodeURIComponent(signed))
 await p.getByText('我的',{exact:true}).click()
 await p.getByText('核对起步奖励',{exact:true}).click()
 if(delivered){
  await p.getByText('100 A9 已到账',{exact:true}).waitFor()
  assert.equal(await p.getByText('领取 100 A9',{exact:true}).count(),0)
  assert.equal(events.filter(([path])=>path==='/api/v43/intent').length,0)
  assert.deepEqual(errors,[])
  await p.screenshot({animations:'disabled',path:'output/playwright/delivered.png'})
  writeFileSync('evidence/phone-delivered.json',JSON.stringify({mobile:'390x844 Chromium',production:false,events,errors},null,2))
  return
 }
 await p.getByText('领取 100 A9',{exact:true}).waitFor()
 await p.screenshot({animations:'disabled',path:'output/playwright/starter.png'})
 assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
 await p.getByText('领取 100 A9',{exact:true}).click()
 await p.getByText('100 A9 已登记，以钱包到账为准',{exact:true}).waitFor()
 await p.getByText('核对起步奖励',{exact:true}).click()
 await p.getByText('100 A9 已登记，待到账',{exact:true}).waitFor()
 await p.screenshot({animations:'disabled',path:'output/playwright/registered.png'})
 assert.equal(events.filter(([path])=>path==='/api/v43/intent').length,1)
 assert.deepEqual(errors,[])
 writeFileSync('evidence/phone.json',JSON.stringify({mobile:'390x844 Chromium',production:false,events,errors},null,2))
 }catch(e){console.log(events,errors);throw e}finally{await browser.close()}
}
