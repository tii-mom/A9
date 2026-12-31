// Compile the signed V4.3 branch. There is no runtime query flag for changing identity or mode.
export function signedEntry(source, peer, formal=false) {
  let code=source
  function edit(a,b) {
    if(code.split(a).length!==2)throw Error('Review changed T9 contract: '+a.slice(0,55))
    code=code.replace(a,()=>b)
  }
  edit("const device=location.pathname==='/device',signed=device||location.pathname==='/trial',basePath=device?'/device':signed?'/trial':'/';",
       "const device=false,signed=true,basePath='/trial';")
  edit("new BroadcastChannel('a9-t9-simulation')","new BroadcastChannel('t9-v43-refresh')")
  edit("const toVault=signed?'':", "const toVault=signed?'<a class=\"a9-cta\" href=\"/web/#/rewards\">到 A9 核对金库 →</a>':")
  edit("仅展示签名测试结果。余额和新人卡由 A9 管理。</p>", "仅展示签名测试结果。余额和新人卡由 A9 管理。</p>${cmd('jointStarter','核对起步奖励','btn')}${toVault}")
  edit("等待 A9 确认，当前不会加入真实群聊。</p>'","需在 A9 再次确认。</p>'+(/^[A-Za-z0-9_-]{2,32}$/.test(key)?'<a class=\"btn primary big\" href=\"/web/#/team?teamId='+encodeURIComponent(key)+'\">去 A9 核对队号</a>':'')")
  edit("if(device)break;\n   busy=true;", "if(device||!navigator.onLine||!state?.rewards.some(r=>r.id===key&&r.status==='pending'&&!r.submitted)){toast('请联网核对原记录');break}\n   busy=true;")
  edit("if(busy||expired())return;busy=true;", "if(busy||expired())return;if(!navigator.onLine||!['remind','help'].includes(action)){toast('请联网核对进度');return}busy=true;")
  edit("if(entered)await load(true);", "if(entered&&await enterSigned())await load(true);")
  edit("if(state.notified&&previous", "if(previous&&previous.token!==state.token){shut();invite=data.invite||null;render()}\n if(state.notified&&previous")
  edit("if(device&&sheet.open&&state&&", "if(signed&&sheet.open&&state&&")
  edit("if(device&&sheetName==='round'", "if(signed&&sheetName==='round'")
  edit("if(first||error.code&&inv||signed&&error.code==='NO_SESSION')", "if(first||error.code&&inv||signed&&['NO_SESSION','AUTH_REQUIRED','DEVICE_ENDED','DISCONNECTED'].includes(error.code))")
  edit("const data=await response.json();","if(response.status===401||response.status===403)throw Object.assign(Error('请从已授权的 T9 入口重新登录'),{code:'NO_SESSION'});\n const data=await response.json();")
  edit("if(data.state?.mode!==(signed?'trial':'local'))throw Error('未识别的环境');","if(data.state?.mode!=='trial')throw Object.assign(Error('当前会话未确认，请重新登录'),{code:'DISCONNECTED'});")
  edit("const response=await fetch('/api/v43/'+path,{...params,", "const response=await fetch('/api/v43/'+path,{...params,credentials:'same-origin',redirect:'error',cache:'no-store',")
  edit("case 'reward':reveal(state.rewards.find(r=>r.id===key));break;",`case 'reward':{
    const entry=state.rewards.find(r=>r.id===key)
    reveal(entry)
    if(entry?.submitted&&navigator.onLine&&/^[a-f0-9]{32}$/.test(key)){
      const owner=state.token,version=epoch
      try{
        const res=await fetch('/api/v43/rewards/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:key}),credentials:'same-origin',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7500)})
        if(version!==epoch||state?.token!==owner)break
        if([401,403].includes(res.status)){shut();await load(true);break}
        if(!res.ok)break
        const value=await res.json()
        // A status hint can only trigger a fresh signed snapshot, never local credit.
        if(value.ref===key&&value.status==='CREDITED'&&version===epoch&&state?.token===owner){
          await load()
          if(state?.token===owner&&sheet.open&&sheetName==='reveal')reveal(state.rewards.find(r=>r.id===key))
        }
      }catch{/* pending until the signed state is refreshed */}
    }
    break
  }`)
  edit("case 'starter':verify();break;",`case 'starter':verify();break;
  case 'jointStarter':
  case 'jointCollect':{
   if(!navigator.onLine){toast('请联网核对原记录');break}
   const check=a==='jointStarter',version=epoch,owner=state?.token
   busy=true
   try{
    const r=await fetch(check?'/api/v43/rewards/starter':'/api/v43/intent',{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(check?{}:{id:key}),signal:AbortSignal.timeout(7500)})
    const info=await r.json()
    if(version!==epoch||owner!==state?.token)break
    if(r.status===401&&info.code==='RECHECK'){
     modal('关联 A9','<p>请用同一个 Telegram 账号登录 A9，点钱包，选择「同意关联 T9」，再回来核对。</p><a class="btn" href="https://t.me/A9_TonBot?startapp=a9_vault">打开 A9</a>')
     break
    }
    if(info.code==='PAUSED'){toast('等待 A9 开放本轮领取');break}
    if(!r.ok||!/^[a-f0-9]{32}$/.test(info.ref))throw Error()
    if(check){
     modal('起步奖励',info.eligible===true?'<p>每人限一次，无需付款、入队或邀请好友。领取后登记在 A9，转入钱包后才计入交易余额。</p>'+cta('jointCollect:'+info.ref,'领取 100 A9'):info.status==='CREDITED'?(info.delivery==='DELIVERED'?'<p>100 A9 已到账</p>':info.delivery==='PENDING'?'<p>100 A9 已登记，待到账</p>':'<p>已登记，到账待核对</p>'):info.status==='PENDING'?'<p>领取待确认，请稍后核对</p>':'<p>暂无可领取的起步奖励</p>')
    }else{
     if(info.ref!==key)throw Error()
     shut();toast(info.status==='CREDITED'?'100 A9 已登记，以钱包到账为准':'等待 A9 确认，请稍后核对')
    }
   }catch{if(version===epoch&&owner===state?.token)toast('请确认两端登录的是同一账号，稍后核对原记录')}
   finally{busy=false}
   break
  }`)
  edit("shut();busy=false;await load();rewards();toast('已提交，等待 A9 确认');","const ack=await res.json();shut();busy=false;await load();rewards();toast(ack.ref===key&&ack.status==='CREDITED'&&state?.rewards.some(r=>r.id===key&&r.status!=='pending')?'已存入 A9 金库':'已提交，等待 A9 确认');")
  // Preserve V4.3 state polling, intent acceptance (202 is pending), and the original help/notify path.
  code=code.replaceAll('/web/#/',peer+'/#/').replaceAll('/mini/#/',peer+'/#/').replaceAll('/web/avatar.svg','/a9/avatar.svg')
  if(formal){
    edit("if(response.status===401||response.status===403)throw Object.assign(Error('请从已授权的 T9 入口重新登录'),{code:'NO_SESSION'});", "if(response.status===401||response.status===403){const v=await response.json().catch(()=>({}));throw Object.assign(Error('请从 Telegram 登录'),{code:'NO_SESSION',entry:v.entry})}")
    edit("function landing(){",`function accountPanel(){
 const linked=state.a9Linked===true;
 return '<section class="load"><img src="/t9.svg" width="60" alt="T9"><h2>'+(linked?'已关联 A9':'关联 A9 账户')+'</h2><p>'+(linked?(state.round?'第 '+state.round+' 轮':'等待 A9 新一轮开启'):'在 A9 登录后，点钱包，选择「同意关联 T9」。')+'</p><a class="btn primary big" href="https://t.me/A9_TonBot?startapp=a9_vault">'+(linked?'打开 A9':'去 A9 关联')+'</a>'+(linked&&state.starterOnly?cmd('jointStarter','核对起步奖励','btn'):'')+cmd('retry','刷新状态','btn')+(tab()==='me'?cmd('accountExit','退出 T9','btn'):'')+'</section>'
}
function landing(){
 if(state.accountOnly||state.starterOnly)return accountPanel();`)
    edit("function profile(){","function profile(){if(state.accountOnly||state.starterOnly)return accountPanel();")
    edit("case 'starter':verify();break;",`case 'accountExit':{
      const out=await fetch('/api/v43/exit',{method:'POST',headers:{'content-type':'application/json'},body:'{}',credentials:'same-origin',redirect:'error',cache:'no-store'});
      if(out.ok&&(await out.json()).revoked)location.replace('/');else toast('退出未确认，请重试');
      break
    }
    case 'starter':verify();break;`)
    edit("basePath='/trial'", "basePath='/'")
    edit("data.state?.mode!=='trial'", "data.state?.mode!=='mainnet'")
    edit("const token=()=>device?null:new URL(location.href).searchParams.get('invite');","const token=()=>null;")
    edit("const view=device?deviceInfo.view:new URL(location.href).searchParams.get('view');","const view=data.view;")
    edit("if(data.invite)invite=data.invite;","if(ignoreInvite)delete data.invite;if(data.invite)invite=data.invite;")
    edit("++epoch;if(device)ignoreInvite=true;","++epoch;ignoreInvite=true;")
    edit("const link=()=>location.origin+basePath+'?invite='+encodeURIComponent(state.token);","const link=()=>state.linkBase+'?startapp=t9_'+state.token;")
    edit("const url=device?deviceInfo.linkBase+'?startapp=t9_'+state.token+(team?'_team':report?'_report':''):link()+(report?'&view=report':team?'&view=team':'');",
      "if(!state.linkBase||!state.linkBase.startsWith('https://t.me/A9_TonBot/'))return toast('邀请入口尚未开放');const url=link()+(team?'_team':report?'_report':'');")
    edit("if(e!==epoch)return;\n  if(device&&['NO_SESSION'", "if(e!==epoch)return;\n  if(error.code==='NO_SESSION'){shut();state=invite=null;$('#dock').replaceChildren();$('#mast').replaceChildren();app.innerHTML='<section class=load><img src=/t9.svg width=54 alt=T9><h2>T9</h2><p>打开 A9 机器人，点「打开 T9」。</p><a class=btn href=https://a9.lat/>回到 A9</a></section>';const link=app.querySelector('a');if(error.entry==='https://t.me/A9_TonBot?start=t9'){link.href=error.entry;link.textContent='在 Telegram 打开 T9'}else if(typeof error.entry==='string'&&error.entry.startsWith('https://t.me/A9_TonBot/')&&/^[A-Za-z0-9_]{3,30}$/.test(error.entry.slice('https://t.me/A9_TonBot/'.length))){link.href=error.entry;link.textContent='在 Telegram 打开 T9'}return}\n  if(device&&['NO_SESSION'")
    for(const [a,b] of Object.entries({
     '本次仅核验测试记录。':'冲关以 A9 确认结果为准。','模拟奖励不能提现或抵扣真实本金。':'到账情况请到 A9 金库核对。',
     '仅供模拟体验，不可变现':'奖励以 A9 到账回执为准','签名测试回执':'签名回执','模拟结算战报':'结算战报','模拟当前价':'当前价',
     '本地模拟 · 不会发出真实交易或消息':'轮次和结算以 A9 为准','由群管理员在测试群确认绑定，A9 同步后显示。当前未连接真实 Telegram。':'由群管理员在 A9 确认绑定，完成后将在这里显示。',
     ' 模拟 A9':' A9','签名联调账号':'Telegram 账号','签名联调':'A9','仅展示签名测试结果。':'奖励以到账记录为准。',
     'A9 已确认领取 · 测试回执':'A9 已确认到账','双方都有模拟 A9':'双方可得 A9','一份模拟 A9':'一份 A9',
     '模拟小时均价':'小时均价','最新模拟价':'最新价格','本地模拟</small>':'双人红包</small>',
     '仅本机可用 · 不会自动发送<br>用其他浏览器或无痕窗口打开，体验好友视角。':'复制后发给好友，由对方在 Telegram 打开。',
     '复制本机':'复制','已订阅测试提醒，不会实际发送':'已记录提醒偏好','请检查本地预览服务后重试':'请稍后重试',
     '请从已授权的 T9 入口重新登录':'请从 Telegram 重新打开 T9'
    }))code=code.replaceAll(a,b)
  }
  return `import {readTelegramInitData} from '/a9/launch.js';
async function enterSigned(){
  const hash=location.hash;
  if(!hash.includes('tgWebAppData')&&!window.Telegram?.WebApp?.initData)return true;
  const initData=readTelegramInitData({hash,search:'',webApp:window.Telegram?.WebApp});
  history.replaceState(null,'','${formal?'/':'/trial'}');
  try {
    if(!initData||!navigator.onLine)throw Error();
    const response=await fetch('/api/v43/launch',{method:'POST',cache:'no-store',credentials:'same-origin',redirect:'error',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({initData}),signal:AbortSignal.timeout(7500)});
    if(!response.ok)throw Error();
    return true
  }catch{entered=false;app.textContent='登录未确认，请从 T9 授权入口重新打开。';return false}
}
${code}
window.addEventListener('online',()=>{if(!busy&&entered)void load(!state)});
window.addEventListener('focus',()=>{if(!busy&&state&&entered)void load()});
window.addEventListener('offline',()=>{shut();toast('离线中，请联网核对原记录，操作不会自动重试')});`
}
