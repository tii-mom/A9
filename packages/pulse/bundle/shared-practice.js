import{L as e,P as l,f as d,ga as s,la as p,oa as u,z as n}from"./shared-chunk.js";var h=`.practice{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.practice .practice-board{
  padding:var(--inset);border-radius:21px;box-shadow:inset 0 0 0 1px var(--rim);
  background:radial-gradient(ellipse 72% 105% at 100% 0,color-mix(in srgb,var(--accent) 20%,transparent),transparent),var(--well)
}
.practice-board .between{flex-wrap:wrap;gap:6px;font-size:13px;font-weight:500}
.practice-board .between span:last-child{display:inline-flex;align-items:center;gap:5px;color:var(--accent)}
.practice-score{font-size:17px;line-height:1.15;margin:10px 0}
.practice-score strong{font-size:40px;font-weight:550;letter-spacing:-.04em;color:var(--accent)}
.practice-hours{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:clamp(3px,.9vw,6px)}
.practice-hours i{
  display:grid;place-items:center;color:var(--muted);background:var(--tile);font-style:normal;
  height:clamp(32px,9vw,44px);border-radius:5px;font-size:17px;font-weight:600
}
.practice-hours svg{max-width:100%}
.practice-hours .hit{background:var(--green);color:#07150b}
.practice-hours .unknown{background:var(--limebg);color:var(--accent);border:1px dashed currentColor}
.practice p{font-size:14px;line-height:1.55;color:var(--muted);text-wrap:pretty;margin-top:9px}
.practice-board p b{white-space:nowrap;color:var(--ink);font-weight:500}
.practice .practice-skip{
  display:flex;align-items:center;justify-content:center;gap:4px;min-height:44px;
  margin:6px auto -8px;font-size:14px;color:var(--muted)
}
.practice-refunds{margin:8px 0 12px;font-size:14px}
.practice-refunds div{display:flex;justify-content:space-between;align-items:baseline;gap:9px;padding:6px 0;border-bottom:1px solid var(--rim)}
.practice-refunds dd{margin:0;white-space:nowrap;font-weight:550;color:var(--risk)}
.practice-refunds div:first-child dd,.practice-refunds div:last-child dd{color:var(--ink)}
.practice .practice-note{font-size:13px;text-align:center}
.practice textarea{
  display:block;width:100%;margin-top:8px;border:1px solid var(--edge);border-radius:10px;
  padding:9px;background:var(--well);font:inherit;font-size:16px;color:var(--ink)
}
@media (max-width:359px){
  .practice-board .between,.practice-board p{font-size:12px}
  .practice-refunds,.practice p{font-size:13px}
  .practice h3{font-size:16px}
}
@media(prefers-reduced-motion:no-preference){
  [data-practice-result] .practice-hours i:last-child{animation:practice-hit .42s var(--ease) both}
}
@keyframes practice-hit{from{opacity:.48;transform:rotateY(90deg)}}
`;var f=document.createElement("style");f.textContent=h;document.head.append(f);var c=u.find(t=>t.roundId===1);function g(t){let a=c.candles.map((r,m)=>!t&&m===c.candles.length-1?'<i class="unknown">?</i>':r.qualified?`<i class="hit">${n("check",15)}</i>`:`<i>${n("minus",13)}</i>`),i=t?c.candles:c.candles.slice(0,-1),o=i.filter(r=>r.qualified).length;return`<div class="practice-board">
    <div class="between">
      <span>${l(c.roundId)} · ${e("模拟回放","Practice replay")}</span>
      <span>${n("timer",16)} ${e("约 30 秒","~30 sec")}</span>
    </div>
    <div class="practice-score"><strong>${o}</strong> / ${i.length} ${e("小时达标","hours on target")}</div>
    <div class="practice-hours" aria-hidden="true">${a.join("")}</div>
    <p>${t?`${e("最后一小时均价","Last hourly average")} <b>${d(c.candles.at(-1).twapPriceUsdE8)}</b><br>
        ${e("目标价","Target")} <b>${d(c.targetPriceUsdE8)}</b>`:e("每格代表 1 小时。均价达到目标就亮一格，12 格中亮满 8 格就通关。","Each tile lights up if the hourly average reaches the target. Light up 8 of 12 to pass.")}</p>
  </div>`}function x(t=""){p(e("猜最后一格","Guess the last hour"),`
    <section class="practice">
      ${g(!1)}
      <h3>${e("只差一格，这轮能过吗？","One more hit needed. Will this round pass?")}</h3>
      <p>${e("无需钱包，不扣钱，不发奖。","No wallet needed. No charges or prizes.")}</p>
      <div class="pair">
        <button class="btn primary" data-practice="pass">${e("能过","Pass")}</button>
        <button class="btn" data-practice="miss">${e("不能","Miss")}</button>
      </div>
      <button class="practice-skip" data-practice="skip">${e("直接看结果","Show the result")} ${n("chevronRight",16)}</button>
    </section>`,t);for(let a of s.querySelectorAll("[data-practice]"))a.onclick=()=>v(a.dataset.practice,t)}function v(t,a){let i=t==="pass"?e("猜对了，刚好通关！","Correct! Just enough to pass"):t==="miss"?e("没猜中，最后一格达标了","The last hour saved the round"):e("最后一格达标，通关！","The last hour made it a pass");p(i,`
    <section class="practice" data-practice-result>
      ${g(!0)}
      <h3>${e("假设锁入 100 A9，本金能退多少？","How much of a 100 A9 stake comes back?")}</h3>
      <dl class="practice-refunds">
        <div><dt>${e("通关 · 至少 8 格","Pass · 8 or more hits")}</dt><dd>100 A9</dd></div>
        <div><dt>${e("未通关 · 开轮未满 6 小时入账","Miss · credited before hour 6")}</dt><dd>95 A9</dd></div>
        <div><dt>${e("未通关 · 满 6 小时起入账","Miss · credited from hour 6")}</dt><dd>90 A9</dd></div>
        <div><dt>${e("锁仓期提前解押","Early exit during staking")}</dt><dd>85 A9</dd></div>
        <div><dt>${e("技术中止 · 有效本金","Technical abort · eligible stake")}</dt><dd>100 A9</dd></div>
      </dl>
      <p>${e("通关后可申请领回全部本金和 20% 的个人奖金。其余奖金分 14 天逐秒解锁。奖金取决于预算和锁仓占比。","On a pass, claim your stake and 20% of your reward at settlement. The rest unlocks every second for 14 days. Rewards depend on the budget and your share of the stake.")}</p>
      <p>${e("锁仓后卡不退，网络费另付 GRAM。技术中止时，卡和费用请查记录。","Staking uses up cards. Network fees cost extra in GRAM. Check the records for cards and fees after an abort.")}</p>
      <div class="pair">
        <button class="btn" data-practice="again">${e("再猜一次","Try again")}</button>
        <button class="btn primary" data-practice="copy">${n("copy",17)} ${e("复制练习链接","Copy link")}</button>
      </div>
      <p class="practice-note" role="status">${e("本机演示 · 不涉及真实资产或奖励","Local demo · No real funds or rewards")}</p>
    </section>`,a),s.querySelector('[data-practice="again"]').onclick=()=>x(a),s.querySelector('[data-practice="copy"]').onclick=w}async function w(t){let a=t.currentTarget.closest(".practice"),i=a.querySelector(".practice-note"),o=new URL("/",location.origin);o.searchParams.set("lang",e("zh","en")),o.hash="/round?panel=practice";try{await navigator.clipboard.writeText(o.href),i.textContent=e("已复制本机练习链接，不含个人资料。","Local practice link copied. No personal data included.")}catch{if(!s.open||!a.isConnected)return;let r=a.querySelector("textarea")||document.createElement("textarea");r.readOnly=!0,r.setAttribute("aria-label",e("本机练习链接","Local practice link")),r.value=o.href,i.textContent=e("请手动复制本机练习链接。","Select and copy the local practice link."),a.append(r),r.focus(),r.select()}}export{x as openPractice};
