import{A as tt,B as at,D as rt,I as it,J as Ee,K as x,L as V,M as e,P,Q as I,R as Q,S as J,T as D,U as nt,V as xe,W as Me,X as j,Y as G,Z,_ as Pe,aa as st,b as K,ba as ot,c as B,ca as be,d as X,da as C,e as Te,ea as ee,f as N,fa as te,g as We,ga as ve,h as _e,ha as S,i as de,ia as pe,j as fe,ja as Le,k as Ke,ka as lt,la as ct,ma as R,na as ie,oa as U,pa as we,qa as Ne,ra as Be,sa as ye,t as Je,ta as De,u as Ze,ua as dt,v as et,va as ne,z as g}from"./shared-chunk.js";function pt(t,a){return`<section class="rule loss-guide">
    <h3>${g("shieldAlert",18)}${t("会损失多少本金？","How much could I lose?")}</h3>
    <p>${t("未通关时，按开轮后每笔本金的入账时间分档：不足 6 小时入账按 5%，刚好满 6 小时及之后入账按 10%；同一凭证跨两段入账的，各段分别计算。","If the round fails, each deposit is tiered by when it was credited after the round opened: less than 6 hours loses 5%, and at hour 6 or later (including exactly at hour 6) loses 10%. Deposits in both tiers on one ticket are calculated separately.")}</p>
    ${a(t("开轮后不足 6 小时入账","Credited before hour 6"),"5%")}
    ${a(t("开轮满 6 小时起入账","Credited at hour 6 or later"),"10%")}
    ${a(t("锁仓期内提前解押","Early exit during staking"),"15%")}
    <p class="card-final">${t("锁仓后卡不退。提前解押后，本轮不能再参加。","Used cards are not returned. If you exit early, you can’t re-enter this round.")}</p>
  </section>
  <ol class="round-steps">
    <li>${g("cards",18)}<h3>${t("选卡锁仓","Stake once")}<span>${t("24 小时","24 hours")}</span></h3>
      <p>${t("每轮限一次，选 <b>1–3 张卡</b>。按卡面总额准备 A9，另备 GRAM 付网络费。","Choose <b>1–3 cards</b> once per round. Match their total with your own A9. Keep GRAM for network fees.")}</p></li>
    <li>${g("target",18)}<h3>${t("冲价","Reach the target")}<span>${t("12 小时","12 hours")}</span></h3>
      <p>${t("每小时算一段。12 段中<b>至少 8 段</b>的时间加权均价达到目标价才通关。冲价结束后结算。","To pass, the time-weighted average price must reach the target in <b>at least 8 of 12</b> hourly periods. Settlement follows.")}</p></li>
    <li>${g("wallet",18)}<h3>${t("通关后申请领取","Claim after a pass")}</h3>
      <p>${t("结算后可申请领回<b>全部本金 + 个人奖金的 20%</b>。其余奖金从结算起分 <b>14 天</b>逐秒解锁。实际到账请查钱包。","After settlement, you can claim <b>all your principal plus 20% of your reward</b>. The rest unlocks every second over <b>14 days</b>. Check your wallet for receipt.")}</p></li>
  </ol>`}var mt=[["墨镜","Shades"],["小葵","Sunny"],["黑胶","Vinyl"],["胡桃","Hazel"],["胡子","Bear"],["银杏","Ginkgo"],["冷泡","Brew"],["海盐","Sea Salt"],["琥珀","Amber"],["雨果","Hugo"],["闪电","Volt"],["月桂","Laurel"],["薄荷","Mint"],["星野","Nova"],["并肩","Side by Side"],["心动","Crush"],["月食","Eclipse"],["星猫","Astrocat"],["花火","Bloom"],["果冻","Jelly"]],ke=t=>e(...mt[t-1]),se=(t,a,n,r="")=>`<button class="btn ${r}" data-action="${t}">${g(a,18)}${n}</button>`;function ue(){let t=document.documentElement.dataset.theme==="dark",a=x.settings.pulseAvatar;R(e("演示账户","Demo account"),`
    <button class="identity" data-action="avatars">
      <span class="portrait-edit">${be(a,74)}${g("edit",18)}</span>
      <span><b>${ke(a)}</b><small>${e("更换头像","Change avatar")} <span class="pocket">· ${P(a)} / 20</span></small></span>${g("chevronRight")}
    </button>
    <div class="account-links">
      <a href="#/rewards">${g("vault")}<span>${e("我的金库","My vault")}<small>${x.masked?"••••••":'<span class="pocket">'+X(D()).text+' A9</span> · <span class="pocket">'+X(te()).text+" GRAM</span>"}</small></span>${g("chevronRight",17)}</a>
      <button data-action="poster">${g("share")}<span>${e("我的邀请卡","My invite card")}<small>${e("存海报或分享战队链接","Save poster or share link")}</small></span>${g("chevronRight",17)}</button>
      ${it(e)}
    </div>
    <div class="pair">${se("lang","globe",e("English","中文"))}${se("theme",t?"sun":"moon",t?e("浅色","Light"):e("深色","Dark"))}</div>
    <p class="hint">${e("演示钱包","Demo wallet")} · ${x.masked?"••••••":x.user.shortAddress}<br>${e("头像存本机，刷新重置模拟资产。","Avatar stays here. Reload resets demo funds.")}</p>
    <nav class="legal-links" aria-label="${e("条款与隐私","Terms and privacy")}">${at(e)}</nav>`)}var ut=t=>`${be(t,94)}<strong>${ke(t)}</strong><small>${P(t)} / 20</small>`;function gt(){let t=S.open,a=x.settings.pulseAvatar;R(e("选择头像","Choose avatar"),`
    <div class="face-preview" aria-live="polite">${ut(a)}</div>
    <div class="face-grid" aria-label="${e("头像","Avatars")}">
      ${mt.map((s,i)=>`<button type="button" aria-pressed="${a===i+1}" aria-label="${e(...s)}" data-face="${i+1}">${be(i+1,60)}${g("check",13)}</button>`).join("")}
    </div>
    <div class="pair">${se("face-image","download",e("保存图片","Save PNG"))}${se("face-confirm","check",e("使用头像","Use avatar"),"primary")}</div>`,t?"profile":"");let n=S.querySelector(".face-grid"),r=[...n.children];function l(s){r[a-1].setAttribute("aria-pressed","false"),a=Number(s.dataset.face),s.setAttribute("aria-pressed","true"),S.querySelector(".face-preview").innerHTML=ut(a)}n.onclick=s=>{let i=s.target.closest("button");i&&l(i)},n.onkeydown=s=>{let i={ArrowLeft:-1,ArrowRight:1,ArrowUp:-5,ArrowDown:5}[s.key];if(!i)return;s.preventDefault();let c=r[(Number(s.target.dataset.face)-1+i+20)%20];c.focus(),l(c)};let o=S.querySelector('[data-action="face-confirm"]');o.onclick=()=>{let s=ot(a);t?ue():ie(),U(s?e("头像已更新","Avatar updated"):e("仅本次浏览有效","Saved for this visit only"))},S.querySelector('[data-action="face-image"]').onclick=async()=>{try{let s=document.createElement("canvas");s.width=s.height=1024,s.getContext("2d").drawImage(await Oe(Pe(a)),0,0,1024,1024),ht(s,"A9-"+P(a))}catch{U(e("图片载入失败，请重试","Could not load image. Try again."))}}}function ht(t,a){let n=document.createElement("a");n.download=a+".png",n.href=t.toDataURL("image/png"),n.click()}async function Oe(t){let a=new Image;return a.src=t,await a.decode(),a}function Gt(t){let a=new URL(location.pathname,location.origin);return a.searchParams.set("lang",e("zh","en")),a.searchParams.set("ref",x.user.referralCode),a.searchParams.set("from",t),a.hash="/team",a.href}async function oe(t){try{await navigator.clipboard.writeText(t),U(e("已复制","Copied"))}catch{let a=document.createElement("textarea");a.value=t,a.readOnly=!0,a.className="fallback";let n=S.open?S.querySelector(".sheet"):document.body;n.querySelector(".fallback")?.remove(),n.append(a),a.focus(),a.select(),U(e("请长按复制","Select and copy"))}}function Ge(t){let a=x.settings.pulseAvatar,n=Gt(a),r=x.user.referralCode;R(e("战队邀请卡","Squad invite"),`
    <div class="print-wrap"><canvas class="print-card" width="1080" height="1260" role="img" aria-label="${ke(a)} · A9 · ${r}"></canvas></div>
    <div class="print-themes">${[e("荧光","Lime"),e("夜幕","Night"),e("银箔","Silver")].map((i,c)=>`<button data-design="${c}" aria-pressed="${c===0}" disabled><i></i>${i}</button>`).join("")}</div>
    <button data-action="copy" class="copy-code">${e("演示邀请码","Demo code")}<b>${r}</b>${g("copy",17)}</button>
    <div class="pair">${se("export","download",e("保存海报","Save poster"))}${se("spread",navigator.share?"share":"link",navigator.share?e("分享邀请","Share invite"):e("复制链接","Copy link"),"primary")}</div>
    <p class="fine">${location.hostname==="127.0.0.1"||location.hostname==="localhost"?e("本机预览生成本机链接。请在公网版保存可转发海报。","Local preview. Use the public site to make a shareable poster."):e("分享头像与演示邀请，不含资产或钱包地址。","Only your avatar and demo invitation are shared.")}</p>`,t);let l=S.querySelector("canvas"),o=S.querySelector("[data-action=export]");o.disabled=!0;let s=[...S.querySelectorAll("[data-design]")];Ut(a,n).then(i=>{if(!l.isConnected)return;let c=p=>{Ft(l,a,r,p,i),s.forEach((b,h)=>b.setAttribute("aria-pressed",h===p)),matchMedia("(prefers-reduced-motion: reduce)").matches||l.animate([{opacity:.81,scale:.976},{opacity:1,scale:1}],{duration:190,easing:"ease-out"})};c(0),o.disabled=!1,s.forEach((p,b)=>{p.disabled=!1,p.onclick=()=>c(b)})}).catch(()=>{l.isConnected&&(l.parentElement.textContent=e("海报载入失败，仍可分享链接。","Poster unavailable. You can still share a link."))}),o.onclick=()=>ht(l,"A9-invite-"+P(a)),S.querySelector("[data-action=spread]").onclick=async()=>{if(navigator.share)try{await navigator.share({title:"A9",text:e("最后一格，能过吗？来猜一轮，无需钱包。","Can the last hour save the round? Try it without a wallet."),url:n});return}catch(i){if(i.name==="AbortError")return}oe(n)}}async function Ut(t,a){let[{default:n},r,l]=await Promise.all([import("./shared-qrcode.js"),Oe(Pe(t)),Oe("mark.svg"),document.fonts.ready]),o=n(0,"M");return o.addData(a),o.make(),{matrix:o,img:r,logo:l}}function Ft(t,a,n,r,{matrix:l,img:o,logo:s}){let i=t.getContext("2d"),c="#03090c",p="#31f92e",b="#fafcfb",h=r===1,y=r===2,m=h?b:c,u=i.createLinearGradient(100,50,850,880),v=h?["#121d1b","#172128","#0b1715","#142e22"]:y?["#aab3cf","#f0fbfc","#adecdb","#b1bcee","#fff2ff","#aab1cd"]:["#ccffdb","#45ff48","#31f92e","#a7ffc2"];v.forEach((k,E)=>u.addColorStop(E/(v.length-1),k));let w=(k,E,re,qe,ze,Ie)=>{i.fillStyle=Ie,i.beginPath(),i.roundRect(k,E,re,qe,ze),i.fill()},M=(k,E,re,qe,ze,Ie,Ot="left")=>{i.fillStyle=Ie,i.textAlign=Ot,i.font=ze+" "+qe+'px Rubik, "PingFang SC", sans-serif',i.fillText(k,E,re,915)};w(0,0,1080,1260,0,c),w(0,0,1080,854,0,u),i.save(),i.beginPath(),i.rect(0,0,1080,854),i.clip(),i.strokeStyle=h?"#52ef6340":"#10172832",i.lineWidth=2.3;for(let k=0;k<46;k++)i.beginPath(),i.ellipse(540,402,279+13*k,260+k*6,(y?1:-1)*(.36+k*.01),0,2*Math.PI),i.stroke();i.fillStyle=h?p:c;for(let[k,E,re]of[[204,490,24],[865,271,29],[903,613,13],[133,411,11]])i.beginPath(),i.ellipse(k,E,re,re*.74,-.64,0,Math.PI*2),i.fill();i.restore(),w(56,38,112,112,56,c),i.drawImage(s,66,52,88,88),M("AVATAR   /   "+P(a),1018,101,34,600,m,"right"),w(296,161,488,488,244,h?p:b),w(302,167,476,476,238,c),i.save(),i.beginPath(),i.arc(540,405,226,0,Math.PI*2),i.clip(),i.drawImage(o,314,179,452,452),i.restore(),i.save(),i.beginPath(),i.rect(0,655,1080,200),i.clip(),w(0,655,1080,200,0,u),i.restore(),M(ke(a),540,783,94,700,m,"center");for(let k=0;k<21;k++)w(30+k*50,851,24,5,2,h?"#607069":"#242b29");M(e("加入我的 A9 战队","Join my A9 squad"),58,966,62,620,b),M(e("演示邀请","DEMO INVITE"),60,1069,36,500,"#b7c3c1"),M(n,54,1172,94,650,p);let T=l.getModuleCount(),d=Math.floor(296/(T+8)),$=884-Math.floor(T*d/2),F=1057-Math.floor(T*d/2);w(736,909,296,296,22,b),i.fillStyle=c;for(let k=0;k<T;k++)for(let E=0;E<T;E++)l.isDark(k,E)&&i.fillRect($+E*d,F+k*d,d,d)}var O=V.detail,A=t=>B(t)+" A9",$e=(t,a,n,r="")=>`<div class="focus-value">
  <div><span>${t}</span><strong class="${a.length>16?"exact":""}">${a}</strong>${r?"<small>"+r+"</small>":""}</div>
  <i class="instrument ${n}" aria-hidden="true"></i>
  </div>`,ft=(t,a)=>`<div class="track" aria-label="${a}"><i style="width:${Math.min(100,Math.max(0,t))}%"></i></div>`,xt=()=>`<time data-clock>${ye()}</time>`,f=(t,a,n)=>`<div class="keyline"><span>${g(t,18)}${a}</span><b>${n}</b></div>`,W=t=>`<p class="footnote">${g("shieldAlert",17)}<span>${t}</span></p>`,le=(t,a,n=!1)=>`<button class="btn wide ${n?"primary":""}" data-action="${t}">${a}${g("arrowRight",18)}</button>`;function bt(t){let a=e("最低附款","Minimum attached"),n=e("存储欠费可能提高附款。实付需扣除退回款。演示不扣费。","Storage debt may raise this minimum. Deduct refunds for actual cost. No fee in this demo.");return`<aside class="gas">${f("bolt",a,B(t)+" GRAM")}<small>${n}</small></aside>`}function vt(t="target",a=""){let n=BigInt(O.targetPriceUsdE8),r=BigInt(O.roundBasePriceUsdE8),l=BigInt(O.priceUsdE8),o=Number((l-r)*10000n/(n-r))/100,s=BigInt(O.rewardBudgetRaw),i=j(),c=i?.status==="observation"?BigInt(i.amountRaw):0n,p=ee()?Number(c*100000000n/ee())/1e6:0,b=[["target",e("价格","Price")],["trophy",e("奖池","Pool")],["layers",e("锁仓","Stake")]];b.some(([y])=>y===t)||(t="target");let h=t==="target"?$e(e("目标价","Target price"),N(n),t,"× "+O.priceMultiplier+" "+e("开轮价","opening price"))+`<div class="progress-box">
      <div class="between"><span>${e("当前演示价","Sample price")}</span><b>${N(l)}</b></div>
      ${ft(o,e("开轮价至目标价","Opening price to target"))}
      <div class="between"><small>${e("开轮","Open")}<br>${N(r)}</small><small>${e("目标","Target")}<br>${N(n)}</small></div>
    </div>`+f("trend",e("距离目标价","Gap to target"),N(n-l))+W(e("开轮后第 2 小时的演示价格。冲价期共 12 段，每段 1 小时。至少 8 段均价达到目标价，冲价结束后才通关。","Sample price from hour two. At least 8 of 12 hourly averages must reach the target. The result is settled after the challenge.")):t==="trophy"?$e(e("本轮奖金预算","Round reward budget"),A(s),t,e("v17.4 C · 本地演示","v17.4 C · Local demo"))+f("coins",e("基础额","Base amount"),A(O.baseRaw))+f("history",e("上轮滚存","Carried over"),A(O.budgetCarryRaw))+f("flag",e("已结算有效轮","Qualifying rounds settled"),K(O.scheduledSettled)+" / "+K(V.config.scheduledRounds))+f("clock",e("剩余名额（含本轮）","Slots left incl. this round"),K(O.remainingSlots))+`<div class="progress-box"><div class="between"><span>${e("通关奖金解锁","Reward release on success")}</span></div>
        <div class="split-bar"></div><div class="between"><small>20% · ${e("结算时可领","At settlement")}</small><small>80% · ${e("14 天逐秒解锁","Over 14 days")}</small></div></div>`+f("layers",e("总锁仓量","Total staked"),A(ee()))+W(e("只有通关才有奖金。按结算时的锁仓占比分配，最多为本金的 5 倍，超出上限的预算滚入下一轮。","Only a pass earns rewards. Your share depends on your stake at settlement and is capped at 5× your principal. The excess budget carries over.")):$e(e("总锁仓量","Total staked"),A(ee()),t)+`<div class="progress-box">${f("wallet",e("我的锁仓","My stake"),x.masked?"••••••":A(c))}${f("chart",e("占当前总量","Share of total"),x.masked?"••••••":c>0n&&p===0?"&lt;0.000001%":p+"%")}</div>`+f("trophy",e("本轮奖金预算","Round reward budget"),A(s))+W(e("未通关按入账时间扣本金。开轮不足 6 小时扣 5%，满 6 小时起扣 10%。锁仓期内提前解押扣 15%。","If the round fails, you lose 5% of principal for stakes credited before hour 6 or 10% from hour 6 onward. Early exit costs 15%."));R(I(O.roundId)+" · "+e("轮次数据","Round data"),`
    <div class="switcher">${b.map(([y,m])=>`<button data-action="metrics" data-key="${y}" aria-pressed="${t===y}">${m}</button>`).join("")}</div>
    <section class="metric-detail">${h}</section>
    <button class="clock-line" data-action="timeline">${g("timer",19)}${e("锁仓剩余","Staking ends in")}<b>${xt()}</b>${g("chevronRight",16)}</button>
    ${le("rules",e("查看规则与风险","View rules and risks"))}`,a)}var wt=t=>{let[a,n]=t.split(".");return'<span class="major">'+a+"</span>"+(n?'<span class="minor">.'+n.match(/.{1,3}/g).map(r=>"<i>"+r+"</i>").join("")+"</span>":"")};function Ue(t,a,n){let r=n==="claim"||n==="rewards";return`<section class="focus-value amount-hero" data-mode="${n}">
    <div class="between"><span>${t}</span>
    ${n==="receipt"?g("check",23):`<button class="copy-value" aria-label="${e("复制金额","Copy amount")}">${g("copy",18)}</button>`}</div>
    <strong class="figure" data-large="${a.split(".")[0].length>10}" ${r?'data-reward="claimableTotalRaw"':""}>${wt(a)} <em>A9</em></strong>
    </section>`}function yt(){let t=S.querySelector(".copy-value");t&&(t.onclick=()=>oe(S.querySelector(".figure").textContent.split(" ")[0].replaceAll(",","")))}function Re(t,a=!1){return f("layers",a?e("本次本金","Principal"):e("可领本金","Claimable principal"),A(t.claimablePrincipalRaw))+f("trophy",a?e("本次奖金","Rewards"):e("可领奖金","Claimable rewards"),a?A(t.claimableRewardRaw):Y(t,"claimableRewardRaw"))}var H=t=>t==null?e("待核验","Unverified"):A(t),Se=t=>t.roundState==="TECHNICAL_ABORTED",kt=t=>t.roundState==="FAILED_PERMANENT",_=t=>t.totalRewardRaw!=="0";function me(t,a){let n=t.roundState==="SUCCEEDED",r=t.cardCostRaw;if(r==null&&!Se(t))return f("cards",a===void 0?e("买卡实付","Cards paid"):e("买卡实付与净变化","Card cost and net change"),H(null));let l=Se(t)?null:de(a,r),o=n?e("全解锁后净额","Net after full release"):e("含买卡净变化","Net incl. card");return f("cards",e("买卡实付（含手续费）","Card paid incl. fee"),H(r))+(n&&_(t)?f("clock",e("即时奖金减卡价","Initial reward less cost"),H(de(t.immediateRewardRaw,r))):"")+(a===void 0?"":f("chart",o,H(l)))+(Se(t)?W(e("本金全额退回。卡片和费用是否退回待核验。","Full principal refund. Card and fee refunds are unverified.")):a===void 0?"":`<p class="fine">${e("净额扣除买卡实付，返还本金不计收益。GRAM 另计。","Net excludes returned principal and deducts card cost. GRAM is separate.")}</p>`)}function Fe(t){return kt(t)?f("minus",e("本金损失","Principal lost"),A(BigInt(t.amountRaw)-BigInt(t.refundRaw))):""}function $t(t){return f("trophy",e("奖金总额","Total rewards"),A(t.totalRewardRaw))+(_(t)?f("clock",e("累计解锁（含已领）","Unlocked incl. claimed"),Y(t,"unlockedRewardRaw"))+f("clock",e("待解锁奖金","Locked rewards"),Y(t,"lockedRemainingRaw")):"")+f("check",e("已领本金","Principal claimed"),A(t.claimedPrincipalRaw))+f("check",e("已领奖金","Rewards claimed"),A(t.claimedRewardRaw))+f("timer",e("领取在途","Claim in flight"),t.pending?H(t.pendingRaw):e("无","None"))+f("wallet",e("钱包实收","Wallet received"),H(t.receivedRaw))}function St(t){if(t.pending)return"";let a=`<button class="btn primary ${_(t)?"":"wide"}" data-action="claim" ${t.canClaim?"":"disabled"}>${e("核对领取","Review claim")}${g("upRight",17)}</button>`;return _(t)?`<div class="pair"><button class="btn" data-action="vesting">${e("解锁计划","Schedule")}</button>${a}</div>`:a}function Rt(t){let a=BigInt(t.refundRaw)-BigInt(t.amountRaw)+BigInt(t.totalRewardRaw);return`<div class="pass-ledger"><div class="progress-box">${t.pending?W(e("申请处理中，可领金额和钱包实收待核验，请勿重复申请。","Claim pending. Claimable amount and wallet receipt unverified. Do not resubmit.")):f("coins",e("本次可领","Claimable now"),Y(t))+Re(t)}${Fe(t)}</div>`+me(t,a)+`<div class="progress-box">${$t(t)}</div><p class="fine">${e("已领只计入模拟余额，演示不转账。","Claims affect your demo balance only. No real transfers.")}</p></div>`+St(t)}function At(t,a){let n=a==="funds";if(!n&&(!t||t.pending))return;let r=n&&nt(),l=t?f("trophy",I(t.roundId)+" · "+e("可领 A9","Claimable A9"),t.pending?H(null):Y(t))+(_(t)?f("clock",I(t.roundId)+" · "+e("待解锁奖金","Locked rewards"),Y(t,"lockedRemainingRaw")):""):"";R(n?e("余额明细","Balance details"):e("可领明细","Claim breakdown"),Ue(n?e("可用余额","Available balance"):I(t.roundId)+" · "+e("可领 A9","Claimable A9"),Te(n?D():t.claimableTotalRaw),a)+`<div class="breakdown">${n?f("chart",e("可用 A9 模拟估值","Demo A9 value"),r??e("暂无报价","No quote"))+f("wallet",e("可用 GRAM","Available GRAM"),B(te())+" GRAM")+l:Re(t)+Fe(t)+$t(t)}</div>
    ${r?`<p class="valuation-note">${e("按模拟行情折算","Demo conversion")} · 1 A9 = ${N(O.priceUsdE8)}<br>${e("假设 1 USDT = 1 USD，仅供参考。","Assumes 1 USDT = 1 USD. For reference only.")}</p>`:""}
    <p class="fine">${n?e("可用余额不含可领 A9 和待解锁奖金。","Your balance excludes claimable A9 and locked rewards."):(t.principalDone?e("本金已领回。","Principal already claimed. "):"")+e("总览向下保留两位，领取按完整金额计算。","The overview rounds down to two decimals. Claims use the full amount.")}</p>`+(n?le("records",e("资产记录","Records")):St(t))),yt()}function Y(t,a="claimableTotalRaw"){return'<span data-reward="'+a+'">'+A(t[a])+"</span>"}function jt(t){if(!t||t.pending||t.ticketAddress!==S.querySelector(".sheet")?.dataset.ticket)return;for(let s of S.querySelectorAll("[data-reward]")){let i=s.dataset.reward;if(s.classList.contains("figure")){let c=s.closest("[data-mode]").dataset.mode==="rewards"?Te(t.claimableTotalRaw):B(t.claimableTotalRaw);s.textContent!==c+" A9"&&(s.dataset.large=c.split(".")[0].length>10,s.innerHTML=wt(c)+" <em>A9</em>")}else{let c=s.closest(".bulletin")?X(t.claimableTotalRaw).text+" A9":A(i==="balance"?D()+BigInt(t.claimableTotalRaw):t[i]);s.textContent!==c&&(s.textContent=c)}}let a=S.querySelector("[data-action=claim]");a&&(a.disabled=!t.canClaim);let n=S.querySelector("[data-action=claim-now]");if(!n)return;n.dataset.cutoff=t.asOf,n.dataset.total=t.claimableTotalRaw,n.disabled=!t.canClaim;let r=S.querySelector(".claim-progress");if(!r)return;let{pct:l,text:o}=Me(t);r.querySelector("b").textContent!==o&&(r.querySelector("b").textContent=o,r.querySelector(".track i").style.width=l+"%")}function Ct(t,a){if(!t?.canClaim)return;let{pct:n,text:r}=Me(t);R(e("核对领取","Review claim"),Ue(I(t.roundId)+" · "+e("本次可领","Claimable now"),B(t.claimableTotalRaw),"claim")+`<p class="fine">${t.ticketAddress}</p>`+Re(t)+Fe(t)+(_(t)?`<div class="progress-box claim-progress"><div class="between"><span>${e("奖金已解锁","Rewards unlocked")}</span><b>${r}</b></div>
      ${ft(n,e("奖金解锁进度","Reward unlock progress"))}
      <div class="between"><span>${e("待解锁奖金","Locked rewards")}</span><b>${Y(t,"lockedRemainingRaw")}</b></div>
    </div>`:W(Se(t)?e("技术中止。退回本金，无奖金。卡片和费用是否退回待核验。","Technical abort. Principal only. Card and fee refunds unverified."):kt(t)?e("本轮未通关，仅退回部分本金。","Round failed. Partial principal refund only."):e("本轮无奖金，仅退回本金。","No reward. Principal refund only.")))+`${f("wallet",e("领取后模拟余额","New demo balance"),x.masked?"••••••":'<span data-reward="balance">'+A(D()+BigInt(t.claimableTotalRaw))+"</span>")}
    ${bt(Ee.CLAIM_NANO)}
    ${le("claim-now",e("模拟领取","Simulate claim"),!0)}`,a),yt();let l=S.querySelector("[data-action=claim-now]");l.dataset.cutoff=t.asOf,l.dataset.total=t.claimableTotalRaw}function qt(t){R(e("模拟领取完成","Demo claim complete"),Ue(I(t.roundId)+" · "+e("已加入模拟余额","Added to demo balance"),"+"+B(t.claimableTotalRaw),"receipt")+`<p class="fine">${t.ticketAddress}</p>`+Re(t,!0)+f("wallet",e("当前模拟余额","Demo balance"),x.masked?"••••••":A(D()))+(_(t)?f("clock",e("待解锁奖金","Locked rewards"),A(t.lockedRemainingRaw)):"")+f("wallet",e("钱包实收","Wallet received"),H(t.receivedRaw))+`<p class="fine">${e("演示不转账，不能作为钱包到账凭证。","No real transfer. This demo is not a wallet receipt.")}</p>`+le("close",e("返回金库","Back to vault"),!0)),S.querySelector(".sheet").dataset.ticket=t.ticketAddress}function zt(t,a){let n=BigInt(t.amountRaw),r=n*85n/100n;R(e("提前解押","Exit early"),$e(e("预计退回","Expected return"),A(r),"layers",I(t.round))+`<div class="progress-box">${f("layers",e("已锁仓本金","Staked principal"),A(n))}${f("minus",e("损失本金 · 15%","Loss · 15%"),A(n-r))}</div>`+me(t,r-n)+bt(Ee.DUAL_CLAIM_NANO)+W(e("解押后卡片不退回，本轮无法再次参加。","Your cards will not be returned. You cannot re-enter this round."))+le("exit-now",e("模拟提前解押","Simulate early exit"),!0),a)}function It(t){R(e("通知","Notifications"),(t?.canClaim?`<a href="#/rewards" class="bulletin"><img width="55" height="62" src="./foil/mint.webp" alt=""><div><small>${I(t.roundId)} · ${e("可领 A9","Claimable A9")}</small><strong>${x.masked?"••••••":'<span data-reward="claimableTotalRaw">'+X(t.claimableTotalRaw).text+" A9</span>"}</strong></div>${g("chevronRight")}</a>`:"")+`<button class="bulletin" data-action="timeline"><i class="instrument timer"></i><div><small>${I(O.roundId)} · ${e("锁仓剩余","Staking ends in")}</small><strong>${xt()}</strong></div>${g("chevronRight")}</button>
    <p class="hint">${e("锁仓结束后进入 12 小时冲价期。","A 12-hour challenge follows staking.")}</p>`),t&&(S.querySelector(".sheet").dataset.ticket=t.ticketAddress)}function Tt(t,a){let n={stake:["layers",e("插卡锁仓","Stake")],exit:["layers",e("提前解押","Exit")],claim:["trophy",e("领取 A9","A9 claim")],chest:["bag",e("开箱","Chest")],fuse:["layers",e("合成费","Fusion fee")],buy:["cards",e("买卡","Buy card")]},r=s=>x.masked?"••••••":s,l=x.movements.map(s=>{let[i,c]=n[s.kind],p=new Date(s.time),b=typeof s.tag=="number"?I(s.tag):s.tag;return`<div class="move">${g(i,20)}<div>${c}<small>${b} · ${P(p.getHours())}:${P(p.getMinutes())}</small></div>
      <div class="${BigInt(s.amount)>0?"incoming":""}">${r((BigInt(s.amount)>0?"+":"")+A(s.amount))}${s.gram!=="0"?`<small>${r(B(s.gram)+" GRAM")}</small>`:""}</div></div>`}).join(""),o=t?.canClaim?f("trophy",I(t.roundId)+" · "+e("待领取","Claimable"),r(Y(t))):t?.pending?f("clock",I(t.roundId)+" · "+e("领取在途","Pending"),r(H(t.pendingRaw))):e("本次演示暂无余额变动","No balance changes in this demo session");R(e("资产记录","Records"),`<div class="ledger">${l||o}</div>
      ${l?'<p class="fine">'+e("仅显示本次演示的余额变动。","Changes in this demo session only.")+"</p>":""}
      <h3>${e("冲关凭证 · 锁仓本金","Quest passes · Original stake")}</h3>${dt(!0)}
      <a class="btn wide" href="#/market?tab=trade&view=orders">${e("市场订单","Market orders")}${g("arrowRight",17)}</a>`,a)}function Et(t,a,n=0){if(!t||t.pending||!_(t))return;let r=t.vestingSeconds/86400,l=Array.from({length:r+1},(m,u)=>_e(t,u*86400)),o=m=>m===0?e("结算时","Settlement"):e("第 "+m+" 天","Day "+m),s=m=>x.masked?"••••••":A(m);R(I(t.roundId)+" · "+e("解锁计划","Vesting"),`
    <div class="release">
      <div class="between"><span>${e("累计解锁 · 试算","Unlock preview")}</span><b></b></div>
      <strong></strong>
      <div class="steps" aria-hidden="true">${l.map(m=>`<i style="height:${Number(1000n*m.unlocked/BigInt(t.totalRewardRaw))/10}%"></i>`).join("")}</div>
      <input type="range" min="0" max="${r}" value="0" aria-label="${e("解锁天数","Days since settlement")}">
      <div class="between"><span>${o(0)}</span><span>${o(r)}</span></div>
    </div>
    <div class="release-left"></div>
    ${f("trophy",e("奖金总额","Total reward"),s(t.totalRewardRaw))}
    ${f("check",e("已领奖金","Rewards claimed"),s(t.claimedRewardRaw))}
    ${f("wallet",e("可领奖金","Claimable rewards"),x.masked?"••••••":Y(t,"claimableRewardRaw"))}
    ${W(e("拖动查看每日进度。结算时解锁 20%，其余分 14 天逐秒解锁。累计值含已领奖金，试算不影响余额。","Drag to preview each day. 20% unlocks at settlement and the rest every second over 14 days. Totals include claimed rewards. Your balance won’t change."))}
    <p class="fine">${t.dynamicVesting?x.certificates.some(m=>m.precisionSample)?e("仅测试大额显示，金额独立于冲关页的奖池。","Large numbers test the layout only. This sample is separate from the Quest pool."):e("为演示逐秒解锁，金库从打开页面时模拟结算，独立于冲关页倒计时。","To show rewards unlocking each second, the vault simulates settlement on page load. Its clock is separate from the Quest countdown."):e("本样本固定在指定结算时点，独立于冲关页。","This example uses a fixed settlement clock independent of Quest.")}</p>
    ${le("claim",e("核对领取","Review claim"),!0)}`,a),S.querySelector("[data-action=claim]").disabled=!t.canClaim;let i=S.querySelector(".release"),c=i.querySelector("input"),p=[...i.querySelectorAll(".steps i")];function b(m){c.value=m,c.style.setProperty("--fraction",100*m/r+"%"),c.setAttribute("aria-valuetext",o(m)+" · "+s(l[m].unlocked)),i.querySelector("b").textContent=o(m);let u=i.querySelector("strong");u.textContent=s(l[m].unlocked),u.dataset.large=u.textContent.length>21,document.querySelector(".release-left").innerHTML=f("clock",e("届时待解锁","Still locked then"),s(l[m].remaining)),p.forEach((v,w)=>v.classList.toggle("lit",w<=m))}c.oninput=()=>b(c.valueAsNumber);let h=i.querySelector(".steps");h.onpointerdown=m=>{h.setPointerCapture(m.pointerId),y(m)},h.onpointermove=m=>{h.hasPointerCapture(m.pointerId)&&y(m)};function y(m){let u=h.getBoundingClientRect(),v=Math.max(0,Math.min(r,Math.floor((m.clientX-u.left)*(r+1)/u.width)));v!==c.valueAsNumber&&b(v)}b(n)}var Mt=`.slot .pass-tier{font-size:33cqw;left:50%;top:50%;transform:translate(-50%,-50%) skewX(-10deg)}
.slot .pass-tier:after{margin:7cqw auto 0;height:6cqw}
.thumb .pass-tier{font-size:23cqw;left:12%;top:10%}
.thumb .emblem{width:78%;left:11%;top:34%}
.thumb .pass-tier:after{display:none}
@media (prefers-reduced-motion:no-preference){
  .big-card{animation:lift .38s cubic-bezier(.15,.7,.22,1.06)}
}
@keyframes lift{from{opacity:.45;transform:perspective(600px) translateX(calc(var(--dir)*12%)) rotateY(calc(-28deg*var(--dir))) scale(.92)}}
.inspection .circle:first-child svg{transform:rotate(180deg)}
.display-card{transition:transform .24s ease-out;position:relative;cursor:grab}
.display-card:active{cursor:grabbing}
.display-card:before{content:"";position:absolute;inset:12% -9%;z-index:-1;background:radial-gradient(var(--edge) .95px,transparent 1px) center/11px 11px;mask:radial-gradient(ellipse closest-side,black 55%,transparent 100%)}
.big-card{width:min(98%,clamp(142px,23vh,184px));margin:0 auto;pointer-events:none}
.big-card .pass{box-shadow:0 14px 24px #0004,inset 0 1px 2px #fff8,inset 0 -2px 2px #0003}
.choice{padding:10px 8px;margin-inline:-8px;border-radius:16px;border:1px solid transparent}
.choice+.choice{margin-top:3px}
.choice.chosen{background:linear-gradient(105deg,var(--limebg),var(--quiet));border-color:color-mix(in srgb,var(--accent) 20%,transparent)}
.choice .step .circle{border-color:var(--rim);background:var(--quiet)}
.choice .step [data-action="plus"]:enabled{background:var(--limebg);color:var(--accent)}
.choice .step :disabled{opacity:.34}
.selection-footer{position:sticky;bottom:0;z-index:3;background:var(--panel);padding-top:3px;box-shadow:0 -12px 14px -8px var(--panel)}
.selection-footer .bill-row{border-top:1px solid var(--rim);border-bottom:0}
.sheet .selection-footer .wide{margin-top:2px}
.selection-footer .btn:disabled{background:var(--tile);color:var(--muted);box-shadow:none;opacity:1}
dialog:has(.selection-footer){scroll-padding-bottom:116px}
@media(min-height:540px) and (max-height:780px){
  .sheet:has(#picked) #picked{position:sticky;top:72px;z-index:2;box-shadow:0 0 0 7px var(--panel)}
  dialog:has(#picked){scroll-padding-top:252px}
}
@media(max-height:460px){.selection-footer{position:static}dialog:has(.selection-footer){scroll-padding-bottom:20px}}
.choice small{display:block;color:var(--muted)}
.thumb{width:48px;flex-shrink:0}
.step{margin-left:auto;flex:none}
.step b{min-width:14px;text-align:center}
.hours{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.hours div{background:var(--tile);padding:10px 13px;border-radius:15px;font-size:14px}
.hours small{display:block}
.qualified small{color:var(--accent)}
/* Chosen cards and the principal form the detachable part of the ticket. */
.pick-status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
#picked{--gutter:var(--inset);border-radius:20px;background:var(--well)}
.slots{display:flex;gap:9px;align-items:center;padding:15px var(--gutter);border-radius:20px 20px 0 0}
#picked .slots{overflow:visible}
#picked .slots:before{border-radius:inherit;inset:0;transform:none;opacity:.44}
:root:not([data-theme=light]) .slots.quest-art{background:linear-gradient(105deg,#164534,#102b21 64%,#0f342a)}
.slot .pass,.slot .remove-mark{pointer-events:none}
.slot .pass.departing{position:absolute;inset:0;margin:auto}
@media(prefers-reduced-motion:no-preference){
  .slot.receiving .pass{animation:deal-in var(--release) var(--ease) both}
  .slot.receiving .pass::before{animation:polish 350ms 90ms var(--ease) both}
  .slot.receiving::before{
    content:"";position:absolute;inset:-2px;border-radius:9px;pointer-events:none;
    border:2px solid var(--accent);box-shadow:0 0 10px color-mix(in srgb,var(--accent) 45%,transparent);
    animation:slot-ring 280ms 110ms ease-out both;
  }
  .slot.shifting .pass:not(.departing){animation:close-gap var(--release) var(--ease)}
  @keyframes deal-in{
    from{transform:translateY(16px) rotate(-8deg) scale(.78);opacity:.25}
    72%{transform:translateY(-2px) rotate(1deg) scale(1.035)}
  }
  @keyframes slot-ring{
    from{opacity:0;transform:scale(.94)}
    30%{opacity:1}
    to{opacity:0;transform:scale(1.14)}
  }
  @keyframes close-gap{from{transform:translateX(35%) scale(.93)}}
}
.loss-preview{display:grid;grid-template-columns:1fr 1fr;padding:11px var(--gutter);border-top:1px dashed var(--edge);font-size:13px;color:var(--muted)}
.loss-preview>div+div{border-left:1px solid var(--line);text-align:right}
.card-source{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--muted);
  margin-inline:var(--gutter);padding:5px 0;border-top:1px solid var(--line);font-size:13px}
.card-source b{color:var(--ink);font-weight:500;text-align:right;overflow-wrap:anywhere}
label.card-source{position:relative}
label.card-source:after{content:"";position:absolute;right:12px;top:calc(50% - 6px);width:7px;height:7px;
  border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(45deg);pointer-events:none}
.card-source select{-webkit-appearance:none;appearance:none;min-width:0;max-width:68%;height:46px;
  border:1px solid var(--edge);border-radius:12px;background:var(--tile);color:var(--ink);font:inherit;padding:0 30px 0 9px}
.loss-preview strong{display:block;color:var(--muted);font-size:16px;letter-spacing:-.015em;font-weight:560;font-variant-numeric:tabular-nums}
#picked:has(.filled) .loss-preview strong,.loss-lines strong{color:var(--risk)}
@media(max-height:740px){.slots{padding-block:11px}.loss-preview{padding-block:8px}}
.slot{width:clamp(44px,14%,56px);flex-shrink:0;aspect-ratio:.72;position:relative;display:grid;place-items:center}
.slot:not(.filled){color:var(--ink);font:500 14px Rubik;background:color-mix(in srgb,var(--panel) 50%,transparent);border:1px dashed var(--muted);border-radius:9px}
.filled>.remove-mark{position:absolute;right:0;top:-5px;display:grid;place-content:center;width:18px;height:18px;border-radius:50%;background:var(--ink);color:var(--bg);box-shadow:0 0 0 2px var(--bg)}
.slot-total{display:grid;gap:2px;margin-left:auto;text-align:right;line-height:1.4}
.slot-total>span{font-size:13px}
.slot-total small{font-size:12px;line-height:1.2}
.slot-total b{font-variant-numeric:tabular-nums;font-size:clamp(16px,4.8vw,22px);letter-spacing:-.04em;line-height:1.25}
.choice.chosen .step b{color:var(--accent)}
.choice.chosen .step button:not(:disabled){border-color:color-mix(in srgb,var(--accent) 48%,var(--edge))}
@media(max-width:374px){
  .slots{gap:6px}
  #picked{--gutter:11px}
  .loss-preview{font-size:12px}
  .slot-total b{font-size:15px}
}
.time-progress .meter{mask:repeating-linear-gradient(90deg,black 0 calc(100%/24 - 3px),transparent calc(100%/24 - 3px) calc(100%/24));margin:13px 0 6px;height:12px;background:#05100630}
.phase[aria-current] strong,.phase[aria-current] b{color:var(--accent)}
.stub{background:linear-gradient(115deg,#4cf449 14%,#34e332 68%,#8cff70);color:#09140b;mask:radial-gradient(circle at 0 calc(100% - 45px),transparent 7px,#000 7.6px) intersect,radial-gradient(circle at 100% calc(100% - 45px),transparent 7px,#000 7.6px);border-radius:21px;padding:19px 21px 0;overflow:hidden;position:relative;isolation:isolate;font-size:14px}
.stub:after{content:"";z-index:-1;position:absolute;inset:0;background:repeating-radial-gradient(ellipse 52% 24% at 34% 43%,#061d0a48 0 1px,transparent 1.4px 6px);mask-image:linear-gradient(100deg,transparent 22%,#000);transform:rotate(-24deg) scale(1.6)}
.ticket-logo{display:block;width:28px;height:28px;background:url(mark.svg) center/contain no-repeat}
.stub strong{display:block;margin:15px 0;font-size:clamp(27px,7.5vw,34px);letter-spacing:-.045em;line-height:1.16;overflow-wrap:anywhere}
.stub small{font-size:.6em;letter-spacing:-.02em}
.serial{height:45px;display:flex;align-items:center;justify-content:space-between;letter-spacing:.055em;font-size:13px;font-weight:550;border-top:1px dashed #08140969}
.exited{background:linear-gradient(122deg,#f3f6f6,#a9b3bd)}
.sheet .stub{animation:print .34s cubic-bezier(.12,.78,.16,1)}
@keyframes print{from{transform:translateY(8px) rotate(-3deg) scale(.94);opacity:0}}
.score{border-radius:19px;background:var(--bg);padding:17px 19px;font-size:14px;margin-bottom:7px}
.score .between:last-child span{color:var(--muted)}
@media(max-height:740px){.sheet .gas,.sheet .progress-box{padding-block:11px}.sheet #picked+.hint{font-size:12px;line-height:1.45;margin-block:8px}.sheet .gas small{padding:0}.sheet .keyline{min-height:36px}.sheet .gas .keyline{min-height:22px}}

/* The ticket follows the same order as the decision: stake, risk, fees, estimate. */
.summary{display:flex;align-items:center;justify-content:space-between;gap:6px;border-radius:21px;padding:16px 18px;font-size:14px}
.summary.quest-art:before{inset:0;transform:none;background-size:85% 150%;background-position:100% 50%;background-repeat:no-repeat;mask-image:linear-gradient(90deg,transparent 25%,#000 65%)}
.summary>div:first-child{min-width:0;flex:1}
.summary strong{font-variant-numeric:tabular-nums;display:block;font-size:clamp(24px,8.9vw,36px);font-weight:680;letter-spacing:-.045em;line-height:1.18;margin-block:9px;overflow-wrap:anywhere}
.summary:has(.pass+.pass) strong{font-size:clamp(21px,7.8vw,31px)}
.summary small{font-size:13px}
.spend{display:flex;justify-content:center;width:35%;align-items:center}
.spend .pass{flex-shrink:0;width:min(73%,83px);transform:rotate(8deg)}
.spend:has(.pass+.pass) .pass{width:52%}
.spend .pass:not(:last-child){margin-right:-28%;transform:rotate(-9deg)}
.spend .pass:first-child:nth-last-child(3){transform:translateY(6%) rotate(-22deg)}
.sheet .loss-lines h3{font-size:17px;margin:18px 0 10px}
.sheet .loss-lines .bill-row{flex-wrap:wrap;padding-block:5px;border:none;min-height:34px;gap:4px 8px}
.loss-lines .bill-row[aria-current] span{color:var(--ink);font-weight:550}
.loss-lines .bill-row[aria-current] span:before{content:"";display:inline-block;border:4px solid transparent;border-left:6px solid var(--risk);margin-right:2px}
.loss-lines .bill-row :is(b,strong){margin-left:auto;white-space:nowrap;font-size:15px;color:var(--risk)}
.loss-lines p,.stake-fee p,.stake-estimate,.stake-warning{font-size:13px;line-height:1.55;color:var(--muted);text-wrap:pretty}
.loss-lines p{margin-top:6px}
.loss-lines [role=alert]{font-weight:600;color:var(--risk);margin-bottom:6px}
.stake-fee{position:relative;margin-top:16px;padding:14px 0;border-top:1px dashed var(--edge);border-bottom:1px solid var(--line)}
.stake-fee:before,.stake-fee:after{content:"";position:absolute;top:-8px;width:8px;height:16px;background:var(--bg)}
.stake-fee:before{left:calc(-1 * var(--pad));border-radius:0 8px 8px 0}
.stake-fee:after{right:calc(-1 * var(--pad));border-radius:8px 0 0 8px}
.sheet .stake-fee .bill-row{flex-wrap:wrap;row-gap:3px;min-height:28px;padding:0;margin-bottom:4px;border:none}
.sheet .stake-fee .bill-row strong,.sheet .estimate summary strong{font-size:15px;font-weight:630}
.stake-fee+.estimate summary{min-height:44px}
.choice-gap:not(:empty){color:var(--risk);font-size:14px;font-weight:550;margin:0 0 7px;overflow-wrap:anywhere}
.sheet .stake-net{background:var(--quiet);border-radius:15px;padding:8px 12px;margin:5px 0 8px}
.sheet .stake-net .bill-row{flex-wrap:wrap;column-gap:10px;row-gap:2px;padding-block:5px;min-height:0;
  font-size:13px;border:none;overflow-wrap:anywhere}
.sheet .stake-net .bill-row strong{font-size:14px;text-align:right;margin-left:auto}
.stake-net[data-loss=true]>.bill-row:nth-child(2) strong{color:var(--risk)}
.stake-net summary{display:flex;align-items:center;justify-content:space-between;min-height:44px;
  border-top:1px solid var(--line);margin:5px 0 -6px;gap:6px;font-size:13px;color:var(--muted)}
.stake-net details[open] summary{margin-bottom:3px}
.stake-net details[open] summary svg{transform:rotate(90deg)}
.cost-missing{font-size:13px;color:var(--muted);margin:3px 0 5px}
.stake-warning{display:flex;align-items:flex-start;gap:7px;color:var(--risk);margin-top:17px}
.stake-warning svg{margin-top:2px}
.sheet .stake-warning+.pair{margin-top:20px}
.sheet .pair [data-action=stake]{flex:2.55}
@media(max-height:780px){
  .sheet:has(.summary) .sheet-head{margin-bottom:8px;padding-top:16px}
  .sheet .summary{padding-block:12px}
  .spend .pass:only-child{width:min(68%,68px)}
  .summary strong{margin-block:6px}
  .sheet .loss-lines h3{margin:14px 0 6px}
  .sheet .loss-lines .bill-row{min-height:30px;padding-block:3px}
  .stake-fee{margin-top:12px;padding:10px 0}
  .stake-warning,.sheet .stake-warning+.pair{margin-top:13px}
  .sheet:has(.summary){padding-bottom:calc(16px + env(safe-area-inset-bottom))}
}
@media(max-height:620px){
  .sheet:has(.summary) .sheet-head{margin-bottom:4px;padding-top:15px}
  .sheet .summary{padding-block:6px}
  .sheet .summary strong{margin-block:3px;font-size:24px}
  .spend .pass:only-child{width:52px}
  .sheet .loss-lines h3{font-size:16px;margin:9px 0 4px}
  .sheet .loss-lines .bill-row{min-height:26px;padding-block:2px}
  .loss-lines p,.stake-fee p,.stake-estimate,.stake-warning{font-size:12px;line-height:1.45}
  .stake-fee{margin-top:9px;padding:7px 0}
  .sheet .stake-fee .bill-row{margin-bottom:0;min-height:22px}
  .stake-warning,.sheet .stake-warning+.pair{margin-top:9px}
  .sheet:has(.summary){padding-bottom:calc(12px + env(safe-area-inset-bottom))}
  .sheet .stake-warning+.pair .btn{min-height:44px}
}
@media(max-width:359px){
  .summary small{font-size:12px}
  .sheet .loss-lines .bill-row{gap:2px 4px}
  .sheet .loss-lines .bill-row :is(b,strong),.sheet .estimate summary strong{font-size:14px}
}
.score strong{font-size:24px;letter-spacing:-.04em}
.score .strip{margin:14px 0 18px}
.score .strip i{border-radius:4px;cursor:pointer}
.score .strip .current{outline:2px solid var(--ink);outline-offset:2px}
.replay-gap{font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums;margin-top:4px}
.replay .between{gap:6px}
.replay strong{font-variant-numeric:tabular-nums}

.display-card.dragging{transition:none}
@media(max-width:383px){
  .choice,.step{gap:6px}
  .thumb{width:39px}
  .hours div{padding:8px;font-size:12px}
  .summary{padding:14px 12px}
}
@media(max-height:740px){.choice{padding:7px}.thumb{width:36px}}
@media(min-height:461px) and (max-height:620px){
  .sheet:has(#picked) .sheet-head{margin-bottom:5px;padding-top:17px}
  .sheet:has(#picked){padding-bottom:calc(10px + env(safe-area-inset-bottom))}
  .slots{padding-block:10px 8px}
  .sheet:has(#picked) #picked{top:66px}
  #picked+.hint{margin-block:6px}
  .slot{width:44px;aspect-ratio:.83}
  .slot .pass{height:100%;width:auto;aspect-ratio:.72}
  .loss-preview{padding-block:6px}
  .choice{padding-block:3px}
  .choice .thumb{width:33px}
  .selection-footer .bill-row{min-height:36px;padding-block:6px}
  .selection-footer .btn{min-height:44px}
}
@media(prefers-reduced-motion:reduce){.sheet .stub{animation:none}}

.focus-value,.identity,.face-preview{isolation:isolate;position:relative;overflow:hidden;background:linear-gradient(105deg,var(--green),#8cfc69);color:#0a170c;border-radius:24px}
.focus-value:before,.identity:before,.face-preview:before{content:"";z-index:-1;position:absolute;inset:0;background:repeating-radial-gradient(ellipse 35% 110% at 81% 118%,transparent 1px 8px,#021f1238 8.4px 9px,transparent 9.5px);mask:linear-gradient(90deg,transparent 14%,black);background-size:115% 130%}
.focus-value{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:var(--inset);min-height:139px;container-type:inline-size}
.focus-value>div{min-width:0;flex:auto}
.focus-value span,.focus-value small{font-weight:500;font-size:14px;line-height:1.4}
.focus-value strong{display:block;font-size:clamp(21px,8.95cqw,38px);letter-spacing:-.046em;font-weight:585;line-height:1.18;overflow-wrap:anywhere;margin-block:5px}
.focus-value small{font-size:13px}
.focus-value .instrument{flex:none;display:block;width:24%;max-width:94px;margin:0;transform:rotate(8deg)}
.focus-value .trophy{--offset:33.333333%}
.focus-value .layers{--offset:33.333%;--row:100%}
.timer{--row:100%}
.progress-box,.switcher,.gas,.ledger,.bulletin,.account-links{background:var(--well);border-radius:20px;padding:16px var(--inset);margin-block:12px}
.progress-box .between,.gas,.keyline{font-size:14px}
.progress-box .between span,.progress-box small,.gas small,.keyline span{color:var(--muted)}
.progress-box small,.gas small{display:block;font-size:12px;line-height:1.55}
.progress-box .between small:last-child{text-align:right}
.progress-box b,.keyline b{font-weight:550;text-align:right;overflow-wrap:anywhere}
.progress-box .between{flex-wrap:wrap;gap:5px 9px}
.progress-box b{color:var(--ink)}
.track,.split-bar{height:9px;margin:15px 0;background:var(--line);border-radius:12px;position:relative}
.track i{position:relative;display:block;height:100%;background:var(--accent);border-radius:10px;transform-origin:left;animation:charge .36s ease-out}
.track i:after{content:"";position:absolute;top:50%;right:0;translate:50% -50%;width:12px;height:12px;background:var(--accent);border-radius:50%;border:3px solid var(--well)}
@keyframes charge{from{transform:scaleX(.04)}}
.split-bar{background:linear-gradient(90deg,var(--accent) 20%,var(--well) 20% calc(20% + 4px),color-mix(in srgb,var(--accent) 30%,var(--tile)) 0)}
.keyline,.clock-line,.copy-code{display:flex;align-items:center;gap:9px;min-height:44px;text-align:left}
.keyline svg,.clock-line>svg:first-child,.copy-code>svg{color:var(--accent)}
.keyline>b,.clock-line b,.copy-code b{margin-left:auto;text-align:right}
.keyline{flex-wrap:wrap;row-gap:3px;padding-block:7px}
.keyline>span{display:flex;gap:9px;align-items:center}
.keyline b{white-space:nowrap;letter-spacing:-.015em}
.sheet b [data-reward],.sheet strong [data-reward]{color:inherit}
.progress-box .keyline,.gas .keyline{min-height:24px;padding-block:0}
.progress-box .keyline+.keyline{margin-top:12px}
.pass-ledger .progress-box{padding-block:12px;margin-block:10px}
.pass-ledger .keyline{min-height:22px;padding-block:0}
.pass-ledger .keyline+.keyline{margin-top:7px}
.pass-ledger .fine{margin-top:6px}
.gas{background:color-mix(in srgb,var(--tile) 64%,transparent)}
.gas small{margin-top:6px;padding-left:27px}
.amount-hero+.keyline{margin-top:7px}
.footnote,.fine{line-height:1.65;color:var(--muted)}
.footnote{display:flex;gap:7px;font-size:13px;margin:10px 0 13px}
.fine{text-align:center;margin-top:10px;font-size:12px}
.footnote svg{margin-top:3px}
.clock-line,.copy-code{width:100%;font-size:14px}
.clock-line{border-top:1px solid var(--line);padding-top:13px}
.copy-code{padding:0 4px;margin:10px 0}
.clock-line time,.copy-code b{font-size:18px;font-weight:550;letter-spacing:.015em}
.switcher{display:grid;grid-template-columns:repeat(3,1fr);padding:4px;border-radius:40px;margin:0 0 15px}
.switcher button{min-height:44px;font-weight:500;color:var(--muted);border-radius:28px}
.switcher [aria-pressed=true]{background:var(--tile);color:var(--ink);box-shadow:inset 0 1px 0 #ffffff0e}
.metric-detail{animation:reveal-details .2s ease-out}
@keyframes reveal-details{from{opacity:.6;transform:translateY(5px)}}
.bulletin,.identity,.account-links>a,.account-links>button{display:flex;align-items:center;gap:14px;text-align:left;width:100%}
.bulletin .instrument{margin-bottom:0;width:55px}
.bulletin small,.account-links small{display:block;color:var(--muted);font-size:13px}
.bulletin strong{display:block;font-size:24px;line-height:1.4;letter-spacing:-.04em;overflow-wrap:anywhere}
.bulletin>div,.account-links span{min-width:0;overflow-wrap:anywhere}
.bulletin>svg,.identity>svg,.account-links svg:last-child{margin-left:auto}
.bulletin:hover,.account-links>a:hover,.account-links>button:hover{color:var(--accent)}
.sheet .pool-guide .hint{font-size:14px;line-height:1.65;text-wrap:pretty}
.identity{padding:18px var(--inset);gap:18px}
.identity b{display:block;font-size:23px;letter-spacing:-.03em}
.identity small{font-size:13px;font-weight:450}
.portrait-edit{position:relative}
.portrait-edit .portrait{box-shadow:0 0 0 2px #071507}
.portrait-edit svg{position:absolute;right:-4px;bottom:-3px;padding:5px;width:27px;height:27px;background:#081309;border-radius:50%;color:var(--green)}
.account-links{padding-block:4px}
.account-links>*+*{border-top:1px solid var(--line)}
.account-links>*{padding:15px 0;font-size:15px;font-weight:500}
.account-links small{margin-top:3px;font-weight:400}
.account-links svg:first-child{color:var(--accent)}
.legal-links{display:flex;justify-content:center;align-items:center;gap:14px;font-size:13px;color:var(--muted)}
.legal-links a+a:before{content:"";width:1px;height:12px;background:var(--line);margin-right:14px}
.legal-links a{display:flex;align-items:center;min-height:44px}
.legal-links a:hover{color:var(--accent)}
.sheet .hint:has(+.legal-links){text-align:center;margin-bottom:3px;text-wrap:pretty}
@media(max-height:640px){
 .sheet .identity{padding-block:10px}
 .sheet .account-links{margin-block:9px}
 .account-links>*{padding-block:9px}
 .sheet .account-links+.pair{margin-top:9px}
 .sheet .hint:has(+.legal-links){margin-top:8px}
}
.face-preview{min-height:128px;background:radial-gradient(ellipse 70% 145% at center,var(--limebg),var(--well));color:var(--ink);display:flex;align-items:center;flex-direction:column;padding:16px}
.face-preview:before{background:repeating-radial-gradient(ellipse 18% 50% at center,transparent 0 10px,#88ff7b3d 10.5px 11px,transparent 11.4px);mask:radial-gradient(ellipse closest-side,black,transparent);transform:scale(1.55)}
.face-preview .portrait{width:clamp(64px,12dvh,104px);height:auto;outline:3px solid var(--accent);outline-offset:3px;animation:charge-face .24s ease-out}
@keyframes charge-face{from{transform:scale(.85) rotate(-7deg)}}
.face-preview strong{font-size:20px;margin-top:12px}
.face-preview small{position:absolute;top:15px;right:16px;color:var(--muted);font-variant-numeric:tabular-nums}
.face-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:clamp(10px,2.95vw,19px);padding:6px;margin:17px 0}
.face-grid button{aspect-ratio:1;border-radius:50%;position:relative;min-width:0;background:var(--tile)}
.face-grid img{width:100%;height:auto}
.face-grid svg{display:none}
.face-grid [aria-pressed=true]{box-shadow:0 0 0 2px var(--panel),0 0 0 5px var(--accent)}
.face-grid [aria-pressed=true] svg{display:block;position:absolute;right:-2px;bottom:-2px;padding:3px;border-radius:50%;background:var(--green);color:#031104;width:19px;height:19px;stroke-width:3}
@media(hover:hover){.face-grid button:hover{transform:translateY(-3px)}}
.print-wrap{background:var(--well);border-radius:24px;display:grid;place-items:center;padding:16px;background-image:radial-gradient(var(--line) 1px,transparent 1px);background-size:10px 10px}
.print-card{width:min(100%,40dvh,330px);height:auto;aspect-ratio:6/7;border-radius:18px;box-shadow:0 13px 24px #080e0a26}
.fallback{width:100%;font:inherit;color:var(--ink);background:var(--well);padding:12px;border-radius:12px}
@media(max-width:380px){
  .focus-value{min-height:118px;gap:5px}
  .face-grid{gap:9px;padding:5px}
  .identity{gap:13px}
  .progress-box .between,.keyline,.gas{font-size:13px}
  .clock-line,.footnote{font-size:12px}
}
@media(max-height:740px){
  .face-preview{min-height:auto;padding:12px 16px}
  .face-preview .portrait{width:64px}
  .face-grid{max-width:335px;margin:13px auto;gap:11px}
}

.sheet .time-progress{margin:0 0 11px;background:linear-gradient(120deg,var(--green),#98fa72);color:#091308;border-radius:23px;padding:19px 21px}
.time-hero{display:flex;justify-content:space-between;align-items:center;gap:9px}
.time-hero .timer{width:65px}
.time-hero strong{font-variant-numeric:tabular-nums;font-size:clamp(30px,9.2vw,40px);display:block;line-height:1.25;letter-spacing:-.02em}
.time-hero b{font-size:14px}
.time-progress .meter i{background:#0a160b}
.time-progress span{font-size:12px}
.phase{display:grid;border-bottom:1px solid var(--line);grid-template-columns:86px 1fr;padding:14px 6px;gap:7px}
.phase strong{font-size:14px;font-weight:500;color:var(--muted);padding-left:4px;font-variant-numeric:tabular-nums}
.sheet .phase .hint{margin:4px 0 0}
.phase[aria-current]{border-radius:16px;background:var(--limebg);border-color:transparent}
.phase[aria-current] .hint{color:var(--ink)}
.phase[aria-current] strong:after{content:"";display:block;margin-top:6px;width:24px;height:3px;background:currentColor;border-radius:3px}
.report-tile{display:block;width:100%;padding:17px 18px;background:var(--well);border-radius:19px;margin-top:10px;font-size:16px;font-weight:500}
.report-tile b{display:flex;align-items:center;gap:12px}
.report-tile .strip{margin:14px 0}
.report-tile small{font-size:13px;color:var(--muted);font-weight:400}
.report-tile small b{color:var(--ink)}
.report-tile .strip i{border-radius:4px}
.focus-value:has(.exact){display:grid}
.focus-value:has(.exact) .instrument{display:none}
.focus-value strong.exact{font-size:clamp(17px,6cqw,26px)}
@media(max-width:365px){
 .time-hero .timer{width:49px}
 .phase{grid-template-columns:70px 1fr}
 .phase strong{font-size:12px}
}

/* Progress explorer and hourly replay */
.replay,.release{background:radial-gradient(ellipse 87% 88% at 100% 3%,#3dee371f,transparent),var(--well);border:1px solid var(--quiet);border-radius:22px;padding:17px var(--inset);margin-top:12px}
.hour-label,.replay-status,.release .between{font-size:13px;color:var(--muted)}
.release .between b{color:var(--accent)}
.release strong,.replay strong{display:block;font-size:clamp(23px,6.2vw,32px);letter-spacing:-.045em;overflow-wrap:anywhere;line-height:1.28;margin-top:4px}
.release,.stub{container-type:inline-size}
.release strong{font-size:min(8cqw,34px)}
.release strong[data-large=true],.stub.settled strong{font-size:min(6.5cqw,30px)}
.steps{align-items:end;gap:1.3%;height:120px;margin-top:12px}
.steps,.beats{display:flex;touch-action:pan-y;cursor:ew-resize;user-select:none;position:relative}
.steps i{flex:1;border-radius:5px 5px 2px 2px;background:linear-gradient(var(--edge),var(--line));transition:opacity .12s}
.steps .lit,.beats .hit i{background:linear-gradient(var(--green),color-mix(in srgb,var(--accent) 54%,var(--well)));box-shadow:inset 0 1px #fffffb29}
.release input{appearance:none;-webkit-appearance:none;margin:0 0 -6px;width:100%;height:45px;cursor:ew-resize;background:linear-gradient(to right,var(--accent) var(--fraction),var(--line) var(--fraction)) center/100% 5px no-repeat}
.release input::-webkit-slider-thumb{appearance:none;width:20px;height:20px;border-radius:50%;background:var(--green);box-shadow:0 0 0 4px var(--well),0 0 0 5px var(--rim)}
.release input::-moz-range-thumb{width:20px;height:20px;border-radius:50%;background:var(--green);border:2px solid var(--well)}
.release-left{border-bottom:1px solid var(--line)}
.replay .btn{flex:none;min-height:44px;min-width:82px;font-weight:500;gap:5px;font-size:14px;padding-inline:14px;color:var(--accent);background:var(--limebg)}
@media(max-width:365px){.replay .btn{padding-inline:10px;min-width:75px;font-size:13px}.replay strong{font-size:20px}.score{padding-inline:14px}.replay-status{font-size:12px}}
.beats{margin:15px 0;height:146px}
.beats:after{content:"";position:absolute;top:63%;width:100%;border-top:1px dashed var(--muted);pointer-events:none}
.beats button{flex:1;position:relative;min-width:0;cursor:crosshair;border-radius:6px}
.beats button i{position:absolute;width:66%;left:17%;border-radius:2px 2px 4px 4px;top:64%;min-height:2px;background:var(--edge)}
.beats .hit i{top:auto;bottom:38%;border-radius:4px 4px 2px 2px}
.beats button small{position:absolute;bottom:1px;left:0;right:0;text-align:center;font-size:11px;color:var(--muted)}
.beats [aria-pressed=true]{background:var(--rim);box-shadow:inset 0 0 0 1px var(--line)}
.beats [aria-pressed=true] i{box-shadow:0 0 0 1px var(--ink)}
.beats button:focus-visible{outline-offset:0}
.beats [aria-pressed=true] small{color:var(--ink);font-weight:600}
.replay-status b{color:var(--ink)}
.replay-status b.met,.move .incoming{color:var(--accent)}
.report-list{border-top:1px solid var(--line)}
.report-list summary{cursor:pointer;display:flex;align-items:center;justify-content:space-between;list-style:none;min-height:49px;font-size:14px;font-weight:500}
.report-list summary::-webkit-details-marker,.estimate summary::-webkit-details-marker{display:none}
.report-list[open] summary svg{transform:rotate(90deg)}
.beats .later i{opacity:.52}
.move{display:grid;grid-template-columns:auto auto 1fr;gap:10px;align-items:center;padding:13px 0;font-size:14px;font-weight:550}
.move+.move{border-top:1px solid var(--line)}
.move:first-child{padding-top:0}
.move:last-child{padding-bottom:0}
.move small{display:block;font-size:12px;font-weight:400;color:var(--muted);margin-top:3px}
.move>div:last-child{text-align:right;overflow-wrap:anywhere}
@media(max-width:359px){
 .replay .between,.release .between{gap:6px;font-size:12px}
 .replay .btn{font-size:13px;padding-inline:10px}
 .replay strong{font-size:20px}
 .move{font-size:13px;gap:6px}
 .beats button small{font-size:10px}
}

#picked{position:relative;z-index:2}
#picked .filled{z-index:1}
.step .circle{width:44px;height:44px}
.inspection{display:grid;grid-template-columns:auto 1fr auto;align-items:center;touch-action:pan-y;user-select:none;margin:5px 0 14px;isolation:isolate;border-radius:24px;overflow:hidden;padding:17px 12px 21px;gap:3px;background:radial-gradient(ellipse 72% 87% at 50% 30%,var(--shine,#b7c5e452),transparent),var(--well);position:relative}
.inspection[data-rank=T2]{--shine:#45eb3861}
.inspection[data-rank=T3]{--shine:#c5c9d642}
.inspection[data-rank=T4]{--shine:#22cc9373}
.inspection[data-rank=T5]{--shine:#a995fa87}
.inspection .circle{background:var(--panel);border:1px solid var(--rim);z-index:1}
.card-rail{display:flex;gap:4px;padding:3px;border-radius:30px;background:var(--well);margin-bottom:8px}
.card-rail button{flex:1;min-height:39px;border-radius:22px;color:var(--muted);font-size:14px;font-weight:550}
.card-rail button[aria-pressed=true]{background:var(--green);color:#0a140d}
.card-actions a{margin-top:0!important}
@media(max-height:730px){
 .big-card{width:min(88%,19vh)}
 .sheet .specs .bill-row{min-height:38px;padding-block:7px}
 .inspection{padding-block:10px 13px;margin-bottom:8px}
}
@media(max-width:360px){.step{gap:5px}.choice .thumb{width:34px}.choice b{font-size:14px}.choice small{font-size:11px}}

.release input:focus-visible{outline:none}
.release input:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 3px var(--well),0 0 0 5px var(--ink)}
.release input:focus-visible::-moz-range-thumb{box-shadow:0 0 0 3px var(--ink)}

.print-themes{margin:10px 0;display:grid;grid-template-columns:repeat(3,1fr);gap:7px}
.print-themes button{min-height:44px;font-size:13px;font-weight:500;border-radius:22px;display:flex;align-items:center;justify-content:center;gap:7px;background:var(--well);color:var(--muted);box-shadow:inset 0 0 0 1px var(--line)}
.print-themes button[aria-pressed=true]{color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--accent)}
.print-themes i{height:16px;width:16px;border-radius:50%;box-shadow:inset 0 0 0 1px #ffffff29;background:linear-gradient(140deg,#baff9a,#32ed32)}
.print-themes [data-design="1"] i{background:linear-gradient(140deg,#151b24 40%,#2f8156)}
.print-themes [data-design="2"] i{background:linear-gradient(120deg,#adafca,#aef4df,#d1b8ff)}
@media(max-height:760px){.print-wrap{padding:11px}.print-card{width:min(100%,35dvh)}.copy-code{padding-top:6px}}

/* Amount sheets reserve one full row for money. */
.focus-value.amount-hero{display:block;padding:17px var(--inset) 24px;min-height:0;background:radial-gradient(ellipse 55% 106% at 92% -30%,#efffb3ba,transparent),linear-gradient(120deg,#34ec30,#8efd65)}
.amount-hero:before{background:repeating-radial-gradient(ellipse 46% 100% at 94% 158%,#174a211f 0 1px,transparent 1.4px 8px);mask-image:linear-gradient(130deg,transparent 30%,#000)}
.amount-hero .between{min-height:34px;margin-bottom:9px}
.amount-hero .between>span{font-weight:530}
.copy-value{display:grid;place-items:center;width:44px;height:44px;margin:-5px 0;border-radius:50%;background:#15220a0d}
.copy-value:focus-visible{outline-color:#092911}
.amount-hero .figure{font-size:clamp(19px,9.2cqw,40px);line-height:1.18;white-space:nowrap;letter-spacing:-.045em;overflow-wrap:normal;font-variant-numeric:tabular-nums}
.amount-hero .figure[data-large=true]{font-size:clamp(16px,7.3cqw,32px)}
.figure .major,.figure .minor{font:inherit;letter-spacing:inherit}
.figure .minor{font-size:max(13px,.64em);font-weight:530;letter-spacing:-.01em;color:#153c1c}
.figure .minor i{font-style:normal}
.figure .minor i+i{margin-left:.14em}
.figure em{font-size:max(12px,.52em);font-weight:550;letter-spacing:-.01em}
.breakdown{margin-block:13px 8px}
.valuation-note{margin:14px 0 0;padding:12px var(--inset);font-size:13px;line-height:1.65;border-radius:16px;background:var(--well);font-variant-numeric:tabular-nums;text-wrap:pretty}
.breakdown .keyline{min-height:46px;border-bottom:1px solid var(--line)}
.sheet :is(.keyline,.bill-row,.move,.release,.progress-box,.account-links,.bulletin){font-variant-numeric:tabular-nums}
.pocket{white-space:nowrap}
.bulletin strong:has([data-reward]){font-size:clamp(15px,4.4vw,20px);letter-spacing:-.025em}
.estimate summary{cursor:pointer;display:flex;align-items:center;gap:6px;list-style:none}
.estimate summary>.bill-row{flex:1;min-width:0;border:none;column-gap:6px}
.estimate summary>svg{color:var(--accent);transform:rotate(90deg)}
.estimate[open] summary>svg{transform:rotate(-90deg)}
.estimate>div{background:var(--well);padding:3px 14px;border-radius:16px}
.sheet:has(.stub,#picked) .bill-row,.sheet .estimate .bill-row{flex-wrap:wrap;row-gap:4px;padding-block:10px;min-height:43px}
.sheet:has(.estimate,.stub,#picked) .bill-row strong{margin-left:auto;white-space:nowrap}
@media(max-width:399px){
 .sheet .move:has(.incoming){grid-template-columns:auto minmax(0,1fr);row-gap:4px}
 .sheet .move:has(.incoming)>div:nth-child(2){display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap}
 .sheet .move:has(.incoming) .incoming{grid-column:2;text-align:left;letter-spacing:-.01em}
}

.identity .pocket{display:inline-block}
@media(max-width:365px){
 .identity{gap:10px;padding-block:16px}
 .identity .portrait{width:60px;height:60px}
 .identity small{font-size:12px}
 .identity b{font-size:19px}
}
.reveal-note{text-align:center;padding:18px 8px 6px}
.reveal-note svg{margin:auto;color:var(--accent)}
.reveal-note h3{margin-top:12px}

@media(prefers-reduced-motion:no-preference){
.sheet-head+.identity .portrait,.face-preview .portrait{animation:turn-in .26s var(--ease)}
.sheet .face-grid>button{animation:turn-in .26s var(--ease) both}
.sheet .face-grid>button:nth-child(n+6){animation-delay:.03s}
.sheet .face-grid>button:nth-child(n+11){animation-delay:.06s}
.sheet .face-grid>button:nth-child(n+16){animation-delay:.09s}
}
@keyframes turn-in{from{scale:.9;rotate:-4deg}to{scale:1;rotate:0deg}}

@media(max-width:760px) and (min-height:460px){
 dialog:has(.pool-guide){scroll-padding-bottom:calc(88px + env(safe-area-inset-bottom))}
 .sheet:has(.pool-guide){padding-bottom:0}
 .sheet .pool-guide+.pair{position:sticky;z-index:1;bottom:0;margin-top:0;background:var(--panel);
   padding:12px 0 calc(15px + env(safe-area-inset-bottom));box-shadow:0 -8px 8px -5px var(--panel)}
}
`;var Lt=document.createElement("style");Lt.textContent=Mt;document.head.append(Lt);var q=[],z=t=>B(t)+" A9",L=t=>`<p class="hint">${t}</p>`,Xe=(t,a,n=!1)=>`<button class="btn primary wide" data-action="${t}" ${n?"disabled":""}>${a}</button>`,je=(t,a)=>`<a class="btn wide" href="#/${t}">${a}${g("arrowRight",17)}</a>`,[Xt,Vt=""]=B(ve).split("."),Nt=Xt+"."+Vt.padEnd(2,"0")+" GRAM",Ve=V.detail,ae=(t=Q())=>q.map(a=>t.find(n=>n.cardId===a)).filter(Boolean),ce=t=>t.reduce((a,n)=>a+BigInt(n.faceValueRaw),0n),He=(t,a)=>We(t,ee(),BigInt(Ve.rewardBudgetRaw),a,BigInt(V.config.maxRewardCapMultiplier)),Qe=t=>!j()&&G()<x.round.stakeCloseAt&&q.length>0&&q.length<=3&&q.length===t.length&&ce(t)<=D()&&te()>=ve;function Ce(t,a=!1){let n={MARKET:e("买入","Bought"),CHEST:e("随箱","Chest"),FUSION:e("合成","Fused"),NEWBIE_FREE:e("新人","Starter")}[t.sourceKind]||e("来源待核验","Unknown source"),r=a&&t.sourceKind==="MARKET"?fe([t]):null;return n+(t.serialNo?" #"+t.serialNo:"")+(r==null?"":" · "+z(r))}function Qt(t,a){return t.map((n,r)=>{let l=new Map;for(let c of[n,...a])if(c.tier===n.tier&&(c===n||!q.includes(c.cardId))){let p=Ce(c,!0);l.has(p)||l.set(p,c.cardId)}let o=P(r+1)+" · "+n.tier,s=fe([n]),i=s!==null&&z(s).length>12;return l.size>1?`<label class="card-source">${o}
      <select data-slot="${r}" aria-label="${o} · ${e("选择卡片来源","Choose card source")}">
        ${[...l].map(([c,p])=>`<option value="${p}">${c}</option>`).join("")}
      </select></label>${i?`<div class="card-source">${e("实付","Paid")}<b>${z(s)}</b></div>`:""}`:`<div class="card-source">${o}<b>${Ce(n,!0)}</b></div>`}).join("")}function Wt(t,a){let n=ce(t),r=Z(),{failLoss:l,exitLoss:o}=He(n,r),s=a[0],i=["CHEST","FUSION","NEWBIE_FREE"].includes(s?.sourceKind)&&a.every(p=>p.sourceKind===s.sourceKind&&!p.serialNo&&!p.purchase),c=(p,b,h)=>`<div><span>${p} · ${b}%</span><strong>${n?z(h):"—"}</strong></div>`;return`<div class="slots quest-art">
     ${[0,1,2].map(p=>t[p]?`<button class="slot filled" data-action="unpick" data-id="${t[p].cardId}" aria-label="${e("移除","Remove")} ${t[p].tier}">${pe(t[p].tier)}<span class="remove-mark">${g("x",13)}</span></button>`:`<span class="slot" aria-hidden="true">${P(p+1)}</span>`).join("")}
     <div class="slot-total"><span>${e("锁仓本金","Principal")}</span><b>${z(n)}</b>
       ${i?`<small>${e("卡片来源","Source")} · ${Ce(s)}</small>`:""}
     </div>
  </div>
  <div class="loss-preview">
    ${c(e("未通关损失","If failed"),r?5:10,l)}
    ${c(e("提前解押损失","Early exit"),15,o)}
  </div>${i?"":Qt(t,a)}`}function Ae(){let t=Q(),a=X(D());R(e("选择冲关卡","Choose cards")+` · ${q.length}/3`,`
    <div id="picked"></div>
    ${L(e("每轮一次，选 1–3 张，锁仓后卡不退。自备等额 A9，预留 ","Once per round. Use 1–3 non-returnable cards, match their value in A9 and reserve ")+Nt+e(" 支付网络费。"," for fees."))}
    <span class="pick-status" role="status" aria-atomic="true"></span>
    ${J.map(r=>{let l=t.filter(o=>o.tier===r);return l.length?`<div class="choice" data-group="${r}">
        <div class="thumb" aria-hidden="true">${pe(r)}</div>
        <div><b>${Be(r)} A9</b><small>${r} · ${e(`可用 ${l.length} 张`,`${l.length} available`)}</small></div>
        <div class="step">
          <button class="circle" data-action="minus" data-tier="${r}" aria-label="${e("减少","Remove")} ${r}">${g("minus",17)}</button>
          <b></b>
          <button class="circle" data-action="plus" data-tier="${r}" aria-label="${e("增加","Add")} ${r}">${g("plus",17)}</button>
        </div></div>`:""}).join("")}
    ${t.length?"":je("market",e("前往市场","Go to market"))}
    <div class="selection-footer">
      ${C(e("可用余额","Available"),x.masked?"••••••":a.prefix?z(D()):a.text+" A9")}
      <div class="choice-gap" role="status"></div>
      ${Xe("review","",!0)}
    </div>
  `);let n=document.querySelector("#picked");n.onchange=r=>{let l=Number(r.target.dataset.slot),o=Q().find(s=>s.cardId===r.target.value);o&&ae()[l]?.tier===o.tier&&!q.includes(o.cardId)&&(q[l]=o.cardId),he(!1),n.querySelector(`select[data-slot="${l}"]`)?.focus({preventScroll:!0})},he(!1)}function _t(t,a,n,r,l){let o=t.querySelectorAll(".slot"),s=n.length>a.length,i=s?a.length:r;if(i<0)return;let c=o[i],p=s?n[i]:l.find(m=>m.cardId===a[i].dataset.id),b=p&&document.querySelector(`[data-group="${p.tier}"] .thumb`);if(b&&(b.getAnimations().forEach(m=>m.cancel()),b.animate([{transform:"none"},{transform:s?"translateY(-6px) rotate(-5deg)":"translateY(3px) scale(.93)",offset:.32},{transform:"none"}],{duration:220,easing:"ease-out"})),s){c.classList.add("receiving");return}let h=a[i].querySelector(".pass");c.classList.add("released"),h.classList.add("departing"),h.setAttribute("aria-hidden","true"),c.append(h);let y=h.animate([{transform:"none",opacity:1},{transform:"translateY(15px) rotate(-8deg) scale(.78)",opacity:0}],{duration:150,easing:"ease-out"});y.onfinish=y.oncancel=()=>h.remove();for(let m=i;m<n.length;m++)o[m].classList.add("shifting")}function he(t=!0){let a=Q(),n=ae(a),r=document.querySelector("#picked"),l=[...r.querySelectorAll(".filled")],o=l.findIndex(u=>!q.includes(u.dataset.id)),s=l.indexOf(document.activeElement);r.innerHTML=Wt(n,a),s>=0&&o<0&&r.querySelectorAll(".filled")[s]?.focus({preventScroll:!0}),t&&!rt.matches&&!document.hidden&&r.animate&&_t(r,l,n,o,a);let i=z(ce(n));document.querySelector(".pick-status").textContent=e(`已选 ${n.length} 张，锁仓本金 ${i}`,`${n.length} selected. Principal ${i}`),document.querySelector("#modal-title").textContent=e("选择冲关卡","Choose cards")+` · ${q.length}/3`,document.querySelectorAll(".choice").forEach(u=>{let v=u.dataset.group,w=n.filter($=>$.tier===v).length;u.classList.toggle("chosen",w>0),u.querySelector(".step b").textContent=w;let M=u.querySelector('[data-action="minus"]'),T=u.querySelector('[data-action="plus"]'),d=document.activeElement;M.disabled=w===0,T.disabled=w>=a.filter($=>$.tier===v).length||q.length>=3,d===T&&T.disabled&&M.focus({preventScroll:!0}),d===M&&M.disabled&&T.focus({preventScroll:!0})});let c=document.querySelector('[data-action="review"]'),p=Ke(D(),0n,ce(n)),b=te(),h=ve,y=[];p>0n&&y.push(z(p)),b!==null&&b<h&&y.push(B(h-b)+" GRAM");let m=document.querySelector(".choice-gap");m.textContent=b===null?e("网络费余额待核验","Fee balance unverified"):y.length&&!x.masked?e("还差 ","Short by ")+y.join(" + "):"",c.textContent=p>0n?e("可用 A9 不足","Insufficient A9"):b===null||b<h?e("GRAM 余额不足","Insufficient GRAM"):e("核对锁仓","Review stake"),c.disabled=!Qe(n)}function Kt(t,a,n){let r=fe(t);if(r===null)return`<p class="cost-missing">${e("购卡成本与净变化待核验。通关奖金未扣卡价。","Card cost and net change unverified. Reward excludes card cost.")}</p>`;let l=o=>z(de(o,r));return`<section class="stake-net" data-loss="${BigInt(a.prize)<r}">
    ${C(e("已付卡价 · 含手续费","Cards paid · incl. fee"),z(r))}
    ${C(e("通关全额解锁后净变化","Net after full unlock"),l(a.prize))}
    <details><summary>${e("其他结局 · 已扣卡价，不含 GRAM","Other outcomes · incl. cards, excl. GRAM")}${g("chevronRight",16)}</summary>
      ${C(e("通关 · 只领即时部分","Pass · immediate only"),l(a.immediate))}
      ${C(e("未通关 · 不足 6 小时入账","Miss · before 6h"),l(-a.failLoss))}
      ${C(e("未通关 · 满 6 小时起入账","Miss · from 6h"),l(-n.failLoss))}
      ${C(e("提前解押","Early exit"),l(-a.exitLoss))}
    </details>
  </section>`}function ge(t=!1){let a=ae();if(!Qe(a))return Ae();let n=ce(a),r=Z(),l=He(n,!0),o=He(n,!1),s=a.map(c=>c.tier+" "+Ce(c)).join(" + "),i=(c,p,b,h)=>{let y=h||p===15?"strong":"b";return`<div class="bill-row" data-rate-bps="${p*100}" ${h?'aria-current="true"':""}>
      <span>${c} · ${p}%</span><${y}>${z(b)}</${y}></div>`};R(e("核对锁仓","Review stake"),`
    <div class="summary quest-art">
      <div><span>${I(Ve.roundId)} · ${e("锁仓本金","Principal")}</span>
        <strong>${z(n)}</strong>
        <small>${e(`使用 ${a.length} 张冲关卡`,a.length===1?"1 card":a.length+" cards")} · ${s}</small>
      </div><div class="spend" aria-hidden="true">${a.map(c=>pe(c.tier)).join("")}</div>
    </div>
    <section class="loss-lines">
      <h3>${e("可能损失的本金","Principal at risk")}</h3>
      ${t?`<p role="alert">${e("锁仓阶段已变化，请重新核对风险。","Staking phase changed. Review the risks again.")}</p>`:""}
      ${i(e("未通关 · 不足 6 小时入账","Failed · Credit before 6h"),5,l.failLoss,r)}
      ${i(e("未通关 · 满 6 小时起入账","Failed · Credit at 6h or later"),10,o.failLoss,!r)}
      ${i(e("锁仓期内提前解押","Early exit during staking"),15,l.exitLoss,!1)}
      <p>${e(`当前按 ${r?5:10}% 试算。自开轮起，按实际入账时间判定。`,`Now ${r?5:10}%. The rate is set by the time from opening to stake credit.`)}</p>
    </section>
    <aside class="stake-fee">
      ${C(e("预留网络费","Network fee allowance"),Nt)}
      <p>${e("演示不扣费，实际费用看回执。","No demo fee. Actual fee shown on receipt.")}</p>
    </aside>
    <details class="estimate">
      <summary>${C(e("通关奖金试算","Est. pass reward"),z(l.prize))}${g("chevronRight",16)}</summary>
      <div>${C(e("结算时解锁 · 20%","At settlement · 20%"),z(l.immediate))}
      ${C(e("14 天解锁 · 80%","Over 14 days · 80%"),z(l.locked))}
      ${L(e("通关后可申请领回全部本金 + 个人奖金的 20%，其余奖金分 14 天逐秒解锁。","On success, you can claim your principal and 20% of your reward. The rest unlocks every second over 14 days."))}
      ${L(e("按当前总锁仓加上本次本金试算。通关奖金按结算时的锁仓占比分配，受本轮预算限制，最多为本金的 5 倍。","This estimate includes your proposed stake. On success, your share of the round budget depends on the final total staked. Your reward is capped at 5× your principal."))}</div>
    </details>
    ${Kt(a,l,o)}
    <p class="stake-estimate">${e("按当前份额试算，不含 GRAM。实际以结算为准。","Current share, excluding GRAM. Final amount set at settlement.")}</p>
    <p class="stake-warning">${g("shieldAlert",17)}${e("锁仓后卡不退。提前解押也不能再参加本轮。","Staking consumes your cards. After an early exit you can’t re-enter this round.")}</p>
    <div class="pair"><button class="btn" data-action="edit">${e("重选","Edit")}</button>
      <button class="btn primary" data-action="stake" data-early="${r}" ${t?"data-recheck":""}>
        ${t?e("重新核对","Review again"):e("模拟锁仓","Simulate stake")}${g("arrowRight",18)}</button></div>`,"edit")}function Jt(t,a,n=""){let r=x.certificates.find(o=>o.id===t);if(!r)return U(e("没有匹配的凭证","No matching pass"));let l;if(a)l=Rt(a);else if(r.status==="observation")l=me(r)+C(e("未通关损失","Loss on failure"),r.isFirst6h?"5%":"10%")+L(e("尚未结算。锁仓期间提前解押将损失 15% 本金。","Pending settlement. Early exit costs 15% of your stake."))+(j()===r&&G()<x.round.stakeCloseAt?`<button class="btn wide" data-action="exit">${e("提前解押","Exit early")}</button>`:"");else if(r.status==="exited"){let o=BigInt(r.amountRaw)*85n/100n;l=C(e("已解押退回","Returned"),z(o))+me(r,o-BigInt(r.amountRaw))+L(e("仅计入模拟余额，无真实转账。","Demo balance only. No real transfer."))}else l=L(e("凭证待核验，暂不能领取。","Pass unverified. Claim unavailable."));R(I(r.round)+" · "+e("冲关凭证","Quest pass"),Le(r)+l,n)}function Zt(t,a,n=11){let r=we.find(d=>d.roundId===Number(t));if(!r)return;let l=BigInt(r.targetPriceUsdE8),o=r.candles.map(d=>BigInt(d.twapPriceUsdE8)-l),s=Math.max(1,...o.map(d=>Number(d)/(d<0n?-20:60)));R(I(t)+" · "+(r.qualifiedCandles>=8?e("通关","Passed"):e("未通关","Missed")),`<div class="score">
       <div class="between"><b>${e("达标小时","Hours passed")}</b><strong>${r.qualifiedCandles} / 12</strong></div>
       ${De(r)}
       <div class="between"><span>${e("目标价格","Target price")}</span><b>${N(r.targetPriceUsdE8)}</b></div>
     </div><section class="replay">
      <div class="between"><div><span class="hour-label"></span><strong></strong></div>
        <button class="btn" type="button"></button></div>
      <div class="replay-gap"></div>
      <div class="beats">${r.candles.map((d,$)=>{let F=(Math.abs(Number(o[$]))/s).toFixed(2);return`<button class="${d.qualified?"hit":""}" aria-label="${e("第 "+($+1)+" 小时","Hour "+($+1))} · ${N(d.twapPriceUsdE8)} · ${d.qualified?e("达标","Passed"):e("未达标","Missed")}"><i style="height:${F}%"></i><small>${P($+1)}</small></button>`}).join("")}</div>
      <div class="replay-status between"><span></span><b></b></div>
    </section>`+L(e("点选或拖动查看每小时均价。均价由链下计算，达到虚线目标价即达标。12 小时内至少 8 小时达标才通关。","Tap or drag for hourly averages, calculated off-chain. Reach the dashed target line in at least 8 of 12 hours to pass."))+`<details class="report-list"><summary>${e("全部 12 小时均价","All 12 hourly averages")}${g("chevronRight",17)}</summary>
      <div class="hours">${r.candles.map(d=>`<div class="${d.qualified?"qualified":""}"><small>${e(`第 ${P(d.candleIndex+1)} 小时`,`Hour ${P(d.candleIndex+1)}`)} ${d.qualified?"✓":"–"}</small><b>${N(d.twapPriceUsdE8)}</b></div>`).join("")}</div></details>
    <details class="report-list"><summary>${e("奖金分配 · 演示","Reward allocation · Demo")}${g("chevronRight",17)}</summary>
      ${C(e("开轮预算","Opening budget"),z(r.reservedRaw))}
      ${C(e("结算总锁仓","Final stake"),z(r.totalAcceptedStakeRaw))}
      ${C(e("可分奖金","Distributable"),z(r.allocatedRaw))}
      ${C(e("滚入下轮","Carried forward"),z(r.carryAfterRaw))}
      ${L(e("通关可分奖金最多为总锁仓的 5 倍。个人奖金按锁仓占比向下取整，实际到账另查钱包。","Rewards are capped at 5× the total stake. Each share rounds down. Check wallet receipts separately."))}
    </details>
    <button class="btn wide" data-action="copy-report" data-id="${r.roundId}">${g("copy",17)}${e("复制本轮战报 · 本机链接","Copy local report link")}</button>`,a);let i=document.querySelector(".replay"),c=i.querySelector(".btn"),p=i.querySelector(".beats"),b=[...p.children],h=i.closest("dialog"),y=h.querySelector(".score .strip"),m,u=11;function v(d){u=d;let $=r.candles[d],F=r.candles.slice(0,d+1).filter(k=>k.qualified).length;i.querySelector(".hour-label").textContent=e("第 "+P(d+1)+" 小时均价","Hour "+P(d+1)+" average"),i.querySelector("strong").textContent=N($.twapPriceUsdE8),i.querySelector(".replay-gap").textContent=e("较目标价 ","vs target ")+(o[d]>0n?"+":"")+N(o[d]),i.querySelector(".replay-status span").textContent=e("累计达标 "+F+" 小时",F+" h passed"),i.querySelector(".replay-status b").textContent=$.qualified?e("本小时达标","Target met"):e("本小时未达标","Target missed"),i.querySelector(".replay-status b").classList.toggle("met",$.qualified),b.forEach((k,E)=>{k.setAttribute("aria-pressed",E===d),k.tabIndex=E===d?0:-1,k.classList.toggle("later",E>d),y.children[E].classList.toggle("current",E===d)})}function w(){clearTimeout(m),m=null;let d=u===11?e("回放","Replay"):e("继续","Resume");c.textContent!==d&&(c.innerHTML=g("play",17)+d)}function M(){if(!h.open||!i.isConnected||document.hidden)return w();v((u+1)%12),u===11?w():m=setTimeout(M,740)}c.onclick=()=>{if(m)return w();c.innerHTML=g("pause",17)+e("暂停","Pause"),M()},p.onkeydown=d=>{let $={Home:0,End:11,ArrowLeft:Math.max(0,u-1),ArrowRight:Math.min(11,u+1)}[d.key];$!=null&&(d.preventDefault(),v($),w(),b[$].focus())},p.onclick=d=>{let $=d.target.closest("button");$&&(v(b.indexOf($)),w())},y.onclick=d=>{d.target.dataset.hour!=null&&(v(+d.target.dataset.hour),w())},p.onpointerdown=d=>{d.isPrimary&&!d.button&&(p.setPointerCapture(d.pointerId),T(d))},p.onpointermove=d=>{p.hasPointerCapture(d.pointerId)&&T(d)};function T(d){let $=p.getBoundingClientRect(),F=Math.min(11,Math.max(0,Math.floor((d.clientX-$.left)*12/$.width)));(F!==u||m)&&(v(F),w())}ct().addEventListener("abort",w,{once:!0}),v(+n),w()}var Pt=new WeakMap;function ea(t,a,n,r){let l=Pt.get(n),o;if(t==="round-back"?o=l?.parent:t==="metrics"?o={key:t,tab:a?.dataset.key||"target",home:l?.home}:(l&&(l.scroll=n.parentElement.scrollTop,l.focus=t),o={key:t,parent:l}),!o)return;n?.querySelector(".round-info")&&(o.home="round-info");let s=o.parent?"round-back":o.home||"";switch(o.key){case"inbox":x.seen=!0,document.querySelector(".bell").classList.remove("unread"),It(r);break;case"metrics":vt(o.tab,s);break;case"timeline":aa(s);break;case"rules":ta(s);break}let i=document.querySelector("dialog[open] .sheet");Pt.set(i,o),o.focus?(i.parentElement.scrollTop=o.scroll,i.querySelector('[data-action="'+o.focus+'"]')?.focus()):a?.closest?.(".switcher")&&i.querySelector(".switcher [aria-pressed=true]").focus({preventScroll:!0})}function ta(t){R(e("规则与风险","Rules and risks"),`
    ${pt(e,C)}
    <article class="rule pool-guide">
      <details class="report-list"><summary>${e("奖池与结算 · v17.4 C 演示","Reward pool · v17.4 C demo")}${g("chevronRight",17)}</summary>
        ${L(e(`本地演示共 ${K(V.config.scheduledRounds)} 个基础预算名额。还有本金锁仓且正常结算的轮次，无论通关与否都占一个名额。空轮和中止不占名额，预留预算原路退回。`,`This local demo has ${K(V.config.scheduledRounds)} base allocations. A round counts when it settles with a positive stake, pass or fail. Empty and aborted rounds return the reserved budget and use no slot.`))}
        ${L(e("用户池和团队池分别用各自未划拨的余额除以剩余名额，向下取整。用户基础额加上轮滚存，就是本轮奖金预算。","Each pool divides its unallocated balance by the remaining slots and rounds down. The user pool’s base amount plus carryover is the round reward budget."))}
        ${L(e("通关后按锁仓占比分配，个人奖金向下取整。可分总额最多为总锁仓的 5 倍，超出部分滚存。未通关没有奖金，预算的一半向上取整销毁，其余滚存。","On a pass, rewards are proportional to stake and each share rounds down. The total is capped at 5× the stake. Any excess carries over. On a miss, no rewards are allocated. Half the budget is burned, rounded up, and the rest carries over."))}
        ${L(e("名额用完后只分滚存，用户池耗尽才终局。终局后旧票仍可按原规则领取。","After the last slot, rounds use only carryover until the user pool runs out. Past tickets remain claimable under their original rules after closure."))}
        ${L(e("均价由链下计算，合约按治理方提交的达标段数结算。绿皮书和使用条款说明 v17.4 C 本地演示规则，尚未上线。","Averages are computed off-chain. The contract settles on the count submitted by governance. The Greenpaper and Terms cover this offline demo. These rules are not live."))}
      </details>
    </article>
    <div class="pair"><a class="btn" href="${tt(e)}">${g("book",17)}${e("绿皮书","Greenpaper")}</a>
      <button class="btn primary" data-action="close">${e("知道了","Got it")}</button></div>`,t),Dt()}function aa(t){let{stakeOpenAt:a}=x.round,n=G()-a,r=Math.max(0,Math.min(100,n/864)),l=[["0–6 h",e("开轮不足 6 小时入账","First 6 hours after opening"),e("未通关损失本金的 5%。","Lose 5% of principal on failure.")],["6–24 h",e("开轮满 6 小时起入账","From 6 hours until staking closes"),e("未通关损失本金的 10%。","Lose 10% of principal on failure.")],["24–36 h",e("冲价与结算","Challenge and settlement"),e("至少 8 段小时均价达标才通关。冲价结束后结算。","At least 8 of 12 hourly averages must meet the target. Settlement follows the challenge.")]];R(e("本轮进度","Round progress"),`
    <div class="time-progress">
      <div class="time-hero"><div><b></b><strong data-clock id="countdown-more">${ye()}</strong></div><i class="instrument timer"></i></div>
      <div class="meter"><i style="--progress:${r}%"></i></div>
      <div class="between"><span>0 h</span><span>24 h</span></div>
    </div>
    ${l.map(([o,s,i])=>`<div class="phase"><strong>${o}</strong><div><b>${s}</b>
      <p class="hint">${i}</p></div></div>`).join("")}
    ${L(e("锁仓后卡不退。提前解押扣 15% 本金，本轮不能再参加。","Used cards are not returned. Early exit costs 15% of principal and ends your entry for the round."))}
    ${Xe("rules",e("查看完整规则","Full rules"))}`,t),Bt()}function Bt(){let t=G()>=x.round.stakeCloseAt?-1:Z()?0:1,a=document.querySelector("dialog[open] .sheet");a.querySelector(".time-hero b").textContent=t<0?e("等待核验","Pending"):e("锁仓剩余","Staking ends in"),a.querySelector(".phase[aria-current]")?.removeAttribute("aria-current"),a.querySelectorAll(".phase")[t]?.setAttribute("aria-current","step")}function Dt(){let t=document.querySelector("dialog[open] .loss-guide");if(!t)return;t.querySelector("[aria-current]")?.removeAttribute("aria-current"),t.querySelector(".credit-tag")?.remove();let a=j();if(a?a.status!=="observation":G()<x.round.stakeOpenAt||G()>=x.round.stakeCloseAt)return;let n=a?a.isFirst6h:Z(),r=t.querySelectorAll(".bill-row")[n?0:1];r.setAttribute("aria-current","true");let l=document.createElement("small");l.className="credit-tag",l.textContent=a?e("本次锁仓","Your stake"):e("现在入账","If credited now"),r.querySelector("span").prepend(l)}function Aa(){document.querySelector("dialog[open] #picked")?he():document.querySelector('dialog[open] [data-action="stake"]')?ge(!0):document.querySelector("dialog[open] .time-progress")?Bt():Dt()}function ra(t,a=""){let n=J.indexOf(t);R(Ne(t),`
    <div class="inspection">
      <button class="circle" aria-label="${e("上一级","Previous tier")}">${g("chevronRight")}</button>
      <div class="display-card"></div>
      <button class="circle" aria-label="${e("下一级","Next tier")}">${g("chevronRight")}</button>
    </div>
    <div class="card-rail">${J.map((u,v)=>`<button data-index="${v}">${u}</button>`).join("")}</div>
    <div class="specs" aria-live="polite"></div>`+L(e("卡片只提供额度，参赛需自备等额 A9。","Cards grant entry capacity. Supply your own A9 to enter."))+'<div class="pair card-actions"></div>',a);let r=document.querySelector("dialog .sheet"),l=r.querySelector(".inspection"),[o,s]=l.querySelectorAll("button"),i=r.querySelector(".card-rail"),c=u=>{n=(n+u+J.length)%J.length;let v=J[n];r.querySelector("h2").textContent=Ne(v),l.querySelector(".display-card").innerHTML=`<div class="big-card" style="--dir:${u||1}">${pe(v)}</div>`;let w=Q().filter(d=>d.tier===v).length,M=Q().some(d=>d.tier===v&&d.tradable);r.querySelector(".specs").innerHTML=C(e("单张锁仓额度","Entry per card"),Be(v)+" A9")+C(e("可用数量","Available"),w),[...i.children].forEach((d,$)=>d.setAttribute("aria-pressed",$===n)),l.dataset.rank=v;let T=d=>"market?tab=trade&view="+d+"&tier="+v;r.querySelector(".card-actions").innerHTML=(M?je(T("sell"),e("去寄售","Sell")):"")+je(T("buy"),e("去买卡","Buy cards")),r.querySelector(".card-actions a:last-child").classList.add("primary")};i.onclick=u=>{u.target.hasAttribute("data-index")&&c(Number(u.target.dataset.index)-n)},o.onclick=()=>c(-1),s.onclick=()=>c(1),r.onkeydown=u=>{(u.key==="ArrowLeft"||u.key==="ArrowRight")&&(u.preventDefault(),c(u.key==="ArrowLeft"?-1:1),i.contains(u.target)&&i.children[n].focus())};let p=l.querySelector(".display-card"),b=matchMedia("(prefers-reduced-motion: reduce)"),h,y;function m(){h=null,cancelAnimationFrame(y),p.classList.remove("dragging"),p.style.transform=""}l.onpointermove=u=>{b.matches||!h&&u.pointerType!=="mouse"||(cancelAnimationFrame(y),y=requestAnimationFrame(()=>{let v=l.getBoundingClientRect(),w=(u.clientX-v.left)/v.width-.5,M=(u.clientY-v.top)/v.height-.5,T=h?Math.min(45,Math.max(-45,(u.clientX-h[0])*.41)):0;p.style.transform=`perspective(540px) translateX(${T}px) rotateY(${w*26}deg) rotateX(${-M*20}deg)`}))},l.onpointerleave=()=>{h||m()},l.onpointerdown=u=>{u.target.closest("button")||!u.isPrimary||(h=[u.clientX,u.clientY],p.classList.add("dragging"),l.setPointerCapture(u.pointerId))},l.onpointercancel=m,l.onpointerup=u=>{if(!h||!u.isPrimary)return;let v=u.clientX-h[0],w=u.clientY-h[1];m(),Math.abs(v)>Math.max(32,Math.abs(w)*1.4)&&c(v<0?1:-1)},c(0)}var Ye=new WeakMap;function ia(t,a,n){let r=Ye.get(n),l=a?.hasAttribute?.("data-review"),o;if(t==="vault-back")o=r?.parent;else if(l)o=r;else{r&&(r.day=n.querySelector(".release input")?.valueAsNumber,r.scroll=n.parentElement.scrollTop,r.focus=[...n.querySelectorAll("button")].indexOf(a));let p=a?.dataset.ticket??a?.closest?.(".claim")?.dataset.ticket??(t==="details"?j()?.id:r?.address);o={key:t,address:p,mode:a?.dataset.key,parent:r,home:n?.querySelector(".vault-info")?"vault-info":""}}if(!o)return;t=o.key;let s=o.parent?"vault-back":o.home,i=xe(void 0,o.address);if(t!=="details"&&(o.address??=i?.ticketAddress),t==="claim"&&!i?.canClaim||t==="precision"&&o.mode!=="funds"&&!i||t==="vesting"&&(!i||i.pending||i.totalRewardRaw==="0"))return U(e("当前没有可核对的奖金","No reward to review"));if(x.masked&&(t==="details"||t==="claim")&&!l&&!o.reviewed){let p=t==="claim"?e("核对领取","Review claim"):e("冲关凭证","Quest pass");R(p,`<div class="reveal-note">${g("concealed",28)}
      <h3>${e("金额已隐藏","Amounts hidden")}</h3>
      <p class="hint">${e("仅在本次核对时显示金额，金库仍保持隐藏。","Show amounts for this review only. Your vault will stay hidden.")}</p></div>
      <button class="btn primary wide" data-action="${t}" data-review>${e("显示金额并核对","Show amounts for review")}</button>`,s)}else switch(l&&(o.reviewed=!0),t){case"precision":if(x.masked)return;At(i,o.mode);break;case"records":Tt(i,s);break;case"details":Jt(o.address,i,s);break;case"vesting":Et(i,s,o.day);break;case"claim":Ct(i,s);break;case"exit":{let p=j();if(p?.status!=="observation"||p.id!==o.address||G()>=x.round.stakeCloseAt)return;zt(p,s);break}}let c=document.querySelector("dialog[open] .sheet");!c||c===n||(o.address&&(c.dataset.ticket=o.address),Ye.set(c,o),o.focus>=0&&(c.parentElement.scrollTop=o.scroll,c.querySelectorAll("button")[o.focus]?.focus({preventScroll:!0})))}function Ca(t,a,n){let{tier:r,id:l}=a?.dataset||{},o=a?.closest?.(".sheet");if(["precision","records","details","vesting","claim","exit","vault-back"].includes(t))return ia(t,a,o);switch(t){case"close":return ie();case"lang":return lt(),ue();case"theme":return st(document.documentElement.dataset.theme==="dark"?"light":"dark",!0),ne(),ue();case"profile":return ue();case"inbox":case"metrics":case"timeline":case"rules":case"round-back":return ea(t,a,o,xe());case"choose":return q=[],Ae();case"edit":{Ae();let s=ae().at(-1);s&&document.querySelector(`[data-group="${s.tier}"] button:enabled`)?.focus();return}case"unpick":{let s=ae().find(i=>i.cardId===l)?.tier;q=q.filter(i=>i!==l),he(),document.querySelector(`[data-action="plus"][data-tier="${s}"]`)?.focus();return}case"plus":case"minus":{let s=t==="minus"?ae().reverse().find(i=>i.tier===r):Q().find(i=>i.tier===r&&!q.includes(i.cardId));if(!s)return;if(t==="plus"){if(q.length>=3)return;q.push(s.cardId)}else q=q.filter(i=>i!==s.cardId);he();return}case"review":return ge();case"stake":{let s=ae(),i=a.dataset.early==="true";if(a.dataset.early!==String(Z()))return ge(!0);if(!Qe(s)||a.hasAttribute("data-recheck"))return ge();let c=Je(x,null,{amountRaw:ce(s).toString(),cardIds:q,inFirst6h:i});return c?(q=[],ne(),R(e("模拟锁仓成功","Demo stake complete"),Le(c)+L(e("本轮已参与，等待冲价和结算。","Entry recorded. Waiting for observation and settlement."))+Xe("details",e("查看凭证","View pass")))):i!==Z()?ge(!0):Ae()}case"exit-now":return!o?.isConnected||o.dataset.ticket!==j()?.id||G()>=x.round.stakeCloseAt||!et(x,Ve.roundId)?void 0:(ie(),ne(),U(e("模拟解押完成","Demo exit complete")));case"claim-now":{let s=Number(a.dataset.cutoff),i=Ye.get(o)?.address;if(!o?.isConnected||!i||i!==o.dataset.ticket||!Number.isSafeInteger(s)||s>G())return;let c=xe(s,i);return!c?.canClaim||a.dataset.total!==c.claimableTotalRaw?(ie(),ne(),U(e("凭证已变化，请重新核对","Pass changed. Review again."))):Ze(x,c.ticketAddress,c.asOf)?(ne(),qt(c)):void 0}case"card":return ra(r,o?.querySelector(".vault-info")?"vault-info":"");case"report":return Zt(l,o?.querySelector(".round-info")?"round-info":o?.querySelector('.return[data-action="round-info"]')?"round-history":o?"history":"",n);case"copy-report":{let s=we.find(c=>String(c.roundId)===l);if(!s)return;let i=new URL("/",location.origin);return i.searchParams.set("lang",e("zh","en")),i.hash="/round?panel=report&roundId="+s.roundId,oe(i.href)}case"round-history":case"history":return R(e("往期战报","Past rounds"),we.map(s=>`<button class="report-tile" data-action="report" data-id="${s.roundId}"><span class="between">${I(s.roundId)}<b>${s.qualifiedCandles} / 12 ${g("chevronRight",17)}</b></span>${De(s)}
      <small class="between">${e("目标价","Target")} ${N(s.targetPriceUsdE8)}<b>${s.qualifiedCandles>=8?e("通关","Passed"):e("未通关","Missed")}</b></small></button>`).join("")+L(e("点选色块查看对应小时的均价。绿色表示达标，斜纹表示未达标。","Tap a square for the hourly average. Green marks a hit and stripes mark a miss.")),t==="round-history"||o?.querySelector(".round-info")?"round-info":"");case"avatars":return gt();case"poster":return Ge("profile");case"invite":return Ge("");case"copy":return oe(x.user.referralCode)}}export{Ca as action,jt as refreshReward,Aa as refreshStage};
