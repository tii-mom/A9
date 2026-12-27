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
 const names=t(['用户冲关奖励','团队池','国库留存'],['Quest rewards','Team pool','Treasury'])
 const colors=['#31F92E','#87bcff','#b5a0ff']
 const contracts=[
   ['JettonMaster','EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT'],
   ['RoundController','EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J'],
   [t('2-of-3 治理多签','2-of-3 multisig'),'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv'],
 ]
 const digest='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05'
 const execution='a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f'
 const external=(url,label)=>'<a target="_blank" rel="noopener noreferrer" href="'+url+'">'+label+' '+icon('upRight',15)+'</a>'
 const cards=[1,2,3,4,5].map(n=>cardFace('T'+n,10n**BigInt(n+1)*unit))
 const chapters=t(['发行与分配','通关条件','奖励分配','解锁与领取','目标价推演','本金风险','主网核验'],['Token allocation','Pass conditions','Reward split','Vesting and claims','Target prices','Principal at risk','Verify on TON'])
 const ids=['token-data','bp-gates','rules','claim-guide','price','entry-guide','verification']
 const section=i=>'</section><section id="'+ids[i]+'"><a class="back" href="#paper-toc">↑ '+t('目录','Index')+'</a><small>0'+(i+1)+' / 07</small><h2 id="'+ids[i]+'-title">'+chapters[i]+'</h2>'
 const paths=ks.map(k=>path(k))
 const num=k=>(k/100).toFixed(2)+'×'
 const userBase=budget(7000000000n*unit,0,0n), teamBase=budget(1200000000n*unit,0,0n)
 const fields=t(['当轮预算','总锁仓本金','个人本金'],['Bonus budget','Total locked','My part of that total'])
 const description=t('A9 绿皮书（v17.5）：70 亿 A9 冲关奖励的分配、12 小时冲价 12 段至少 8 段达标、目标价与 2,435 轮账本、14 天逐秒解锁及本金损失说明。','A9 illustrated Greenpaper (v17.5): 7 billion A9 quest rewards, at least 8 of 12 hourly intervals at target, the 2,435-round ledger, 14-day vesting and principal-loss disclosures.')
 const html=`<!doctype html><html lang="${t('zh-CN','en')}" class="${light?'light':''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>A9 · ${t('绿皮书','Greenpaper')} · v17.5</title><meta name="description" content="${description}">${iconLinks}<style>${illustratedStyle}</style><noscript><style>.interactive{display:none}</style></noscript></head><body>
<header><nav><a href="${home}"><img src="/mark.svg" width="34" height="34" alt="A9">A9</a>
<span id="chapter" aria-hidden="true"></span><a href="#paper-toc">${t('目录','Index')}</a>
<a class="switch" href="${link('greenpaper',!en)}">${t('English','中文')}</a>
<a class="switch" href="${link('greenpaper',en,!light)}">${light?t('深色','Dark'):t('浅色','Light')}</a>
</nav><div id="progress" aria-hidden="true"></div></header>
<main id="paper-main"><section class="hero" id="token-data">
<div class="intro"><small>A9 / ${t('绿皮书','GREENPAPER')}　·　v17.5　·　${t('主网','MAINNET')}</small>
<h1 id="token-data-title"><span id="english-title"></span>${t('过关，共分<br><b>70 亿 A9</b>','One pool.<br><b>7 billion A9</b>')}</h1>
<p>${t('<strong>100 亿枚固定发行，永不增发。</strong> 70 亿枚奖励分轮发放。每轮至少 8 个小时均价达标，参与者按有效本金占比分配当轮奖金。','<strong>10 billion minted. No more can be issued.</strong> Rewards are spread across rounds. Hit the target in at least 8 hourly averages to split that round’s bonus by stake.')}</p>
<div class="story">${[[24,'h',t('锁仓','Stake')],[12,'h',t('冲价','Challenge')],[14,t('天','d'),t('解锁','Vesting')]].map(([v,u,label])=>'<div><b>'+v+'<em>'+u+'</em></b>'+label+'</div>').join('')}</div>
<p class="risk">${t('未通关无奖金，本金损失 5% 或 10%。提前退出损失 15%。','A miss pays no bonus and costs 5% or 10% of principal. Early exit costs 15%.')}</p>
<div class="row"><a class="cta" href="#bp-gates">${t('查看通关规则','Pass conditions')} ↓</a><a class="cta" href="#price">${t('试算目标价','Model a target')}</a></div></div>
<div id="model">
<div class="orbit"><picture><source srcset="/foil/mint.avif" type="image/avif"><img fetchpriority="high" src="/foil/mint.webp" alt=""></picture>
<div class="allocation" aria-live="polite"><b id="pct">70%</b><span id="pool">${names[0]}</span></div></div>
<div class="legend-list">
${[70,12,18].map((n,i)=>`<button class="legend" data-pct="${n}"><i style="background:${colors[i]}"></i>${names[i]} · ${n}%<span>${(n*100000000).toLocaleString('en-US')} A9</span></button>`).join('')}
<p>${t('初始分配比例，实时余额请在主网核验。','Initial allocation. Check current balances on TON.')}</p>
</div></div></section>
<div class="book"><aside id="paper-toc"><small>${t('章节目录','CONTENTS')}</small><div class="grid">${chapters.map((x,i)=>'<a href="#'+ids[i]+'"><b>0'+(i+1)+'</b><span>'+x+'</span></a>').join('')}</div></aside>
<article><section id="bp-gates"><a class="back" href="#paper-toc">↑ ${t('目录','Index')}</a><small>02 / 07</small><h2 id="bp-gates-title">${chapters[1]}</h2>
<div id="gate-guide"><p>${t('锁仓的 A9 是本金，锁定期间不能自由转出。锁仓结束后，连续观察 12 小时。','Your staked A9 is principal. You cannot freely transfer it while locked. A 12-hour observation period follows staking.')}</p>
<div class="track"><div><b>24 ${t('小时','hours')}</b>${t('锁定本金','Stake window')}</div><div><b>12 ${t('小时','hours')}</b>${t('按小时核价','Hourly pricing')}</div></div></div>
<p>${t('以锁仓 100 A9 为例。每格代表一小时，时间加权均价达到目标即打勾。达标的 8 个小时无需连续。','Example with 100 A9 staked. Each check marks an hour whose time-weighted average met the target. The eight hours need not be consecutive.')}</p>
<div class="compare">${[8,7].map(n=>'<div data-hours="'+n+'"><strong>'+n+' / 12 · '+(passes(n)?t('过关','Pass'):t('没过关','Miss'))+'</strong><div class="cells" aria-hidden="true">'+Array.from({length:12},(_,i)=>'<i class="'+([0,1,3,4,6,9,10,11].slice(0,n).includes(i)?'on':'')+'"></i>').join('')+'</div>'+(passes(n)?t('可以分奖金。','Share the bonus.'):t('只差一格也没有奖金，还会少 5 或 10 枚本金。','One short. No bonus, and 5 or 10 tokens lost from the original 100.'))+'</div>').join('')}</div>
<details><summary>${t('碰到目标价一秒，算不算？','Does one second at the goal count?')}</summary><p>${t('要看整小时。假设目标是 10 分钱，前半小时是 8 分，后半小时是 10 分。平均只有 9 分，这格不打勾。价格停得越久，对平均数的影响越大。','Check the whole hour. Suppose the goal is 10 cents. Half an hour at 8 cents and half at 10 averages 9. No check. The longer a price lasts, the more it counts.')}</p></details><details><summary>${t('目标价怎么算？','How is the target set?')}</summary><p>${t('开轮时，开轮方提交过去 24 小时的时间加权均价（TWAP）和目标价。仅首轮提交均价为零时采用参考价 $0.00116000。有正均价就用该值，后续各轮必须重新提交正均价。目标下界为基准 × 1.30 向下取整，上界为基准 × 2，单位为一亿分之一美元。','The opener submits a trailing 24-hour time-weighted average price (TWAP) and a target. Only a zero TWAP in round one invokes the $0.00116000 reference price. A positive TWAP takes precedence and is required afresh thereafter. Targets range from floor(base × 1.30) to base × 2 in hundred-millionths of a dollar.')}</p></details>
${section(2)}
<p>${t('通关后，按个人锁仓本金占全体有效本金的比例分配。','After a pass, each share depends on the amount staked as a fraction of all eligible principal.')}</p>
<div class="split"><strong>${t('可分配奖金','Distributable bonus')} · 400 A9</strong>
<div><span>${t('本金占比','Share')} 25%<b>100 A9</b></span><span>${t('本金占比','Share')} 75%<b>300 A9</b></span></div></div>
<h3>${t('预算超过本金的 5 倍会怎样？','What if the budget exceeds the cap?')}</h3>
<p>${t('假设当轮总本金为 200 A9，预算为 1,200 A9。通关可分配额上限为 1,000 A9。','Assume 200 A9 in total stake and a 1,200 A9 budget. A pass distributes at most 1,000 A9.')}</p>
<div class="fork"><div><strong>${t('通关','Pass')}</strong>${t('分配 1,000 A9','Share 1,000 A9')}<br>${t('滚存 200 A9','Carry 200 A9')}</div><div><strong>${t('未通关','Miss')}</strong>${t('销毁 600 A9','Burn 600 A9')}<br>${t('滚存 600 A9','Carry 600 A9')}</div></div>
<div class="base-example">
<h3>${t('两池足额时的首轮基础预算','First-round base budgets at full funding')}</h3>
<p>${t('用户奖励','User rewards')} <b>${a9Markup(userBase)} A9</b> · ${t('团队','Team')} <b>${a9Markup(teamBase)} A9</b></p>
<details><summary>${t('查看精确数量','View exact amounts')}</summary>
<p>${t('用户奖励','User rewards')} · ${a9Display(userBase).exact}<br>${t('团队','Team')} · ${a9Display(teamBase).exact}</p></details>
</div>
<p>${t('滚存计入下轮预算。销毁会永久减少总量。未通关还会扣减本金。','Carry funds the next round. Burns permanently reduce supply. A miss also reduces principal.')}</p>
${table([t('预算','Budget'),t('分配','Paid pool'),t('销毁','Burn'),t('滚存','Carry')],[['400 · 8/12',400,0,0],['1,200 · 8/12','1,000',0,200],['1,200 · 7/12',0,600,600]])}<p>${t('<b>2,435 个基础预算名额。</b>有有效锁仓的轮次正常结算后占用一个名额，无论通关与否。空轮和技术中止不占用。名额用完后仍可分配滚存。','<b>2,435</b> counts scheduled rounds with a base budget. Both passes and misses count if someone has an active stake at normal settlement. It gives no date for $1.')}</p><details><summary>${t('空轮、滚存和奖金公式','Empty rounds, carryover and formulas')}</summary><p>${t('2,435 是基础预算的有效结算名额，与达到 $1 所需轮数无关。非空轮正常结算，无论成败都用一个。空轮和技术中止归还基础预留与滚存，不扣名额、不新增销毁。名额用完只分滚存，结算后用户基础余额和滚存都为零才进入终局。旧票仍可按原规则领取。','2,435 counts scheduled budget slots, independent of any $1 scenario. Every nonempty normal settlement uses one, pass or miss. Empty or aborted rounds restore base and carry without consuming a slot or burning more. Only carry remains after the schedule. Both user balances must reach zero at settlement to end the protocol. Earlier tickets retain their claim terms.')}</p><p>${t('本轮预算 = 剩余用户基础余额 ÷ 剩余名额（向下取整）+ 上轮滚存。A9 最小单位为 0.000000001 枚。假设足额注入且无滚存，首轮为','Budget = floor(remaining user base ÷ slots left) + carry. Round down to 0.000000001 A9. With full funding and no carry, the first budget is')} <b>${a9Markup(userBase)} A9</b>${t("。",".")}</p><p>${t('通关最多分全体有效本金的 5 倍，超出滚存。个人奖金 = 可分配额 × 个人本金 ÷ 全体本金。上限不代表预期回报。未通关销毁预算的一半（向上取整），剩余滚存。','A pass distributes up to five times total stake and carries the excess. Bonus = distribution × your stake ÷ total stake. The cap is no forecast. A miss burns half the budget rounded up and carries the rest.')}</p></details>
${section(3)}
<p>${t('假设本金 100 A9，通关奖金 200 A9。结算时解锁奖金的 20%，其余 80% 在 14 天内逐秒释放。','Assume 100 A9 staked and a 200 A9 bonus. At settlement, 20% of the bonus unlocks. The other 80% vests by the second over 14 days.')}</p><div class="sum">${t('自己的 100','Original 100')} + ${t('奖金 40','Bonus 40')} <b>= 140 A9</b></div><div class="days"><div>${t('当天','Day 0')}<b>140</b><i style="--w:46.67%"></i></div><div>${t('第 7 天','Day 7')}<b>220</b><i style="--w:73.33%"></i></div><div>${t('第 14 天','Day 14')}<b>300</b><i style="--w:100%"></i></div></div><p>${t('上图含本金，单位是 A9。假设之前一次也没领。','Totals in A9 include principal and assume no earlier claims.')}</p>
<details open><summary>${t('看看 140、220、300 是怎么算的','See how 140, 220 and 300 add up')}</summary>${table([t('天','Day'),t('本金','Stake'),t('累计奖金','Vested'),t('合计','Total')],[[0,100,40,140],[7,100,120,220],[14,100,200,300]])}</details>
<p>${t('<b>如果当天已领了 140 枚呢？</b> 第 7 天一共能领 220 枚。减去领过的 140 枚，这次只能再申请 80 枚。','<b>Already claimed 140 A9?</b> By day 7 the total is 220. Subtract 140 already claimed and only 80 more can be requested.')}</p><p>${t('可申请不等于已到账。算还能领多少，要减去已处理的部分。没收到先查钱包记录，别重复提交。','Available to claim does not mean received. Subtract what has been processed. Check wallet records before trying again.')}</p><div id="scenarios"><h3 id="scenarios-title">${t('条款算例','Terms example')} · 1,000 A9</h3>
<p>${t('假设这轮准备了 10,000 A9，本金另算。下表对照不同结果，不能相加。','Assume a 10,000 A9 budget. Principal is separate. Compare these outcomes without adding them together.')}</p>
${table([t('条款示例','Terms example'),'A9'],[
   ['paper-shares',t('全体本金','Total locked'),'2,000'],
   ['paper-distributed',t('通关可分配','Shared on a pass'),'10,000'],
   ['paper-reward-cap',t('个人奖金（达到上限）','Personal bonus at cap'),'5,000'],
   ['paper-day0-reward',t('其中结算时可申请','Of which available at settlement'),'1,000'],
   ['paper-vesting',t('其余逐秒解锁','Rest unlocking over time'),'4,000'],
   ['paper-refund',t('失败早段退本','Early refund on miss'),'950'],
   ['paper-late-refund',t('失败晚段退本','Late refund on miss'),'900'],
   ['paper-burn',t('其中晚段扣减','Late stake deduction'),'100'],
   ['paper-early-exit',t('提前退出退本','Early exit refund'),'850'],
 ].map(([id,label,value])=>['<span id="'+id+'">'+label+'</span>',value+' A9']))}
</div>
<div class="calculator interactive"><h3><span>${t('解锁计算器','Vesting calculator')}</span> · A9</h3><p>${t('预算是这轮准备分的奖金。5 倍只是上限。','The budget is the amount set aside this round. Five times the stake is only a limit.')}</p><div class="box interactive"><div class="grid">${fields.map((x,i)=>'<label>'+x+'<input inputmode="decimal" maxlength="21" value="'+[400,200,100][i]+'"></label>').join('')}</div><p class="row"><select aria-label="${t('结算','Settlement')}" id="hits"><option value="8">8/12 · ${t('通关','Pass')}</option><option value="7">7/12 · ${t('失败','Miss')}</option></select><button id="cap">1,200 A9</button><button id="reset">${t('重置','Reset')}</button></p><div id="flow" aria-live="polite"></div></div><div class="box interactive"><label>${t('可申请总额（含本金，假设未领取）','Cumulative amount including principal for your inputs')}<input type="range" id="time" min="0" max="1209600" value="0"></label><div class="ticks">${[0,3,7,14].map(n=>'<button type="button" data-day="'+n+'">'+t(n?'第 '+n+' 天':'当天','Day '+n)+'</button>').join('')}</div><output id="amount"></output></div></div>

${section(4)}
<p>${t('目标价以每轮新提交的基准价计算。上一轮通关，不保证下一轮基准价等于上轮目标价。','Each round uses a fresh base price. A pass does not make the previous target the next base.')}</p>
<p>${t('从 $0.00116 到 $1，价格需达到起点的约 <b>862.07 倍</b>。下图只演示取整与复利的数学关系。','A dollar is about <b>862.07 times</b> $0.00116. This model illustrates compounding and rounding only.')}</p>
<p class="risk">${t('假设路径，不代表真实行情或收益预测。价格可能下跌，也可能永远不到 1 美元。','Hypothetical prices only. No live quotes or return forecasts. The price may fall or never reach $1.')}</p>
<div class="box interactive" id="chart">
<div class="assumption"><label for="mode">${t('每次从哪里开始？','Base assumption')}</label><div class="select"><select id="mode"><option value="0">${t('从上次目标开始','Previous target')}</option><option value="1">${t('每次从原价开始','Fixed base')}</option></select></div></div>
<p class="row">${ks.map(k=>'<button data-k="'+k+'">'+num(k)+'</button>').join('')}</p>
<div id="axis">${t('假设目标价','Hypothetical target')} · USD/A9</div>
<output id="point" for="step"></output>
<svg id="plot" viewBox="0 0 480 212" aria-hidden="true"></svg>
<label>${t('选择试算步数','Choose a step')}<input id="step" type="range" min="0" max="26" value="26"></label></div>
<p>${t('按上一步的目标价递推，每次翻倍，第 10 步才跨过 $1。若基准价固定为 $0.00116，每步目标都是 $0.00232。即使达到 $1，也不会一次发完 70 亿枚。','Doubling each prior target crosses $1 on step 10. Doubling a fixed $0.00116 base always gives $0.00232. Even reaching $1 would not release all 7 billion tokens at once.')}</p>
<h3>${t('递推路径 · 首次达标步数','Compounding · Steps to first crossing')}</h3>
${table([t('系数','Factor'),'≥ $0.01','≥ $0.10','≥ $1'],paths.map((r,i)=>[num(ks[i]),...[1000000n,10000000n,100000000n].map(m=>r.find(x=>x[2]>=m)[0])]))}
<h3>${t('递推路径 · 跨过 $1 前后','Compounding · Crossing $1')}</h3>
${table(['USD/A9',t('前一轮','Previous'),t('首次 ≥ $1','First ≥ $1')],paths.map((r,i)=>[num(ks[i]),usd(r.at(-2)[2]),usd(r.at(-1)[2])]))}
<details><summary>${t('逐轮假设目标价','All hypothetical targets')} · USD/A9</summary><p>${t('从整数 116000 开始。每步乘 130、150 或 200，再除以 100，去掉小数。','Start at 116000. Multiply by 130, 150 or 200, divide by 100 and drop the fraction.')}</p>${table(['#',...ks.map(num)],Array.from({length:26},(_,i)=>[i+1,...paths.map(r=>r[i]?fmt(r[i][2],8):'—')]))}
<a href="/greenpaper/steps.csv" download>↓ CSV · E8</a></details>
${section(5)}<span id="bp-principal-risk"></span><div id="principal-risk">
<div class="levels">${cards.join('')}</div>
<p>${t('卡决定你能锁多少，卡里没有本金。应用里每轮只能参加一次，选 1–3 张卡。自己准备同样多的 A9，至少 100 枚，另备 GRAM 付网络费。','Cards set your limit. They do not supply your stake. Choose 1–3 cards once per round. Bring the matching A9 yourself, at least 100, plus GRAM for fees.')}</p><p class="risk">${t('锁仓后卡不退。提前退出会扣 15%，本轮不能再参加。中止时单独查卡和费用。','Used cards are not returned. Leaving early costs 15% and prevents re-entry that round. Check cards and fees separately after an abort.')}</p>
<h3 class="risk">${t('100 A9 本金，能退多少？','How much of 100 A9 comes back?')}</h3><p>${t('每笔本金按开轮后的入账时间分档：不足 6 小时入账按早段，刚好满 6 小时及之后入账按晚段。','Each stake is tiered by when it was credited after the round opened: credited less than 6 hours after opening is early; credited at hour 6 or later (including exactly at hour 6) is late.')}</p>
${table([t('情形','Case'),t('退回','Refund'),t('损失','Loss')],[[t('失败 · 开轮后不足 6 小时入账','Miss · credited less than 6 hours after opening'),95,5],[t('失败 · 开轮满 6 小时起入账（含 6 小时整）','Miss · credited at hour 6 or later'),90,10],[t('失败 · 早 40 + 晚 60（混合分段）','Miss · 40 early + 60 late (mixed tiers)'),92,8],[t('锁仓期提前退出','Exit during staking'),85,15],[t('技术中止 · 未退出有效本金','Abort · active eligible stake'),100,0]])}
<p>${t('同一凭证跨两段入账时，两段分别按 95% 和 90% 向下取整再相加（早 40 + 晚 60：40×95% + 60×90% = 38 + 54 = 92）。扣掉的本金会销毁。提前退出与中止均无奖金。没解锁的奖金不能提前拿。本金全退也可能因币价下跌而亏损。','If one ticket has deposits in both tiers, apply 95% and 90% separately, round each portion down, then add them (40 early + 60 late: 40×95% + 60×90% = 38 + 54 = 92). Principal deductions burn. Exit and abort pay no bonus. Standard claims only, with no discounted early cash-out. Even full token refunds can lose market value.')}</p></div>
<h3>${t('常见问题','Common questions')}</h3><details><summary>${t('7 个勾，能分一点奖金吗？','Can seven checks pay a small bonus?')}</summary><p>${t('不能。至少需要 8 个。没过关，100 枚本金只能退 95 或 90 枚。','No. At least eight are needed. On a miss only 95 or 90 of 100 come back.')}</p></details><details><summary>${t('第 7 天的 220 枚，全是奖金吗？','On day 7, is all 220 a bonus?')}</summary><p>${t('其中本金为 100，已解锁奖金为 120。','It includes 100 in principal and 120 in unlocked rewards.')}</p></details><details><summary>${t('算 10 次，价格就一定到 1 美元吗？','Do ten steps guarantee a dollar?')}</summary><p>${t('不一定。算式里假设起点每轮翻倍，市场没有这个保证。','No. Doubling the starting price is an assumption. Markets do not have to follow it.')}</p></details>${section(6)}
<p>${t('TON 主网 · 固定发行 100 亿 A9，铸币权已永久放弃。下列数值为部署完成时的记录。销毁会减少当前总量。','TON mainnet · 10 billion A9 issued. Mint authority was permanently renounced. These values record the deployment state. Burns reduce current supply.')}</p>
<dl class="proof"><div><dt>totalSupply</dt><dd>10,000,000,000 A9</dd></div><div><dt>admin</dt><dd>null</dd></div><div><dt>mintable</dt><dd>false</dd></div></dl>
<div class="contracts">${contracts.map(([name,address])=>`<div class="contract"><strong>${name}</strong><code title="${address}" aria-label="${address}">${address}</code><span class="compact-address" title="${address}" aria-label="${address}">${address.slice(0,8)}…${address.slice(-8)}</span>
<div><button data-copy aria-label="${t('复制','Copy')} ${name}">${icon('copy',16)}<span aria-live="polite">${t('复制','Copy')}</span></button>
${external('https://tonviewer.com/'+address,'Tonviewer')}</div></div>`).join('')}</div>
<h3>${t('冲关卡创世发行上限','Genesis card caps')}</h3>
<div class="contracts genesis-proof" aria-label="A9_CARD_V1">
<strong>A9_CARD_V1 · batch_1</strong>
<dl>
<div><dt>${t('可交易冲关卡','Tradable cards')}</dt><dd>360,880</dd></div>
<div><dt>${t('新人绑定 T1','Bound T1 for newcomers')}</dt><dd>1,000,000</dd></div>
</dl>
${[[t('上限摘要','Cap digest')+' · SHA-256',digest],[t('执行交易','Execution'),execution]].map(([label,value])=>`<div class="contract">
<strong>${label}</strong><code title="${value}" aria-label="${value}">${value}</code>
<span class="compact-address" title="${value}" aria-label="${value}">${value.slice(0,8)}…${value.slice(-8)}</span>
<div><button data-copy aria-label="${t('复制','Copy')} ${label}">${icon('copy',16)}<span aria-live="polite">${t('复制','Copy')}</span></button>
${value===execution?external('https://tonviewer.com/transaction/'+execution,'Tonviewer'):''}</div></div>`).join('')}
</div>
<p class="social">${t('官方社群','Official channels')} ${external('https://t.me/a9lat','Telegram')} ${external('https://x.com/A9_Ton','X')}</p>

${[
['治理与价格证据','Governance and price evidence','主网设计由同一 2/3 多签承担开轮和结算角色，角色变更标准时间锁 48 小时。地址本身不能证明门槛。治理方按指定流动池公开成交在链下计算小时均价，提交达标段数与证据摘要。合约只按段数判断，需独立核对池、时间窗、原始成交和摘要。观察结束满 7 天仍未结算，任何人均可发起中止。','Mainnet design assigns opening and settlement to one 2-of-3 multisig with a 48-hour role change delay. Verify quorum separately from address identity. Governance calculates hourly averages off-chain from designated pool trades and submits the qualifying count and digest. The contract judges the count. Check pool, windows, trades and digest independently. Anyone may initiate an abort after seven days without settlement following observation.'],
['团队预算与精度','Team budget and precision','国库可在首轮前及计划期轮间分批注资。团队独立计算基础额，足额首轮 '+a9Markup(teamBase)+' A9。通关释放量 =（团队基础额 + 历史结转）× 用户可分配额 ÷ 用户预算，余下结转。失败销毁团队本轮基础额及旧结转的一半（向上取整），失败进入终局则旧结转全部销毁。金额按 10⁻⁹ A9 计，除特别说明外向下取整。个人奖金可能为零。先取即时 20%，余数乘已过秒数再除 1,209,600，到期补齐。','Treasury funding may be staged before round one and between scheduled rounds. The independent team base starts at '+a9Markup(teamBase)+' A9 if fully funded. On a pass release (team base + carry) × user distribution ÷ user budget and carry the rest. A miss burns the team base and half of prior carry rounded up, or all carry on a terminal miss. Floor to 10⁻⁹ A9 unless noted. Individual shares can round to zero. Floor the immediate 20%, then multiply the remainder by elapsed seconds and divide by 1,209,600. Release all remaining dust at maturity.'],
['费用与异常退款','Fees and exceptional refunds','锁仓附 0.30 GRAM，常规领取或退本最低附 0.22，提前解押最低附 0.34，存储欠费可提高下限。实付扣除退回款，另计钱包发起费。误转未通知不保证自动处理，低于 1 A9 且通知附款不足 0.06 GRAM 不进自动退款队列。核实收款钱包活跃且未冻结，失败出账先查队列及回执。','Attach 0.30 GRAM to stake, at least 0.22 for claims or refunds and 0.34 for exit. Storage debt can increase minima. Deduct returned amounts and include wallet initiation fees separately. Transfers without notification may not recover automatically. Below 1 A9 with under 0.06 GRAM attached to notification, no automatic refund queue applies. Verify an active unfrozen wallet, failed payout queue and receipts.'],
['如何查证','How to verify','设计初始及最大供应量为 10,000,000,000 A9，销毁减少当前供应。按网络核实 JettonMaster 的供应量、销毁和增发权状态，JettonWallet 的实际余额，RoundController 的目标与结算，StakeTicket 的个人凭证与已处理金额。资金以最新链上记录为准。','Planned initial and maximum supply is 10,000,000,000 A9. Burns reduce supply. Check the network and JettonMaster supply, burns and mint authority, JettonWallet balances, RoundController target and settlement, and StakeTicket entitlement and processed amounts. Check current balances on-chain.']
].map(x=>'<details><summary>'+t(x[0],x[1])+'</summary>'+t(x[2],x[3])+'</details>').join('')}
<details class="paper-details"><summary>${t('主网预算与费用核验','Mainnet budget and fee checks')}</summary>${illustratedDisclosures()}</details>
<div class="start">
<h3>${t('从一张冲关卡开始','Start with a Quest Card')}</h3>
<p>${t('新人礼限量供应，领取资格与剩余额度以金库核验为准。','Welcome gifts are limited. Check eligibility and availability in the vault.')}</p>
<div class="row">
<a class="cta" href="${home}#/rewards">${t('免费领 20 张卡','Claim 20 free cards')} ↗</a>
<a class="cta" href="${home}#/round">${t('前往冲关','Go to Quest')}</a>
<a class="cta" href="${home}#/market">${t('宝箱商城','Chest shop')}</a>
</div></div>
</section></article></div><footer><a href="#paper-main">↑ A9</a><a href="${home}#/rules">${t('帮助','Help')}</a><a href="${link('terms')}">${t('条款','Terms')}</a><a href="${link('privacy')}">${t('隐私','Privacy')}</a></footer></main>
<script defer src="/${script}" integrity="${integrity}"></script></body></html>`
 if(/<(?:iframe|form|object|embed|base)\b|\bon\w+\s*=|javascript:|本地演示|local demo/i.test(html)
   ||html.match(/<script\b/gi)?.length!==1) throw Error('Unexpected illustrated document markup')
 return html
}
