import{J as o,L as e,M as v,N as A,P as y,R as h,S as $,T as R,U as S,V as z,_ as T,b as x,ba as b,d as m,e as w,ea as j,ha as E,la as M,ta as L,y as k,z as r}from"./shared-chunk.js";var V=`/* A shared baseline for the A9 amounts, then a separate row for wallet and release details. */
@media(min-width:761px){
 .dashboard.vault{grid-template-columns:minmax(0,1.24fr) minmax(0,1fr)}
}
.funds,.claim,.squad-funds{display:flex;flex-direction:column;container-type:inline-size}
.funds,.claim{padding-inline:var(--pad);--footer:84px;--gutter:clamp(18px,2vw,26px)}
.funds,.squad-funds{isolation:isolate;overflow:hidden;position:relative}
.funds-top,.vesting-top{flex:1;padding-block:var(--gutter);display:flex;justify-content:center;gap:7px}
.funds-top{position:relative;flex-direction:column}
.vault h2{font-size:clamp(15px,4.5cqw,17px);font-weight:550;line-height:24px;letter-spacing:-.015em}
.funds{background:radial-gradient(ellipse 54% 109% at 83% 2%,#e0ffac,transparent 87%),linear-gradient(122deg,#83ff68 -7%,var(--green) 45%,#64fa57);color:#071d0d;box-shadow:inset 0 1px 1px #ebffd480,inset 0 0 0 1px #001b0814}
.funds:before,.squad-funds:before{content:"";position:absolute;inset:0 0 var(--footer) 0;pointer-events:none;z-index:-2;background:repeating-radial-gradient(circle at var(--center,80%) 50%,transparent 0 7px,currentColor 7.4px,transparent 8.4px);mask:radial-gradient(ellipse 54% 116% at var(--center,80%) 49%,#000 20%,transparent 98%);opacity:.21}
.funds:is([data-size=md],[data-size=lg],[data-size=xl]){--center:84%}
.funds picture,.squad-funds picture{display:contents}
.mint,.crest{position:absolute;object-fit:contain;z-index:-1;top:8%;right:1%;width:32%;height:84%;filter:drop-shadow(0 8px 6px #00331638)}
.funds-top .between{justify-content:flex-start;gap:0}
.privacy{margin:-10px 0}
.privacy:hover,.privacy:active{background:#00190412}
@media(prefers-reduced-motion:no-preference){
 .privacy .blink{animation:vault-blink 220ms var(--ease);transform-origin:center}
 @keyframes vault-blink{
   28%{transform:scale(1.06,.14)}
   74%{transform:scale(.99,1.08)}
 }
}
.wallet-line,.payline{min-height:var(--footer);gap:8px;padding-block:10px;border-top:1px solid var(--rim)}
.wallet-line{flex-wrap:wrap;font-size:clamp(13px,4.4cqw,17px);border-color:#09331230}
.wallet-line b,.address{display:flex;align-items:center;gap:.28em}
.wallet-line svg{margin-right:3px}
.address{font-size:clamp(12px,4cqw,15px);letter-spacing:.035em;font-weight:500}
.funds :focus-visible{outline-color:#092911}
.amount{letter-spacing:-.045em;line-height:1.14;font-weight:600;font-size:clamp(30px,11cqw,52px)}
.amount em{font-size:max(12px,.43em);letter-spacing:-.01em;font-weight:550}
.inspect-amount{display:flex;align-items:baseline;align-self:flex-start;max-width:100%;text-align:left;white-space:nowrap;gap:.18em;font-variant-numeric:tabular-nums;border-radius:7px;position:relative}
.inspect-amount:before{content:"";position:absolute;inset:50% 0 auto;transform:translateY(-50%);height:max(100%,44px)}
.inspect-amount svg{align-self:center;opacity:.75;margin-left:-.14em;stroke-width:2.2}
.inspect-amount:disabled{opacity:1}
.inspect-amount:disabled svg{visibility:hidden}
.inspect-amount small{display:inline-block;font-size:.58em;vertical-align:.17em;letter-spacing:0;opacity:.76}
.inspect-amount .fraction{font-size:.68em;font-weight:530;letter-spacing:-.025em}
.balance-number .fraction{color:#114a1d}
.funds .inspect-amount{flex-direction:column;align-items:flex-start;gap:7px;font-size:min(12.1cqw,58px)}
.funds-figure,.valuation{display:flex;align-items:baseline;gap:.18em}
.valuation{align-items:center;gap:8px;letter-spacing:0;line-height:1.4;color:#133818;font-size:clamp(13px,4.4cqw,17px);font-weight:550}
.valuation>span+span{border-left:1px solid #113d2252;padding-left:8px;font-size:clamp(11px,3.5cqw,13px);font-weight:450}
.funds:is([data-size=md],[data-size=lg],[data-size=xl]) .mint{width:26%;right:0}
.funds[data-size=sm] .amount{font-size:min(10.9cqw,55px)}
.funds[data-size=md] .amount{font-size:min(9.35cqw,49px)}
.funds[data-size=lg] .amount{font-size:min(8.35cqw,44px)}
.funds[data-size=xl] .amount{font-size:min(6.95cqw,39px)}
.funds[data-size=xl] .mint{width:22%}
@container (max-width:375px){
 .valuation{gap:6px}
 .valuation>span+span{padding-left:6px}
 .funds:is([data-size=md],[data-size=lg]) .mint{height:68%}
 .funds[data-size=xl] .mint{height:58%}
}
@container (max-width:295px){
 .funds:lang(en) .mint{height:59%}
}
.claim{background:radial-gradient(ellipse 65% 90% at 95% 0,#4fff3621,transparent),linear-gradient(120deg,var(--quiet),transparent 45%),var(--panel)}
.vesting-top{align-items:center}
.vesting-top>div{flex:1;min-width:0;container-type:inline-size}
.claim-caption,.agenda>span{font-size:clamp(12px,4.5cqw,14px)}
/* Hang the approximation mark in the gutter so exact cents and live ticks line up. */
.claim .inspect-amount{--hang:min(6.5cqw,calc(var(--pad) - 6px));margin-block:2px;min-height:44px;align-items:center;font-size:min(16.8cqw,52px)}
.claim .inspect-amount:enabled{margin-left:calc(-1 * var(--hang))}
.claim .inspect-amount[data-size=sm]{font-size:min(13.7cqw,44px)}
.claim .inspect-amount[data-size=md]{font-size:min(12.45cqw,42px)}
.claim .inspect-amount[data-size=lg]{font-size:min(10.85cqw,37px)}
.claim .inspect-amount[data-size=xl]{font-size:min(9.6cqw,33px)}
.claim .reward-number,.reward-number .whole,.payline .btn span{color:inherit}
.reward-number .whole,.reward-number i{display:inline-block}
.reward-number .fraction{letter-spacing:0;color:var(--accent)}
.reward-number i{font-style:normal;text-align:center}
.reward-number .fraction i{width:.615em}
.reward-number small{color:var(--ink);width:var(--hang);font-size:clamp(11px,.54em,calc(1.28 * var(--hang)));text-align:right;padding-right:1px}
.dial{position:relative;flex:none;width:clamp(80px,29cqw,124px);aspect-ratio:1;display:grid;align-content:center;border-radius:50%;color:var(--ink)}
.dial svg{position:absolute;inset:0;width:100%;height:100%;fill:none;stroke:var(--rim);stroke-width:6.5;transform:rotate(-90deg)}
.dial circle+circle{stroke:var(--accent);stroke-linecap:round}
.dial b{font-size:clamp(14px,5cqw,23px);font-variant-numeric:tabular-nums;letter-spacing:-.05em;line-height:1.3}
.dial span{font-size:clamp(10px,3cqw,12px)}
.dial:after{content:"";position:absolute;inset:0;border-radius:50%;background:repeating-conic-gradient(var(--muted) 0deg 1.1deg,transparent 1.1deg 6deg);mask:radial-gradient(closest-side,transparent 93%,black 94%);opacity:.67}
.dial:hover,.dial:active{background:var(--quiet)}
.agenda{text-align:left;min-width:0;min-height:44px;line-height:1.55}
.agenda strong{display:flex;align-items:center;gap:3px;font-size:clamp(13px,4.5cqw,15px);font-weight:550;color:var(--ink)}
.agenda svg{color:var(--accent)}
.agenda [data-private]{font-variant-numeric:tabular-nums;white-space:nowrap}
.payline .btn{flex:none;min-width:32%;justify-content:space-between;gap:8px;padding:8px 10px 8px 16px;min-height:44px}
.payline .btn svg{box-sizing:content-box;padding:5px;background:#09160e;color:var(--green);border-radius:50%}
.payline .btn:disabled{background:var(--limebg);opacity:1;color:var(--accent);justify-content:center;padding-inline:10px}
.payline .btn:disabled svg{display:none}
@container (max-width:365px){
 .payline .btn{padding-inline:10px;justify-content:center;min-width:29%}
 .payline .btn svg{display:none}
 .agenda>span{font-size:12px}
 .payline{flex-wrap:wrap}
 .agenda{flex:1 1 132px}
}
@media(prefers-reduced-motion:no-preference){
 .dial circle+circle{animation:release-ring .58s var(--ease)}
 @keyframes release-ring{from{stroke-dasharray:0 100}}
}

/* Extra edges represent multiple copies. The face still comes from the shared card atlas. */
.figures{font-size:.7em;padding:3px 10px;border-radius:20px;background:var(--panel);box-shadow:inset 0 0 0 1px var(--rim);margin-left:5px;vertical-align:2px}
.collection{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:clamp(8px,1.5vw,16px)}
.collectible{--tint:#aebed0;position:relative;isolation:isolate;padding:clamp(12px,1.6vw,22px);background:radial-gradient(ellipse 84% 75% at 50% 20%,color-mix(in srgb,var(--tint) 19%,transparent),transparent),var(--panel)}
.collectible[data-tier=T2]{--tint:var(--green)}
.collectible[data-tier=T3]{--tint:#99a4ad}
.collectible[data-tier=T4]{--tint:#19ab7e}
.collectible[data-tier=T5]{--tint:#b6a3fa}
.collectible .preview-card{position:relative;isolation:isolate}
.stacked:before,.stacked:after{content:"";position:absolute;z-index:-1;inset:0 4% 0 0;border-radius:10% / 7%;background:linear-gradient(135deg,var(--tint),var(--panel));box-shadow:inset 0 0 0 1px #ffffff42;transform:rotate(-6deg) translateX(-3%)}
.stacked:after{transform:rotate(-3deg) translateX(-1.5%)}
.collectible .pass{box-shadow:0 7px 13px #060d1221,inset 0 1px 1px #ffffff96,inset 0 -2px 2px #0003}
.collectible .between{font-size:clamp(12px,1.2vw,15px)}
.collectible .between svg{color:var(--muted)}
.dim{opacity:.74}
.dim+.between{color:var(--muted)}
.vault-passes{padding-inline:var(--pad);border-radius:calc(var(--round) * .8)}
.vault-message{display:flex;flex-direction:column;justify-content:center;align-items:start;gap:10px;padding:var(--pad);background:radial-gradient(ellipse at top right,#4fff3621,transparent 58%),var(--panel)}
.vault-message>svg{color:var(--accent)}
.vault-message p,.empty-passes{font-size:14px;line-height:1.5;margin:0;color:var(--muted)}
.vault-message .btn{min-height:44px;margin-top:6px}
.empty-passes{padding:18px 0}
.vault-passes .record{padding:18px 0}
.vault-passes .record>svg:first-child{color:var(--accent)}
.vault-passes .record>svg:last-child{color:var(--muted)}
.vault-passes .record strong{font-variant-numeric:tabular-nums}

.squad-funds{--footer:26%;padding:var(--pad);gap:16px;background:radial-gradient(ellipse 52% 87% at 81% 26%,#45f73b47,transparent),linear-gradient(140deg,var(--quiet),transparent 48%),var(--panel)}
.squad-funds:before{opacity:.15;mask:radial-gradient(ellipse 48% 59% at 80% 43%,#000 20%,transparent)}
.squad-funds .crest{width:33%;height:61%;top:8%;right:4%}
.captain{align-self:flex-start;max-width:69%;font-size:clamp(14px,4.9cqw,20px);font-weight:600;text-align:left;line-height:1.2;min-height:44px;gap:9px}
.captain img{border:2px solid var(--panel);box-shadow:0 0 0 1px var(--green)}
.captain svg,.rank-count,.linked,.dim-label,.squad-funds .between,.ranking em{color:var(--muted)}
.dim-label{display:flex;align-items:center;gap:9px;font-size:14px}
.dim-label b{color:var(--accent);font-size:13px}
.squad-funds .amount{display:block;margin-top:5px}
.squad-funds .between{margin-top:-5px;gap:6px;flex-wrap:wrap;font-size:clamp(13px,4cqw,16px)}
.squad-funds .between b{color:var(--ink);font-weight:500}
.linked{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr auto;padding:var(--pad);align-items:center;font-size:14px;gap:16px;background:linear-gradient(135deg,var(--quiet),transparent 60%),var(--panel)}
.linked>div span{display:flex;align-items:center;gap:7px;margin-bottom:5px}
.linked>div+div{border-left:1px solid var(--line);padding-left:17%}
.linked b{display:flex;align-items:baseline;gap:3px;color:var(--ink);font-size:clamp(26px,2.7vw,36px);line-height:1.3;letter-spacing:-.04em}
.linked small{font-size:.66em;font-weight:500;color:var(--muted)}
.linked button{display:flex;align-items:center;justify-content:space-between;grid-column:span 2;background:linear-gradient(105deg,#99ff74,var(--green));color:#091b0c;font-weight:550;border-radius:18px;padding:17px 20px}
.linked button b{font-size:20px;align-items:center;color:inherit;gap:9px;letter-spacing:.04em}
.linked button svg{width:18px;height:18px}
.vault-sample{margin:0 0 14px;color:var(--muted);font-size:14px}
.guest-round{display:grid;grid-template-columns:1.4fr 1fr;align-items:center;padding:clamp(28px,5vw,70px)}
.guest-round picture{order:1;pointer-events:none}
.guest-round picture img{width:100%;height:auto;max-width:380px;margin:auto}
.guest-tag,.guest-next{display:flex;align-items:center;gap:10px;font-weight:500}
.guest-copy h2{font-size:clamp(30px,4.2vw,54px);margin:22px 0 10px}
.guest-copy p{max-width:26em;line-height:1.7;font-size:17px;text-wrap:balance}
.guest-copy .btn{margin:32px 0 10px;min-width:215px;min-height:52px}
.guest-copy small{display:block;font-size:14px}
.guest-next{justify-content:space-between;flex-wrap:wrap;color:var(--muted);padding:18px 8px;font-size:14px}
.guest-next a{color:var(--ink);min-height:44px}
@media(max-width:680px){
 .guest-round{display:block;padding:22px 20px}
 .guest-round picture{position:absolute;right:2%;top:3px;width:min(27%,105px);z-index:-1}
 .guest-copy h2{margin-top:40px;font-size:clamp(23px,6.4vw,34px)}
 .guest-tag{min-height:36px;font-size:14px}
 .guest-copy p{font-size:15px}
 .guest-copy .btn{margin-top:22px;width:100%;min-width:0}
 .guest-copy small,.guest-next{font-size:13px;text-align:center}
 .guest-next{justify-content:center;gap:2px}
}
.ranking{padding:6px var(--pad)}
.section-head .rank-count{display:flex;align-items:center;gap:6px;font-size:12px;letter-spacing:.06em;font-weight:600}
.rank-count svg{color:var(--accent)}
.ranking .record{display:grid;grid-template-columns:3ch auto 9ch 1fr 8em}
.ranking .standing{font-weight:550;font-variant-numeric:tabular-nums}
.ranking .record:first-child .standing{color:var(--accent)}
.ranking strong{font-size:18px}
.ranking em{font-size:.72em}
.leader-bar{margin-inline:3%;background:var(--line);height:6px;border-radius:10px}
.leader-bar i{display:block;background:linear-gradient(to right,color-mix(in srgb,var(--accent) 60%,var(--panel)),var(--accent));height:100%;border-radius:inherit;animation:fill-bar .35s var(--ease);transform-origin:left}
@media(hover:hover){
 .collectible:hover{box-shadow:var(--sheet-edge),inset 0 0 0 1px color-mix(in srgb,var(--tint) 43%,transparent)}
 .linked button:hover{background:#8cfa75}
 .agenda:hover strong,.captain:hover,.captain:hover svg{color:var(--accent)}
}
@media(hover:hover) and (prefers-reduced-motion:no-preference){
 .collectible:is(:hover,:focus-visible) .preview-card{transform:translateY(-4px) scale(1.025)}
 .inspect-amount svg,.agenda svg,.linked button svg,.stacked:before,.stacked:after,.mint{transition:transform .28s var(--ease)}
 .collectible:hover .stacked:before{transform:rotate(-9deg) translateX(-5%)}
 .collectible:hover .stacked:after{transform:rotate(-4.5deg) translateX(-2.5%)}
 .inspect-amount:enabled:hover svg,.agenda:hover svg{transform:translateX(3px)}
 .funds-top:has(.inspect-amount:enabled:hover) .mint{transform:translateY(-3px) rotate(3deg)}
 .linked button:hover svg{transform:scale(1.15)}
}
@media(max-width:980px){
 .collectible .between{font-size:12px;gap:2px}
}
@media(max-width:760px){
 .funds,.claim{--footer:66px;--gutter:17px}
 .funds{--footer:51px}
 .funds[data-size=base] .mint{width:34%;right:0}
 .funds:is([data-size=md],[data-size=lg]) .mint{width:22%;right:-2%}
 .inspect-amount:enabled:active,.privacy:active{background:#00190412}
 .claim .inspect-amount:enabled:active,.agenda:active,.collectible:active,.vault-passes .record:active{background-color:var(--quiet)}
 .agenda,.claim .inspect-amount,.linked button,.captain,.dial,.collectible{touch-action:manipulation}
 .agenda{border-radius:10px}
 .agenda>span{display:block;line-height:1.45}
 .payline .btn{font-size:14px}
 .wallet-line .address{font-variant-numeric:tabular-nums}
 .collection{grid-template-columns:repeat(6,minmax(0,1fr));gap:10px}
 .collectible{grid-column:span 2;border-radius:18px;padding:13px 8px}
 .collectible:nth-child(4){grid-column-start:2;grid-column-end:4}
 .preview-card{width:85%;margin:0 auto 11px}
 .preview-card .pass b{font-size:clamp(10px,10cqw,13px)}
 .preview-card .pass-5 b{font-size:10.3cqw}
 .collectible .between{justify-content:center}
 .collectible svg{display:none}
 .linked{grid-template-columns:1fr .85fr 1.18fr;gap:0;padding:10px;font-size:clamp(12px,3.3vw,14px);text-align:center}
 .linked b{justify-content:center;font-size:clamp(17px,4.8vw,23px);font-variant-numeric:tabular-nums}
 .linked>div+div{padding-left:0}
 .linked>div span{justify-content:center;margin-bottom:2px}
 .linked>div svg{display:none}
 .linked button{display:block;grid-column:auto;border-radius:15px;padding:9px 0;min-height:48px}
 .linked button:active{background:#8cfa75}
 .linked button b{font-size:clamp(13px,3.8vw,18px);gap:4px;letter-spacing:.015em}
 .linked button svg{width:15px;height:15px}
 .ranking .record{grid-template-columns:3ch auto 1fr auto;gap:3px 10px;padding:12px 0}
 .ranking :is(.standing,.portrait,strong){grid-row:span 2}
 .ranking strong{font-size:16px;grid-column:4}
 .leader-bar{grid-area:2 / 3;margin:0 10% 3px 0;height:4px}
 .ranking strong{font-variant-numeric:tabular-nums}
 .ranking .standing{letter-spacing:-.02em}
 .ranking .record:first-child .portrait{box-shadow:0 0 0 2px var(--panel),0 0 0 3px var(--accent)}
 .vault-passes .record{padding-block:13px}
}
@media(max-width:369px){
 .captain,.ranking .record{column-gap:7px}
 .captain img,.ranking .portrait{width:34px;height:34px}
 .squad-funds .between{font-size:12px}
 .collection{gap:7px}
 .collectible{padding:10px 5px}
 .ranking strong{font-size:14px}
 .linked{padding-inline:6px;font-size:12px}
 .linked button{font-size:11.5px}
}
@media(max-width:760px) and (max-height:740px){
 .funds,.claim{--footer:60px;--gutter:12px}
 .funds{--footer:45px}
 .payline{padding-block:7px}
 .squad-funds{gap:12px;padding-block:12px}
 .ranking .record{padding-block:8px}
 .squad+.section-head{margin-block:14px 10px}
}
`;var P=document.createElement("style");P.textContent=V;document.head.append(P);var I=a=>a.canClaim?e("核对领取","Review claim"):a.lockedRemainingRaw!=="0"?e("待解锁","Vesting"):e("已领取","Claimed");function Q(a){let n=o.certificates.length>0,t=a?y(a.roundId)+" · "+e("领取在途","Claim pending"):e("暂无可领取的凭证","No claim available"),i=a?e("钱包实收待核验，请勿重复申请。","Wallet receipt unverified. Do not submit again."):n?v()?e("点金库详情查看每轮凭证。","See each pass in Vault details."):e("查看下方凭证，了解每轮的状态。","Check your passes below for each round’s status."):e("参与冲关后，在这里查看本金和奖金。","Track your stake and rewards here after joining a quest.");return`<section class="panel vault-message">${r(a?"clock":"receipt",28)}
    <h2>${t}</h2><p>${i}</p>
    ${a?`<button class="btn" data-action="details" data-ticket="${a.ticketAddress}">${e("查看凭证","View pass")}${r("chevronRight",16)}</button>`:`<a class="btn" href="#/round">${e("查看冲关","View quest")}${r("chevronRight",16)}</a>`}</section>`}function K(){let a=S(),n=m($()),{summaryByTier:t}=k(),i=h.reduce((c,u)=>c+t[u].owned,0),s=a&&a.totalRewardRaw!=="0",d=s&&z(a),p=s?e("奖金分 14 天解锁","14-day vesting"):a?.roundState==="FAILED_PERMANENT"?e("未通关 · 退回部分本金","Failed · Partial refund"):a?.roundState==="TECHNICAL_ABORTED"?e("技术中止 · 退回本金","Aborted · Principal refund"):e("通关 · 无奖金","Passed · No reward");return`<div class="page-head"><h1>${e("我的金库","My vault")}</h1>
    <button class="btn" data-action="records" aria-haspopup="dialog">${r("history")}${e("资产记录","Records")}</button></div>
    ${o.vaultExample?`<p class="vault-sample">${v()?e("独立金库样本，轮次与战报无关。","Vault sample · separate from past rounds."):e("独立金库样本，轮次与往期战报无关。","Standalone vault example. Rounds are separate from past reports.")}</p>`:""}
    <div class="dashboard vault">
      <section class="panel funds" data-size="${Y(n.whole)}">
        <div class="funds-top">
          <div class="between"><h2>${e("可用余额","Available balance")}</h2>
            <button data-action="privacy" class="privacy" aria-label="${e("隐藏余额","Hide balances")}" aria-pressed="false">${r("eye",20)}</button></div>
          <picture><source type="image/avif" srcset="foil/mint.avif"><img class="mint" src="./foil/mint.webp" alt="" width="348" height="395"></picture>
          <button class="amount inspect-amount" data-action="precision" data-key="funds" aria-haspopup="dialog">
            <span class="funds-figure"><span class="balance-number" data-private></span> <em>A9</em>${r("chevronRight",16)}</span>
            <span class="valuation"><span data-private></span><span>${e("模拟估值","Demo estimate")}</span></span>
          </button>
        </div>
        <div class="between wallet-line"><b>${r("wallet",18)}<span data-private>${m(j()).text}</span> GRAM</b><span class="address" data-private>${o.user.shortAddress}</span></div>
      </section>
      ${!a||a.pending?Q(a):`<section class="panel claim vesting" data-ticket="${a.ticketAddress}">
        <div class="vesting-top">
          <div><h2>${o.certificates.length>1?e("本凭证可领","Claimable on this pass"):e("当前可领","Claimable now")}</h2>
          <button class="amount inspect-amount reward-amount" data-action="precision" data-key="rewards" aria-live="off" aria-haspopup="dialog"><span class="reward-number" data-private></span> <em>A9</em>${r("chevronRight",16)}</button>
          <span class="claim-caption">${y(a.roundId)} · ${p}</span></div>
          ${s?`<button class="dial" data-action="vesting" aria-haspopup="dialog" aria-label="${e("奖金解锁进度","Rewards unlocked")} · ${d.text}">
            <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="41"/><circle cx="50" cy="50" r="41" pathLength="100" stroke-dasharray="${d.pct} 100"/></svg>
            <b>${d.text}</b><span>${e("奖金解锁","Vested")}</span>
          </button>`:""}
        </div>
        <div class="between payline">
          ${s?`<button class="agenda" data-action="vesting" aria-haspopup="dialog">
            <strong>${e("解锁计划","Release schedule")}${r("chevronRight",15)}</strong>
            <span>${e("待解锁","Locked")} <span data-private></span> A9</span>
          </button>`:`<button class="agenda" data-action="details" aria-haspopup="dialog"><strong>${e("查看凭证","View pass")}${r("chevronRight",15)}</strong></button>`}
          <button data-action="claim" aria-haspopup="dialog" class="btn primary" ${a.canClaim?"":"disabled"}><span>${I(a)}</span> ${r("upRight",17)}</button></div>
      </section>`}
    </div>
    ${v()?A("vault-info","cards",e("金库详情","Vault details"),e(`冲关卡 ${i} 张 · 凭证 ${o.certificates.length} 份`,`Cards · ${i}    Passes · ${o.certificates.length}`)):N(t,i,!1)}`}function Z(){let{summaryByTier:a}=k(),n=h.reduce((t,i)=>t+a[i].owned,0);M(e("金库详情","Vault details"),`<div class="vault-info">${N(a,n,!0)}</div>`)}function N(a,n,t){return`<div class="section-head"><h2>${e("我的冲关卡","My cards")} <span class="figures">${n}</span></h2>
      <a href="#/market?tab=fusion" class="btn">${r("layers",18)}${e("合成","Fusion")}</a></div>
    <div class="collection">${h.map(i=>{let s=a[i];return`<button class="panel collectible" data-action="card" aria-haspopup="dialog" data-tier="${i}">
        <span class="preview-card ${s.owned>1?"stacked":s.owned?"":"dim"}">${E(i)}</span>
        <span class="between"><b>${s.owned?e("持有 × ","Owned × ")+s.owned:e("未持有","Unowned")}</b>${r("upRight",16)}</span></button>`}).join("")}</div>
    <div class="section-head"><h2>${e("冲关凭证","Quest passes")}</h2><span>${e("锁仓本金","Original stake")}</span></div>
    <div class="panel vault-passes">${L(t)}</div>`}function X(a){let n=Number(a.get("from")),t=a.get("ref")===o.user.referralCode;return`<div class="page-head"><div class="title">
      <a href="#/round" class="circle" aria-label="${e("返回冲关","Back to Quest")}">${r("arrowLeft")}</a>
      <h1>${e("好友挑战","Friend challenge")}</h1></div></div>
    <section class="panel quest-art guest-round">
      <picture><source type="image/avif" srcset="foil/crest.avif"><img src="foil/crest.webp" alt="" width="420" height="455"></picture>
      <div class="guest-copy">
        <div class="guest-tag">${t&&T(n)?b(n,36):r("flag",20)}
          ${t?e("好友邀你试一轮","A friend invited you to play"):e("访客体验","Guest preview")}</div>
        <h2>${e("最后一格，能过吗？","Will the last hour save the round?")}</h2>
        <p>${e("12 格亮满 8 格就通关。已经亮了 7 格，还剩最后一小时。","You need 8 of 12 hits to pass. You have 7 and just one hour left.")}</p>
        <button class="btn primary" data-action="practice" aria-haspopup="dialog">${e("30 秒试玩","Try in 30 sec")}${r("arrowRight",18)}</button>
        <small>${e("无需钱包 · 不花钱 · 不发奖","No wallet, charges or prizes")}</small>
      </div>
    </section>
    <div class="guest-next"><span>${e("演示邀请，不会自动加入战队。","Demo invite. You won’t join a squad automatically.")}</span>
      <a class="inline" href="#/round">${e("先逛逛冲关","Explore Quest")}${r("chevronRight",17)}</a></div>`}function ee(){let a=new URLSearchParams(location.search),n=new URLSearchParams(location.hash.split("?")[1]);if(a.has("ref")||n.has("ref"))return X(n.has("ref")?n:a);let t=o.team,i=100*t.teamStakedTon/t.teamStakedTarget;return`<div class="page-head"><div class="title"><a href="#/round" class="circle" aria-label="${e("返回","Back")}">${r("arrowLeft")}</a><h1>${e("我的战队","My squad")}</h1></div>
    <button class="btn primary" data-action="invite" aria-haspopup="dialog">${r("plus",18)}${e("邀请好友","Invite")}</button></div>
    <div class="dashboard squad">
      <section class="panel squad-funds">
        <button class="captain" data-action="avatars" aria-haspopup="dialog" aria-label="${e("更换头像","Choose avatar")}">${b(void 0,40)}<span>${e(t.name,"A9 Quest Squad")}</span>${r("edit",15)}</button>
        <picture><source type="image/avif" srcset="foil/crest.avif"><img src="foil/crest.webp" alt="" class="crest" width="420" height="455"></picture>
        <div><span class="dim-label">${e("战队锁仓","Squad stake")} <b>${i.toFixed(1)}%</b></span><strong class="amount">${x(t.teamStakedTon)} <em>A9</em></strong></div>
        <div class="meter" role="meter" aria-label="${e("战队锁仓目标","Squad stake goal")}" aria-valuemin="0" aria-valuemax="${t.teamStakedTarget}" aria-valuenow="${t.teamStakedTon}"><i style="--progress:${Math.min(100,i)}%"></i></div>
        <div class="between"><span>${e("目标","Goal")} ${x(t.teamStakedTarget)} A9</span><b>Lv. ${t.level} · ${e("队长","Captain")}</b></div>
      </section>
      <section class="panel linked">
        <div><span>${r("team",18)}${e("成员 / 上限","Members / cap")}</span><b>${t.membersActive}<small>/${t.membersTotal}</small></b></div>
        <div><span>${r("link",18)}${e("直接邀请","Invited")}</span><b>${t.directInvites}</b></div>
        <button data-action="copy" aria-label="${e("复制邀请码","Copy invite code")} ${o.user.referralCode}">
          ${e("复制邀请码","Copy invite code")}<b>${o.user.referralCode}${r("copy",15)}</b>
        </button>
      </section>
    </div>
    <div class="section-head"><h2>${e("锁仓排行","Top members")}</h2><span class="rank-count">${r("trophy",16)}TOP ${t.topMembers.length}</span></div>
    <div class="panel ranking">${t.topMembers.map((s,d)=>`<div class="record"><span class="standing">${s.rank}</span>${b([3,2,11][d],38)}<b>${s.addr}</b>
      <div class="leader-bar" aria-hidden="true"><i style="width:${Math.round(s.ton*100/t.topMembers[0].ton)}%"></i></div>
      <strong>${x(s.ton)} <em>A9</em></strong></div>`).join("")}</div>`}var Y=a=>a.length>11?"xl":a.length>9?"lg":a.length>7?"md":a.length>5?"sm":"base";function ae(){let a=document.querySelector(".balance-number");if(!a)return;let n=a.closest("button"),t=n.querySelector(".valuation [data-private]");if(n.disabled=!!o.masked,o.masked){a.textContent="••••••",t.textContent="••••••",n.removeAttribute("aria-label");return}let i=$(),s=m(i);a.innerHTML=(s.prefix?"<small>"+s.prefix+"</small>":"")+s.whole+(s.fraction?'<span class="fraction">.'+s.fraction+"</span>":""),t.textContent=R()??e("暂无报价","No quote"),n.setAttribute("aria-label",e("查看精确余额","Exact balance")+" · "+w(i)+" A9 · "+e("模拟估值","Demo estimate")+" "+t.textContent)}function O(a,n,t){let i=a.parentElement;if(i.disabled!==!!o.masked&&(i.disabled=!!o.masked),o.masked){if(!a.firstElementChild&&a.textContent==="••••••")return;a.textContent="••••••",i.removeAttribute("aria-label"),i.removeAttribute("data-size");return}let s=e("查看可领明细","View claim breakdown")+" · "+w(n)+" A9";if(i.getAttribute("aria-label")===s)return;i.setAttribute("aria-label",s);let{whole:d,fraction:p,prefix:c}=m(n),u=a.lastElementChild?.childElementCount!==p.length||a.querySelector(".whole")?.childElementCount!==d.length;u&&(a.innerHTML='<small></small><span class="whole">'+"<i></i>".repeat(d.length)+'</span><span class="fraction">.'+"<i></i>".repeat(p.length)+"</span>");let g=a.firstElementChild;g.textContent!==c&&(g.textContent=c);let f=Y(d);i.dataset.size!==f&&(i.dataset.size=f);let q=(l,C,D=0)=>{l.textContent!==C&&(l.textContent=C,!u&&t&&l.animate([{transform:"translateY(.25em)",opacity:.38},{transform:"translateY(-.025em)",opacity:1,offset:.72},{transform:"translateY(0)",opacity:1}],{duration:285,delay:D,fill:"backwards",easing:"cubic-bezier(.18,.67,.32,1)"}))},B=g.nextElementSibling.children;for(let l=0;l<d.length;l++)q(B[l],d[l]);let F=a.lastElementChild.children;for(let l=0;l<p.length;l++)q(F[l],p[l],l*7)}function te(a,n,t){if(!n||n.pending||n.ticketAddress!==a.dataset.ticket)return;let i=a.querySelector(".reward-number");O(i,n.claimableTotalRaw,t);let s=a.querySelector(".payline [data-private]");if(s&&!o.masked){let f=m(n.lockedRemainingRaw).text;s.textContent!==f&&(s.textContent=f)}let{pct:d,text:p}=z(n),c=a.querySelector(".dial"),u=c?.querySelector("b");u&&u.textContent!==p&&(u.textContent=p,c.querySelector("circle+circle").setAttribute("stroke-dasharray",d+" 100"),c.setAttribute("aria-label",e("奖金解锁进度","Rewards unlocked")+" · "+p));let g=a.querySelector("[data-action=claim]");g.disabled===n.canClaim&&(g.disabled=!n.canClaim,g.querySelector("span").textContent=I(n))}export{Z as openVaultInfo,ae as paintFunds,te as refreshReward,ee as team,K as vault};
