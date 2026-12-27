// Read-only v17.5 illustrated edition. No demo exporter or runtime data dependencies.
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {cardFace,icon as inlineIcon} from '../js/primitives.js'
import {iconLinks} from '../reader.mjs'
import {a9Display,a9Markup} from '../js/money.js'
import {model} from './math.mjs'
import {illustratedDisclosures} from '../c-docs.mjs'

// The reader sheet supplies the shared stroke. Keep each icon's own weight.
const icon=(key,size)=>inlineIcon(key,size).replace(' fill="none" stroke="currentColor"','').replace(' stroke-linecap="round" stroke-linejoin="round"','')
const {passes,path,fmt,unit,budget}=model()
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
const variants=['','en','light','en-light']
const directory=v=>'greenpaper/'+(v?v+'/':'')
const script='greenpaper/reader.js'
const csv='greenpaper/steps.csv'
export const illustratedStyle=read('style.css')
export const illustratedAssets=Object.freeze([...variants.map(v=>directory(v)+'index.html'),script,csv])
const usd=p=>'$'+fmt(p,8), ks=[130,150,200]
export async function addIllustratedPaper(files, transform){
 const reader="'use strict';\nconst model="+model.toString()+';\n'+a9Display.toString()+'\n'+a9Markup.toString()+'\n'+read('ui.js')
 const {code:source}=await transform(reader,{format:'iife',minify:true,charset:'utf8',target:'es2022'})
 const integrity='sha256-'+createHash('sha256').update(source).digest('base64')
 files.set(script,source)
 files.set(csv,['fixed,factor_pct,step,base_E8,target_E8',...[false,true].flatMap(f=>
   ks.flatMap(k=>path(k,f).map(r=>[+f,k,...r].join(','))))].join('\n'))
 for(const v of variants)files.set(directory(v)+'index.html',render(v,integrity))
}

// A time-weighted average with two equal intervals. Both labels and the
// stepped line describe the same example, even when animation is disabled.
function hourExample(t){
 const label=t('前 30 分钟 8 美分，后 30 分钟 10 美分。整小时平均 9 美分，低于 10 美分的目标。','30 minutes at 8¢ and 30 at 10¢ average 9¢, below the 10¢ target.')
 return `<svg class="story-graphic hour-example" viewBox="0 0 340 138" role="img" aria-label="${label}">
 <rect width="340" height="138" rx="18" fill="var(--pad)"/>
 <g font-size="14" text-anchor="middle" fill="var(--ink)">
   <text x="73" y="119">${t('前 30 分钟','First 30 min')}</text>
   <text x="187" y="119">${t('后 30 分钟','Last 30 min')}</text>
   <text x="326" y="33" text-anchor="end" fill="var(--lime)">${t('目标 10','Goal 10¢')}</text>
   <text x="326" y="64" text-anchor="end" fill="var(--risk)">${t('均价 9','Mean 9¢')}</text>
   <text x="73" y="81" fill="var(--sky)">${t('8 美分','8¢')}</text>
 </g>
 <path d="M16 28 H244 M130 16 V96" fill="none" stroke="var(--ink)" opacity=".6" stroke-dasharray="2 4"/>
 <path class="segment" style="--i:0" d="M16 90 H130 V28 H244 V96 H16Z" fill="var(--sky)" opacity=".1"/>
 <path class="trace" pathLength="1" d="M16 90 H130 V28 H244" stroke="var(--sky)" stroke-linejoin="round" stroke-linecap="round" stroke-width="2.5" fill="none"/>
 <path d="M16 59 H244" stroke="var(--risk)" stroke-width="1.5" stroke-dasharray="4 4"/>
 <circle class="pulse-dot" cx="244" cy="59" r="4" fill="var(--risk)"/>
 </svg>`
}

// Numeric labels next to the bars remain readable without colour or SVG.
function shareBar(value,total,kind){
 const refund=kind==='refund'
 const height=refund?6:10
 const x=+(144*value/total).toFixed(2)
 const left=kind==='burn'?'var(--risk)':'var(--lime)'
 const right=refund?'var(--risk)':'var(--sky)'
 return `<svg aria-hidden="true" class="story-graphic ${refund?'refund':'budget'}-bar" viewBox="0 0 144 ${height}">
 <rect class="segment" style="--i:0" width="${x}" height="${height}" rx="2" fill="${left}"/>
 ${x<144?`<rect class="segment" style="--i:1" x="${x}" width="${+(144-x).toFixed(2)}" height="${height}" rx="2" fill="${right}"/>`:''}</svg>`
}

function render(view,integrity){
 const en=view.startsWith('en'),light=view.endsWith('light'),t=(a,b)=>en?b:a
 const variant=(e,l)=>e?l?'en-light':'en':l?'light':''
 const link=(name,e=en,l=light)=>{
   const v=variant(e,l)
   return '/'+name+(v?'/'+v+'/':name==='greenpaper'?'/':'.html')
 }
 const home='/?'+(en?'lang=en&amp;':'')+'theme='+(light?'light':'dark')
 // Adjacent cells and rows implicitly close their predecessors in HTML.
 const table=(header,rows)=>'<table><thead><tr>'+header.map(x=>'<th>'+x).join('')+'</thead><tbody>'+
   rows.map(row=>'<tr>'+row.map(x=>'<td>'+x).join('')).join('')+'</tbody></table>'
 const names=t(['冲关奖励','团队','国库留存'],['Rewards','Team','Treasury'])
 const colors=['#31F92E','#87bcff','#b5a0ff']
 const contracts=[
   [t('A9 发行记录','A9 token'),'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT'],
   [t('轮次与结果','Round results'),'EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J'],
   [t('共同管理钱包','Shared wallet'),'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv'],
 ]
 const digest='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05'
 const execution='a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f'
 const external=(url,label)=>'<a target="_blank" rel="noopener noreferrer" href="'+url+'">'+label+' '+icon('upRight',15)+'</a>'
 const cards=[1,2,3,4,5].map(n=>cardFace('T'+n,10n**BigInt(n+1)*unit))
 const chapters=t(['A9 怎么分','怎样算过关','奖金怎么算','什么时候能领','试算目标价','本金会少多少','查公开记录'],['A9 allocation','How to pass','Your share','When to claim','Test a target','What you can lose','Public records'])
 const ids=['token-data','bp-gates','rules','claim-guide','price','entry-guide','verification']
 const section=i=>'</section><section id="'+ids[i]+'"><a class="back" href="#paper-toc">↑ '+t('目录','Index')+'</a><small>0'+(i+1)+' / 07</small><h2 id="'+ids[i]+'-title">'+chapters[i]+'</h2>'
 const paths=ks.map(k=>path(k))
 const num=k=>(k/100).toFixed(2)+'×'
 const userBase=budget(7000000000n*unit,0,0n), teamBase=budget(1200000000n*unit,0,0n)
 const fields=t(['本轮奖金预算','大家锁的 A9','其中我锁的 A9'],['Bonus budget','Total A9 locked','My A9 in that total'])
 const description=t('A9 绿皮书。图解 12 小时里至少 8 小时达标的规则，试算奖金、14 天解锁和可能损失的本金。','A9 Greenpaper. See how 8 of 12 hours qualify, try the 14-day reward calculator and check what you could lose.')
 const html=`<!doctype html><html lang="${t('zh-CN','en')}" class="${light?'light':''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>A9 · ${t('绿皮书','Greenpaper')}</title><meta name="description" content="${description}">${iconLinks}<style>${illustratedStyle}</style><noscript><style>.interactive{display:none}</style></noscript></head><body>
<header><nav><a href="${home}"><img src="/mark.svg" width="34" height="34" alt="A9">A9</a>
<span id="chapter" aria-hidden="true"></span><a href="#paper-toc">${t('目录','Index')}</a>
<a class="switch" href="${link('greenpaper',!en)}">${t('English','中文')}</a>
<a class="switch" href="${link('greenpaper',en,!light)}">${light?t('深色','Dark'):t('浅色','Light')}</a>
</nav><div id="progress" aria-hidden="true"></div></header>
<main id="paper-main"><section class="hero" id="token-data">
<div class="intro"><small>A9 / ${t('图解绿皮书','GREENPAPER')}</small>
<h1 id="token-data-title"><span id="english-title"></span>${t('<b>70 亿 A9</b><br>怎么分？','<b>7 billion A9</b><br>How it works')}</h1>
<p>${t('<strong>A9 共发行 100 亿枚，不再增发。</strong>其中 70 亿枚分多轮发放。过关后，按各自锁住的 A9 占比分奖金。','<strong>10 billion A9 issued. No more can be made.</strong> 7 billion are set aside for rewards. Pass a round to share its bonus in proportion to your stake.')}</p>
<div class="story">${[[24,t('小时','h'),t('锁仓期','Lock window')],[12,t('小时','h'),t('看均价','Price check')],[14,t('天','d'),t('奖金解锁','Unlock')]].map(([v,u,label])=>'<div><b>'+v+'<em>'+u+'</em></b>'+label+'</div>').join('')}</div>
<p class="risk">${t('没过关没奖金，每笔本金按入账时间扣 5% 或 10%。提前退出扣 15%。','A miss pays no bonus. Each deposit loses 5% or 10% based on when it arrived. Early exit costs 15%.')}</p>
<div class="row"><a class="cta" href="#bp-gates">${t('怎样过关','How to pass')} ↓</a><a class="cta" href="#price">${t('试算目标价','Try a target')}</a></div></div>
<div id="model">
<div class="orbit"><picture><source srcset="/foil/mint.avif" type="image/avif"><img fetchpriority="high" src="/foil/mint.webp" alt=""></picture>
<div class="allocation" aria-live="polite"><b id="pct">70%</b><span id="pool">${names[0]}</span></div></div>
<div class="legend-list">
${[70,12,18].map((n,i)=>`<button class="legend" data-pct="${n}" data-name="${names[i]}"><i style="background:${colors[i]}"></i>${names[i]} · ${n}%<span>${(n*100000000).toLocaleString('en-US')} A9</span></button>`).join('')}
<p>${t('初始分配，余额会变。','Initial shares. Balances change.')}</p>
</div></div></section>
<div class="book"><aside id="paper-toc"><small>${t('章节目录','CONTENTS')}</small><div class="grid">${chapters.map((x,i)=>'<a href="#'+ids[i]+'"><b>0'+(i+1)+'</b><span>'+x+'</span></a>').join('')}</div></aside>
<article><section id="bp-gates"><a class="back" href="#paper-toc">↑ ${t('目录','Index')}</a><small>02 / 07</small><h2 id="bp-gates-title">${chapters[1]}</h2>
<div id="gate-guide"><p>${t('你锁住的 A9 叫本金，锁住后不能自由转出。','The A9 you lock is your stake. You cannot move it freely while locked.')}</p>
<div class="track"><div><b>24 ${t('小时','hours')}</b>${t('开放锁仓','Open for stakes')}</div><div><b>12 ${t('小时','hours')}</b>${t('接着看每小时均价','Then check hourly')}</div></div></div>
<p>${t('每格 1 小时，均价达标就打勾。<b>至少 8 个勾就过关，不用连续。</b>','Each check means an hour met the target on average. <b>Any 8 of 12 hours pass.</b>')}</p>
<div class="compare">${[8,7].map(n=>'<div data-hours="'+n+'"><strong>'+n+' / 12 · '+(passes(n)?t('过关','Pass'):t('没过关','Miss'))+'</strong><div class="cells" aria-hidden="true">'+Array.from({length:12},(_,i)=>'<i style="--i:'+i+'" class="'+([0,1,3,4,6,9,10,11].slice(0,n).includes(i)?'on':'')+'"></i>').join('')+'</div>'+(passes(n)?t('按本金占比分奖金。','Share the bonus by stake.'):t('没奖金。单笔 100 枚少 5 或 10 枚。','No bonus. Lose 5 or 10 A9 on a single deposit of 100.'))+'</div>').join('')}</div>
<h3>${t('碰到目标价就算吗？','Is one touch enough?')}</h3>
${hourExample(t)}
<p>${t('看整小时均价。这里 (8 + 10) ÷ 2 = 9 美分，没达标。','Average both half hours. (8 + 10) ÷ 2 = 9¢, short of 10¢.')}</p>
<details><summary>${t('目标价怎么定？','How is the target set?')}</summary><p>${t('每轮开始时，开轮方提交过去 24 小时的均价和目标价。一个价格持续越久，对均价影响越大。首轮均价为零才用 $0.00116000。以后每轮都要重新提交大于零的均价。目标范围为基准价的 1.30 到 2 倍，下限舍去小数点后第 8 位以后的数字。','The opener submits a fresh 24-hour average and a target. A price that lasts longer counts more. Only a zero first average uses $0.00116000. Later averages must be positive. Targets range from 1.30 times the base, rounded down to 8 decimals, to twice the base.')}</p></details>
${section(2)}
<p>${t('例子里，你的本金占 25%，就分到 25% 的奖金。','In this example, your 25% of the stake earns 25% of the bonus.')}</p>
<div class="split"><strong>${t('一起分','To share')} · 400 A9</strong>
<div><span>${t('你','You')} 25%<b>100 A9</b></span><span>${t('其他人','Others')} 75%<b>300 A9</b></span></div></div>
<h3>${t('最多分总本金的 5 倍','The limit is 5 times the total stake')}</h3>
<p>${t('假设大家锁了 200 A9，本轮预算 1,200 A9。','Here the stake is 200 A9 and the budget is 1,200 A9.')}</p>
<div class="fork">
 <div><strong>${t('通关','Pass')}</strong>${t('分掉 1,000','Pay 1,000')}<br>${t('下轮留 200','Save 200')}${shareBar(1000,1200,'payout')}</div>
 <div><strong>${t('没过关','Miss')}</strong>${t('销毁 600','Burn 600')}<br>${t('下轮留 600','Save 600')}${shareBar(600,1200,'burn')}</div>
</div>
<p>${t('蓝色留给下轮。销毁的 A9 永久消失。','Blue goes to the next round. Burned A9 is gone forever.')}</p>
${table([t('预算','Budget'),t('分掉','Paid'),t('销毁','Burned'),t('留给下轮','Saved')],[['400 · 8/12',400,0,0],['1,200 · 8/12','1,000',0,200],['1,200 · 7/12',0,600,600]])}
<div class="base-example">
<h3>${t('假设资金到齐，首轮能用多少？','Round one if fully funded')}</h3>
<p>${t('用户奖励','User rewards')} <b>${a9Markup(userBase)} A9</b> · ${t('团队','Team')} <b>${a9Markup(teamBase)} A9</b></p>
<details><summary>${t('查看精确数量','View exact amounts')}</summary>
<p>${t('用户奖励','User rewards')} · ${a9Display(userBase).exact}<br>${t('团队','Team')} · ${a9Display(teamBase).exact}</p></details>
</div>
<p>${t('共 <b>2,435</b> 份基础预算。有人锁仓并正常结算就用一份，过不过关都算。','There are <b>2,435</b> base budgets. Every normally settled round with an active stake uses one, pass or miss.')}</p>
<details><summary>${t('每轮能拿出多少？','How much can each round use?')}</summary>
<p>${t('剩余奖励除以剩余份数，再加上轮留的钱。没有人锁仓或这一轮中止，钱和名额都退回。用完名额后，只能分以前留的钱。第 07 章有完整算法。','Divide the reward balance by the remaining slots, then add last round’s savings. Empty or stopped rounds return the budget and slot. After the last slot only savings remain. See chapter 07 for exact rules.')}</p>
<p>${t('没过关，预算销毁一半，零头向上取整，其余留给下轮。5 倍是分配上限，没有保底收益。','A miss burns half the budget, rounded up, and saves the rest. The cap is five times the stake. No return is guaranteed.')}</p></details>
${section(3)}
<p>${t('假设本金 100 A9，奖金 200 A9。结算时解锁 20% 的奖金，余下 80% 分 14 天逐秒解锁。','Example with a 100 A9 stake and a 200 A9 bonus. 20% of the bonus unlocks at settlement and 80% over 14 days, second by second.')}</p>
<div class="sum">${t('本金 100','Stake 100')} + ${t('奖金 40','Bonus 40')} <b>= 140 A9</b></div>
<div class="days">${[[0,140],[7,220],[14,300]].map(([day,amount])=>`<div>${t(day?'第 '+day+' 天':'当天','Day '+day)}<b>${amount}</b><i style="--w:${(amount/3).toFixed(2)}%"></i></div>`).join('')}</div>
<details open><summary>${t('没领过时能申请多少？','Available if you have not claimed yet')}</summary>${table([t('天','Day'),t('本金','Stake'),t('已解锁奖金','Bonus'),t('合计','Total')],[[0,100,40,140],[7,100,120,220],[14,100,200,300]])}</details>
<p>${t('若当天领过 140 枚，第 7 天还能申请 <b>220 − 140 = 80 枚</b>。','Took 140 on day zero? On day 7 you can request <b>220 − 140 = 80 A9</b>.')}</p>
<p class="risk">${t('申请后先查钱包。没看到到账，别重复提交。','Check your wallet after a claim. If payment is missing, do not submit again.')}</p>
<div id="scenarios"><h3 id="scenarios-title">${t('本金换成','Change the stake to')} 1,000 A9</h3>
<p>${t('奖金预算 10,000 A9。下表对比不同结果，不能相加。','A 10,000 A9 budget, separate from the stake. Compare outcomes without adding them.')}</p>
${table([t('不同结果','Outcomes'),'A9'],[
   ['paper-shares',t('全体本金','Total locked'),'2,000'],
   ['paper-distributed',t('过关后大家分','Shared on a pass'),'10,000'],
   ['paper-reward-cap',t('我的奖金上限','Personal bonus at cap'),'5,000'],
   ['paper-day0-reward',t('当天可领的奖金','Bonus at settlement'),'1,000'],
   ['paper-vesting',t('其余逐秒解锁','Rest unlocking over time'),'4,000'],
   ['paper-refund',t('没过关，早段退回','Miss · early refund'),'950'],
   ['paper-late-refund',t('没过关，晚段退回','Miss · late refund'),'900'],
   ['paper-burn',t('没过关，晚段扣掉','Late deduction'),'100'],
   ['paper-early-exit',t('提前退出退回','Early exit refund'),'850'],
 ].map(([id,label,value])=>['<span id="'+id+'">'+label+'</span>',value+' A9']))}
</div>
<div class="calculator interactive"><h3><span>${t('自己算一算','Try your own amounts')}</span> · A9</h3><p>${t('拖动时间看能领多少。试算不含网络费，实际能锁多少要看卡面。','Slide to see what unlocks. This example excludes fees. Your cards set how much you can lock.')}</p><div class="box interactive"><div class="grid">${fields.map((x,i)=>'<label>'+x+'<input inputmode="decimal" maxlength="21" value="'+[400,200,100][i]+'"></label>').join('')}</div><p class="row"><select aria-label="${t('结算','Settlement')}" id="hits"><option value="8">8/12 · ${t('通关','Pass')}</option><option value="7">7/12 · ${t('失败','Miss')}</option></select><button id="cap">1,200 A9</button><button id="reset">${t('重置','Reset')}</button></p><div id="flow" aria-live="polite"></div></div><div class="box interactive"><label>${t('能申请多少（含本金，假设没领过）','Available with stake if unclaimed')}<input type="range" id="time" min="0" max="1209600" value="0"></label><div class="ticks">${[0,3,7,14].map(n=>'<button type="button" data-day="'+n+'">'+t(n?'第 '+n+' 天':'当天','Day '+n)+'</button>').join('')}</div><output id="amount"></output></div></div>

${section(4)}
<p>${t('从 $0.00116 到 $1 要涨到原来的 <b>862.07 倍左右</b>。试试每次换起点，或一直用原价。','Reaching $1 from $0.00116 takes about <b>862.07 times</b> the original price. Compare a changing base with a fixed one.')}</p>
<p class="risk">${t('这只是算例。每轮都会重算基准价。价格可能下跌，也可能永远不到 $1。','An example, not a forecast. Each round has a fresh base. Prices can fall and may never reach $1.')}</p>
<div class="box interactive" id="chart">
<div class="assumption"><label for="mode">${t('从哪里开始算？','Where do we start?')}</label><div class="select"><select id="mode"><option value="0">${t('上次的目标价','Previous target')}</option><option value="1">${t('一直用原价','Fixed base')}</option></select></div></div>
<p class="row">${ks.map(k=>'<button data-k="'+k+'">'+num(k)+'</button>').join('')}</p>
<div id="axis">${t('假设目标价','Hypothetical target')} · USD/A9</div>
<output id="point" for="step"></output>
<svg id="plot" viewBox="0 0 480 212" aria-hidden="true"></svg>
<label>${t('拖动看每一步','Choose a step')}<input id="step" type="range" min="0" max="26" value="26"></label></div>
<p>${t('每次把上个目标翻倍，第 10 步才过 $1。若一直用同一个起点，翻倍后每次都是 $0.00232。达到 $1 也不会一次发完奖励。','Double the last target and step 10 crosses $1. Double the same base and each target stays at $0.00232. Reaching $1 does not release the entire pool.')}</p>
<h3>${t('从上个目标起算，需要几步？','Steps from each previous target')}</h3>
${table([t('倍数','Multiplier'),'≥ $0.01','≥ $0.10','≥ $1'],paths.map((r,i)=>[num(ks[i]),...[1000000n,10000000n,100000000n].map(m=>r.find(x=>x[2]>=m)[0])]))}
<h3>${t('跨过 $1 前后','Crossing $1')}</h3>
${table(['USD/A9',t('前一轮','Previous'),t('首次 ≥ $1','First ≥ $1')],paths.map((r,i)=>[num(ks[i]),usd(r.at(-2)[2]),usd(r.at(-1)[2])]))}
<details><summary>${t('查看全部步骤','All steps')} · USD/A9</summary><p>${t('从 $0.00116 开始，每步乘所选倍数。保留 8 位小数，后面的数字直接舍去。','Start at $0.00116. Multiply by the selected factor and drop digits after the eighth decimal place at each step.')}</p>${table(['#',...ks.map(num)],Array.from({length:26},(_,i)=>[i+1,...paths.map(r=>r[i]?fmt(r[i][2],8):'—')]))}
<a href="/greenpaper/steps.csv" download>↓ ${t('下载数据表','Download spreadsheet')} (.csv)</a></details>
${section(5)}<span id="bp-principal-risk"></span><div id="principal-risk">
<div class="levels">${cards.join('')}</div>
<p>${t('每轮限参加一次，选 1–3 张卡。其中最多 1 张新人免费卡。按卡面自备 A9（至少 100 枚），另备 GRAM 付网络费。','Choose 1–3 cards once per round, including at most one free starter card. Bring the amount shown on the cards, at least 100 A9, plus GRAM for fees.')}</p>
<p class="risk">${t('锁仓后不退卡。提前退出扣 15%，本轮不能再参加。中止时另查卡和费用。','Used cards are not returned. Early exit costs 15% and ends your turn. Check cards and fees separately after an abort.')}</p>
<h3 class="risk">${t('100 A9 本金，能退多少？','How much of 100 A9 comes back?')}</h3><p>${t('从开轮开始算，看每笔本金何时入账。不到 6 小时算早段，刚好满 6 小时及以后算晚段。','Count from the start of the round. A deposit credited before hour 6 is early. Exactly 6 hours or later is late.')}</p>
${table([t('情形','Case'),t('退回','Refund'),t('损失','Loss')],[[t('没过关 · 早段','Miss · early'),95,5],[t('没过关 · 晚段','Miss · late'),90,10],[t('没过关 · 早 40 + 晚 60','Miss · 40 early + 60 late'),92,8],[t('锁仓期提前退出','Exit during staking'),85,15],[t('技术中止 · 未退出有效本金','Abort · active eligible stake'),100,0]].map(([label,refund,loss])=>[label+shareBar(refund,100,'refund'),refund,loss]))}
<p>${t('同一凭证跨两段入账，各段先去掉零头再相加。早 40 枚、晚 60 枚，能退 <b>40×95% + 60×90% = 38 + 54 = 92</b> 枚。','Round down each part of a mixed ticket before adding. 40 early + 60 late gives 40×95% + 60×90% = 38 + 54 = 92 A9.')}</p>
<p class="risk">${t('扣掉的本金会销毁。提前退出或中止都没奖金。即使本金全退，币价下跌也可能亏钱。','Deducted A9 is burned. Exit and abort pay no bonus. Even a full refund can lose value if prices fall.')}</p>
</div>
${section(6)}
<p>${t('发行时的记录如下。销毁会减少总量。','Figures at launch. Burning A9 reduces supply.')}</p>
<dl class="proof"><div><dt>${t('发行总量','Issued')}</dt><dd>10,000,000,000 A9</dd></div><div><dt>${t('发行管理员','Token admin')}</dt><dd>${t('无','None')}</dd></div><div><dt>${t('还能增发吗？','More tokens?')}</dt><dd>${t('不能','No')}</dd></div></dl>
<div class="contracts">${contracts.map(([name,address])=>`<div class="contract"><strong>${name}</strong><code title="${address}" aria-label="${address}">${address}</code><span class="compact-address" title="${address}" aria-label="${address}">${address.slice(0,8)}…${address.slice(-8)}</span>
<div><button data-copy aria-label="${t('复制','Copy')} ${name}">${icon('copy',16)}<span aria-live="polite">${t('复制','Copy')}</span></button>
${external('https://tonviewer.com/'+address,'Tonviewer')}</div></div>`).join('')}</div>
<h3>${t('首批冲关卡上限','First batch card limits')}</h3>
<div class="contracts genesis-proof">
<strong>${t('首批冲关卡','First card issue')}</strong>
<dl>
<div><dt>${t('可交易冲关卡','Tradable cards')}</dt><dd>360,880</dd></div>
<div><dt>${t('新人绑定 T1','Bound T1 for newcomers')}</dt><dd>1,000,000</dd></div>
</dl>
${[[t('上限指纹','Record fingerprint'),digest],[t('发行记录','Issue record'),execution]].map(([label,value])=>`<div class="contract">
<strong>${label}</strong><code title="${value}" aria-label="${value}">${value}</code>
<span class="compact-address" title="${value}" aria-label="${value}">${value.slice(0,8)}…${value.slice(-8)}</span>
<div><button data-copy aria-label="${t('复制','Copy')} ${label}">${icon('copy',16)}<span aria-live="polite">${t('复制','Copy')}</span></button>
${value===execution?external('https://tonviewer.com/transaction/'+execution,'Tonviewer'):''}</div></div>`).join('')}
</div>
<p class="social">${t('官方社群','Official channels')} ${external('https://t.me/a9lat','Telegram')} ${external('https://x.com/A9_Ton','X')}</p>

${[
['谁来判断是否过关？','Who checks the result?',
 '按规则，开轮和结算用同一钱包，3 人中至少 2 人同意，变更职责通常要等 48 小时。地址本身不能证明人数。管理人根据指定交易池的公开记录，在链下计算每小时均价，再提交达标小时数和记录指纹。程序只按小时数判定，需另查交易池、时段、成交记录和指纹。观察结束满 7 天仍未结算，任何人都能发起中止。',
 'Opening and settlement use one wallet under a 2-of-3 rule. Role changes normally take 48 hours. Check the voting rule separately from the address. Managers use public trades in the designated pool to calculate hourly averages off-chain. They submit a count and record fingerprint. The contract checks only the count. Verify the pool, times, trades and fingerprint. Anyone may request an abort if results are still pending 7 days after observation.'],
['零头与剩余奖金怎么算？','How are fractions handled?',
 '按 0.000000001 A9 计，除特别说明外舍去零头，个人奖金可能为零。当天先算 20%，余下部分乘已过秒数，再除以 1,209,600，到期补齐。未解锁的不能提前拿。没过关时，团队本轮基础份额全部销毁，上轮留下的部分销毁一半，零头向上取整。若这轮是最后一轮，留下的部分也全部销毁。',
 'Round down to 0.000000001 A9 unless stated otherwise. Your bonus can round to zero. Take 20% first, then multiply the rest by seconds elapsed and divide by 1,209,600. Any remainder unlocks on day 14. Only unlocked rewards can be claimed. A miss burns the team’s full base and half its prior savings, rounded up. A final miss burns all those savings.'],
['要准备多少 GRAM？','How much GRAM do I need?',
 '锁仓另附 0.30 GRAM。领取或退本至少附 0.22 GRAM，提前退出至少附 0.34 GRAM。欠存储费时下限可能更高。实付要减退回款，再加钱包发起费。',
 'Attach 0.30 GRAM to lock A9, at least 0.22 GRAM to claim or get a refund and at least 0.34 GRAM to exit early. Storage debt can raise these minimums. Subtract returned amounts and add wallet fees.'],
['没收到退款怎么办？','Missing a refund?',
 '先查钱包是否正常、有无冻结，再查退款进度和收款记录。误转没带通知不保证自动退。转账少于 1 A9 且通知附款少于 0.06 GRAM 时，不会自动排队退款。',
 'Check for an inactive or frozen wallet, then check refund progress and receipts. Mistaken transfers without a notification may not be refunded automatically. Transfers below 1 A9 with under 0.06 GRAM attached to the notification do not enter the automatic refund queue.'],
['如何核对？','Where do I check?',
 '从上面的链接查发行量、销毁和增发权限，核对每轮目标价与结算结果。再查自己的锁仓凭证、已处理金额和钱包实际余额，以 TON 最新记录为准。',
 'Use the links above to check supply, burns, issuing rights, targets and results. Check your stake receipt, processed amounts and wallet balance against the latest TON records.']
].map(x=>'<details><summary>'+t(x[0],x[1])+'</summary>'+t(x[2],x[3])+'</details>').join('')}
<details class="paper-details"><summary>${t('完整预算、费用与算例','Full budget rules, fees and examples')}</summary>${illustratedDisclosures()}</details>
<div class="start">
<h3>${t('从一张冲关卡开始','Start with a Quest Card')}</h3>
<p>${t('新人礼数量有限，去金库查领取资格。','Welcome gifts are limited. Check the vault to see if you qualify.')}</p>
<div class="row">
<a class="cta" href="${home}#/rewards">${t('查看 20 张新人卡','Check 20 starter cards')} ↗</a>
<a class="cta" href="${home}#/round">${t('查看冲关','View Quest')}</a>
<a class="cta" href="${home}#/market">${t('宝箱商城','Chest shop')}</a>
</div></div>
</section></article></div><footer><a href="#paper-main">↑ A9</a><a href="${home}#/rules">${t('帮助','Help')}</a><a href="${link('terms')}">${t('条款','Terms')}</a><a href="${link('privacy')}">${t('隐私','Privacy')}</a></footer></main>
<script defer src="/${script}" integrity="${integrity}"></script></body></html>`
 if(/<(?:iframe|form|object|embed|base)\b|\bon\w+\s*=|javascript:|本地演示|local demo/i.test(html)
   ||html.match(/<script\b/gi)?.length!==1) throw Error('Unexpected illustrated document markup')
 return html
}
