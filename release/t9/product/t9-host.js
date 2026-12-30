// Same-origin signed V4.3 service binding. No fallback to a local-mode store.
const headers={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; connect-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"}
const postPaths=['action','intent','launch','exit','rewards/status','rewards/intent','rewards/confirm','rewards/starter']
export default {async fetch(request,env){
 const u=new URL(request.url),path=u.pathname
 const reject=status=>Response.json({code:'DISCONNECTED',message:'请重新核对会话和业务连接'},{status,headers})
 if(u.origin!==ORIGIN)return reject(421)
 if(path.startsWith('/api/')){
   if(request.headers.get('sec-fetch-site')==='cross-site')return reject(403)
   const read=path==='/api/v43/state'&&request.method==='GET'
   const post=request.method==='POST'&&!u.search&&postPaths.some(n=>path==='/api/v43/'+n)
   if(!read&&!post)return reject(404)
   if(post&&(request.headers.get('origin')!==ORIGIN||!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')))return reject(403)
   if(!env.T9_V43?.fetch)return reject(503)
   try{
    const r=await env.T9_V43.fetch(request)
    if(r.redirected||!/^application\/json\b/i.test(r.headers.get('content-type')||''))return reject(502)
    const reply=new Response(r.body,{status:r.status,headers:r.headers})
    // Keep both HttpOnly login cookies separate on the way out.
    if(r.headers.getSetCookie){
      reply.headers.delete('set-cookie')
      for(const cookie of r.headers.getSetCookie())reply.headers.append('set-cookie',cookie)
    }
    for(const [k,v] of Object.entries(headers))reply.headers.set(k,v)
    return reply
   }catch{return reject(503)}
 }
 if(!['GET','HEAD'].includes(request.method))return reject(405)
 if(ENTRY!=='/'&&(path==='/'||path==='/index.html'))return new Response(null,{status:302,headers:{...headers,location:ENTRY}})
 const key=path===ENTRY?'index.html':path.slice(1)
 if(!PUBLIC.has(key))return reject(404)
 const asset=await env.ASSETS.fetch(new Request(ORIGIN+'/'+(key==='index.html'?'':key)))
 const response=new Response(request.method==='HEAD'?null:asset.body,{status:asset.status,headers:asset.headers})
 for(const [k,v] of Object.entries(headers))response.headers.set(k,v)
 return response
}}
