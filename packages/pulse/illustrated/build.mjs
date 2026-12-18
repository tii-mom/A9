// Read-only v17.4 C illustrated edition. No demo exporter or runtime data dependencies.
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {model} from './math.mjs'
import {illustratedDisclosures} from '../c-docs.mjs'

const {passes,path,fmt,unit,budget}=model()
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
const variants=['','en','light','en-light']
const directory=v=>'greenpaper/'+(v?v+'/':'')
const script='greenpaper/reader.js'
const csv='greenpaper/steps.csv'
export const illustratedAssets=Object.freeze([...variants.map(v=>directory(v)+'index.html'),script,csv])
const usd=p=>'$'+fmt(p,8), ks=[130,150,200]
export function addIllustratedPaper(files){
 const source="'use strict';\nconst model="+model.toString()+';\n'+read('ui.js')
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
 const table=(header,rows)=>'<table><thead><tr>'+header.map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table>'
 const names=t(['用户冲关奖励','团队池','国库留存'],['Quest rewards','Team pool','Treasury'])
 const colors=['#b3ff42','#58cfed','#aa90ff']
 const chapters=t(['奖励从哪来','怎样才过关','奖金怎么分','今天能领多少','目标价怎么算到 1 美元','会损失多少','怎样查证'],['Where rewards come from','What counts as a pass?','How bonuses are shared','What can I claim today?','How does the $1 example work?','How much could I lose?','How to verify'])
 const ids=['token-data','bp-gates','rules','claim-guide','price','entry-guide','verification']
 const section=i=>'</section><section id="'+ids[i]+'"><a class="back" href="#paper-toc">↑ '+t('目录','Index')+'</a><small>0'+(i+1)+' / 07</small><h2 id="'+ids[i]+'-title">'+chapters[i]+'</h2>'
 const paths=ks.map(k=>path(k))
 const num=k=>(k/100).toFixed(2)+'×'
 const fields=t(['这轮准备分多少','大家共锁了多少','其中我锁了多少'],['Bonus budget','Total locked','My part of that total'])
 const description=t('A9 第三版图解绿皮书（v17.4 C）：70 亿 A9 冲关奖励的分配、12 小时冲价 12 段至少 8 段达标、目标价与 2,435 轮账本、14 天逐秒解锁及本金损失说明。','A9 illustrated Greenpaper (v17.4 C): 7 billion A9 quest rewards, at least 8 of 12 hourly intervals at target, the 2,435-round ledger, 14-day vesting and principal-loss disclosures.')
 const html=`<!doctype html><html lang="${t('zh-CN','en')}" class="${light?'light':''}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>A9 · ${t('绿皮书','Greenpaper')} · v17.4 C</title><meta name="description" content="${description}"><link rel="icon" href="/mark.svg"><style>${read('style.css').replace('../../fonts','/fonts')}</style><noscript><style>.interactive{display:none}</style></noscript>
<header><nav><a href="${home}"><img src="/mark.svg" width="36" alt="A9">${t('首页','Home')}</a><a href="#paper-toc">${t('目录','Index')}</a><a class="switch" href="${link('greenpaper',!en)}">${t('English','中文')}</a><a class="switch" href="${link('greenpaper',en,!light)}">${light?t('深色','Dark'):t('浅色','Light')}</a></nav></header>
<main id="paper-main"><section class="hero" id="token-data"><div><small>A9 / ${t('绿皮书','GREENPAPER')}　·　v17.4 C　·　${t('主网规则 · 只读','MAINNET · READ ONLY')}</small>
<h1 id="token-data-title"><span id="english-title"></span>${t('<b>70 亿 A9</b><br>怎么分？','<b>7 billion A9</b><br>Who gets what?')}</h1>
<p>${t('A9 是一种数字代币。总共计划发行 100 亿枚，其中 70 亿枚留作冲关奖励。把总量分成 10 份，奖励就占 7 份。','A9 is a digital token. Of the planned 10 billion tokens, 7 billion are for Quest rewards. That is 7 out of every 10.')}</p><div class="tenths" aria-hidden="true">${Array.from({length:10},(_,i)=>'<i class="'+(i<7?'filled':'')+'"></i>').join('')}</div><p>${t('每轮先定目标价。12 小时里，至少 8 个小时的平均价达标才过关。过关后按各自锁的份量分奖金。','At least 8 of 12 hourly averages must meet the price goal. Then the bonus is split according to how much each person locked.')}</p>
<p class="first-claim">${t('过关后，可先申请拿回本金和 <b>20%</b> 的奖金。其余奖金在 <b>14 天</b>里慢慢解锁。','After a pass, you can claim your original tokens and <b>20%</b> of the bonus. The rest unlocks over <b>14 days</b>.')}</p>
<p class="risk">${t('没过关，奖金是 0。锁 100 枚只能拿回 95 或 90 枚。','Lock 100 and miss the goal? Only 95 or 90 come back. No bonus.')}</p>
<div class="row"><a class="cta" href="#bp-gates">${t('用 100 枚举例','Follow 100 A9')}</a><a class="cta" href="#price">${t('试算 1 美元','Model $1')}</a></div></div>
<div id="model"><div class="ring"><div aria-live="polite"><b id="pct">70%</b><span id="pool">${names[0]}</span></div></div>
${[70,12,18].map((n,i)=>`<button class="legend" data-pct="${n}"><i style="background:${colors[i]}"></i>${names[i]} · ${n}%<span>${(n*100000000).toLocaleString('en-US')} A9</span></button>`).join('')}
<p>${t('图里是计划分法。实际放入多少、分出多少、钱包收到多少，要分开查。','These are plans. Check deposits, payouts and wallet receipts separately.')}</p></div></section>
<section id="paper-toc"><div class="grid">${chapters.map((x,i)=>'<a href="#'+ids[i]+'"><b>0'+(i+1)+'</b>　'+x+'</a>').join('')}</div>
${section(1)}<div id="gate-guide"><p>${t('假设小安和小林各锁了 100 枚 A9。锁起来的 A9 暂时不能花。每人拿出的 100 枚叫<b>本金</b>。','Imagine Alex and Sam each lock 100 A9. They cannot freely spend those tokens. The 100 each put in is called their <b>principal</b>.')}</p><div class="track"><div><b>24 ${t('小时','hours')}</b>${t('先留一天锁本金','One day to lock tokens')}</div><div><b>12 ${t('小时','hours')}</b>${t('再看半天价格','Half a day to watch prices')}</div></div></div>
<p>${t('下面每格代表一小时。平均价够高就打勾。勾可以不连在一起，数够 8 个就过关。','Each square is an hour. A check means the average met the goal. Eight checks are enough, even if they are not in a row.')}</p>
<div class="compare">${[8,7].map(n=>'<div data-hours="'+n+'"><strong>'+n+' / 12 · '+(passes(n)?t('过关','Pass'):t('没过关','Miss'))+'</strong><div class="cells" aria-hidden="true">'+Array.from({length:12},(_,i)=>'<i class="'+([0,1,3,4,6,9,10,11].slice(0,n).includes(i)?'on':'')+'"></i>').join('')+'</div>'+(passes(n)?t('可以分奖金。','Share the bonus.'):t('只差一格也没有奖金，还会少 5 或 10 枚本金。','One short. No bonus, and 5 or 10 tokens lost from the original 100.'))+'</div>').join('')}</div>
<details><summary>${t('碰到目标价一秒，算不算？','Does one second at the goal count?')}</summary><p>${t('要看整小时。假设目标是 10 分钱，前半小时是 8 分，后半小时是 10 分。平均只有 9 分，这格不打勾。价格停得越久，对平均数的影响越大。','Check the whole hour. Suppose the goal is 10 cents. Half an hour at 8 cents and half at 10 averages 9. No check. The longer a price lasts, the more it counts.')}</p></details><details><summary>${t('目标价怎么算？','How is the target set?')}</summary><p>${t('开轮时，开轮方提交过去 24 小时的时间加权均价（TWAP）和目标价。仅首轮提交均价为零时采用参考价 $0.00116000。有正均价就用该值，后续各轮必须重新提交正均价。目标下界为基准 × 1.30 向下取整，上界为基准 × 2，单位为一亿分之一美元。','The opener submits a trailing 24-hour time-weighted average price (TWAP) and a target. Only a zero TWAP in round one invokes the $0.00116000 reference price. A positive TWAP takes precedence and is required afresh thereafter. Targets range from floor(base × 1.30) to base × 2 in hundred-millionths of a dollar.')}</p></details>
${section(2)}
<p>${t('这轮准备了 400 枚奖金。小安和小林各锁了 100 枚，各占一半。假设过关，两人就平分。','This round has 400 tokens for bonuses. Alex and Sam each locked 100, so each has half the total. If they pass, they split the bonus equally.')}</p><div class="split"><strong>${t('这轮有 400 A9 奖金','400 A9 to share')}</strong><div><span>${t('小安分到','Alex gets')} <b>200 A9</b></span><span>${t('小林分到','Sam gets')} <b>200 A9</b></span></div></div>
<p>${t('分多少，看每个人锁的那一份。换个例子，小安锁 100，小林锁 300。过关分 400 时，小安分 100，小林分 300。','Shares depend on how much each person locked. If Alex locked 100 and Sam locked 300, a 400 bonus would split into 100 and 300.')}</p><h3>${t('如果奖金有 1,200 枚呢？','What if the budget is 1,200?')}</h3><p>${t('回到两人各锁 100 枚的例子。两人一共锁了 200 枚。最多能分 5 个 200，也就是 1,000 枚。','Back to 100 each. Together they locked 200. At most five lots of 200 can be shared. That makes 1,000.')}</p><div class="fork"><div><strong>${t('过关','Pass')}</strong>${t('分出 1,000 枚','Share 1,000')}<br>${t('留下 200 枚','Keep 200 for later')}</div><div><strong>${t('没过关','Miss')}</strong>${t('销毁 600 枚','Destroy 600')}<br>${t('留下 600 枚','Keep 600 for later')}</div></div><p>${t('留到下一轮叫<b>滚存</b>。永久去掉叫<b>销毁</b>。没过关还要另外扣本金。','Saving tokens for next round is <b>carryover</b>. Removing tokens forever is a <b>burn</b>. A miss also costs part of the principal.')}</p>





${table([t('预算','Budget'),t('分配','Paid pool'),t('销毁','Burn'),t('滚存','Carry')],[['400 · 8/12',400,0,0],['1,200 · 8/12','1,000',0,200],['1,200 · 7/12',0,600,600]])}<p>${t('<b>2,435 轮</b>怎么数？想象一本有 2,435 页的账本。有人锁着本金，正常算完一轮就用一页，输赢都算。空轮和技术中止不占页。用完还可分滚存。页数算不出哪天到 1 美元。','<b>2,435</b> counts scheduled rounds with a base budget. Both passes and misses count if someone has an active stake at normal settlement. It gives no date for $1.')}</p><details><summary>${t('空轮、滚存和奖金公式','Empty rounds, carryover and formulas')}</summary><p>${t('2,435 是基础预算的有效结算名额，与达到 $1 所需轮数无关。非空轮正常结算，无论成败都用一个。空轮和技术中止归还基础预留与滚存，不扣名额、不新增销毁。名额用完只分滚存，结算后用户基础余额和滚存都为零才进入终局。旧票仍可按原规则领取。','2,435 counts scheduled budget slots, independent of any $1 scenario. Every nonempty normal settlement uses one, pass or miss. Empty or aborted rounds restore base and carry without consuming a slot or burning more. Only carry remains after the schedule. Both user balances must reach zero at settlement to end the protocol. Earlier tickets retain their claim terms.')}</p><p>${t('本轮预算 = 剩余用户基础余额 ÷ 剩余名额（向下取整）+ 上轮滚存。A9 最小单位为 0.000000001 枚。假设足额注入且无滚存，首轮为','Budget = floor(remaining user base ÷ slots left) + carry. Round down to 0.000000001 A9. With full funding and no carry, the first budget is')} <b>${fmt(budget(7000000000n*unit,0,0n))} A9</b>${t("。",".")}</p><p>${t('通关最多分全体有效本金的 5 倍，超出滚存。个人奖金 = 可分配额 × 个人本金 ÷ 全体本金。上限不代表预期回报。未通关销毁预算的一半（向上取整），剩余滚存。','A pass distributes up to five times total stake and carries the excess. Bonus = distribution × your stake ÷ total stake. The cap is no forecast. A miss burns half the budget rounded up and carries the rest.')}</p></details>
${section(3)}
<p>${t('看小安分到 200 枚奖金的那一轮。结算就是算清这一轮的结果。算完后，奖金先能申请五分之一（20%），也就是 40 枚。剩下 160 枚，在 14 天里每秒多解锁一点。','Take the round where Alex gets a 200 bonus. Settlement means the result is final for that round. One fifth (20%) of the bonus, or 40, can be claimed then. The remaining 160 unlock a little each second over 14 days.')}</p><div class="sum">${t('自己的 100','Original 100')} + ${t('奖金 40','Bonus 40')} <b>= 140 A9</b></div><div class="days"><div>${t('当天','Day 0')}<b>140</b><i style="--w:46.67%"></i></div><div>${t('第 7 天','Day 7')}<b>220</b><i style="--w:73.33%"></i></div><div>${t('第 14 天','Day 14')}<b>300</b><i style="--w:100%"></i></div></div><p>${t('上图含本金，单位是 A9。假设之前一次也没领。','Totals in A9 include principal and assume no earlier claims.')}</p>
<details open><summary>${t('看看 140、220、300 是怎么算的','See how 140, 220 and 300 add up')}</summary>${table([t('天','Day'),t('本金','Stake'),t('累计奖金','Vested'),t('合计','Total')],[[0,100,40,140],[7,100,120,220],[14,100,200,300]])}</details>
<p>${t('<b>如果当天已领了 140 枚呢？</b> 第 7 天一共能领 220 枚。减去领过的 140 枚，这次只能再申请 80 枚。','<b>What if Alex already claimed 140?</b> By day 7 the total is 220. Subtract 140 already claimed and only 80 more can be requested.')}</p><p>${t('可申请不等于已到账。算还能领多少，要减去已处理的部分。没收到先查钱包记录，别重复提交。','Available to claim does not mean received. Subtract what has been processed. Check wallet records before trying again.')}</p><div id="scenarios"><h3 id="scenarios-title">${t('条款算例','Terms example')} · 1,000 A9</h3>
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
<div class="calculator interactive"><h3><span>${t('换个数字算一算','Try different numbers')}</span> · A9</h3><p>${t('预算是这轮准备分的奖金。5 倍只是上限。','The budget is the amount set aside this round. Five times the stake is only a limit.')}</p><div class="box interactive"><div class="grid">${fields.map((x,i)=>'<label>'+x+'<input inputmode="decimal" maxlength="21" value="'+[400,200,100][i]+'"></label>').join('')}</div><p class="row"><select aria-label="${t('结算','Settlement')}" id="hits"><option value="8">8/12 · ${t('通关','Pass')}</option><option value="7">7/12 · ${t('失败','Miss')}</option></select><button id="cap">1,200 A9</button><button id="reset">${t('重置','Reset')}</button></p><div id="flow" aria-live="polite"></div></div><div class="box interactive"><label>${t('拖动时间，看本金加奖金一共能申请多少（假设还没领）','Cumulative amount including principal for your inputs')}<input type="range" id="time" min="0" max="1209600" value="0"></label><div class="ticks"><span>0</span><span>7 ${t("天","days")}</span><span>14 ${t("天","days")}</span></div><output id="amount"></output></div></div>

${section(4)}

<p>${t('先看一个小例子。每轮都设两倍的目标，结果会一样吗？','Try a small example. What happens if the goal is always twice the starting price?')}</p><div class="fork"><div><strong>${t('每次从 1 分开始','Start at 1¢ each time')}</strong>${t('目标总是 2 分','Goal stays at 2¢')}</div><div><strong>${t('接着上次目标算','Start at the last goal')}</strong>${t('2 分 → 4 分 → 8 分','2¢ → 4¢ → 8¢')}</div></div><p>${t('真实每轮要看市场重新定起点。上轮过关，也不能保证下轮从上次目标开始。','Each real round starts from fresh market data. Even a pass does not guarantee the last target becomes the next starting price.')}</p><p>${t('1 美元约是起点 $0.00116 的 <b>862.07 倍</b>。这只比较两个价格。它不能告诉你能赚多少、能否过关或要等多久。','One dollar is about <b>862.07 times</b> the $0.00116 starting price. This compares prices only. It tells you nothing about earnings, success or timing.')}</p><p class="risk">${t('价格可能不动，也可能下跌，甚至永远到不了 1 美元。','Prices may stay flat, fall or never reach $1.')}</p>
<p>${t('假设每次都用上轮目标做新起点，倍数也不变。表里是目标价第一次到达或超过各个价格的轮数。例如选 2 倍，第 10 步才跨过 1 美元。这里的步数只是算了几次。','Imagine each target becomes the next starting price and the factor stays the same. The table shows the first step at or above each price. At 2× the first crossing of $1 is step 10. Steps count calculations only.')}</p>
${table([t('系数','Factor'),'≥ $0.01','≥ $0.10','≥ $1'],paths.map((r,i)=>[num(ks[i]),...[1000000n,10000000n,100000000n].map(m=>r.find(x=>x[2]>=m)[0])]))}
${table(['USD/A9',t('前一轮','Previous'),t('首次 ≥ $1','First ≥ $1')],paths.map((r,i)=>[num(ks[i]),usd(r.at(-2)[2]),usd(r.at(-1)[2])]))}
<div class="box interactive"><label>${t('每次从哪里开始？','Base assumption')}　<select id="mode"><option value="0">${t('从上次目标开始','Previous target')}</option><option value="1">${t('每次从原价开始','Fixed base')}</option></select></label>
<p class="row">${ks.map(k=>'<button data-k="'+k+'">'+num(k)+'</button>').join('')}</p>
<div id="axis">${t('假设目标价','Hypothetical target')} · USD/A9</div>
<svg id="plot" viewBox="0 0 320 158" aria-hidden="true"></svg>
<label>${t('试算轮次','Step')}<input id="step" type="range" min="0" max="26" value="26"></label><output id="point"></output></div>
<p>${t('如果起点一直是 $0.00116，每次乘 2 都是 $0.00232。多算几轮也到不了 $1。就算到了，也不会一次发完 70 亿枚。','If the base stays at $0.00116, doubling it always gives $0.00232. More rounds cannot get it to $1. Even a $1 target would not release all 7 billion tokens.')}</p>
<details><summary>${t('逐轮假设目标价','All hypothetical targets')} · USD/A9</summary><p>${t('从整数 116000 开始。每步乘 130、150 或 200，再除以 100，去掉小数。','Start at 116000. Multiply by 130, 150 or 200, divide by 100 and drop the fraction.')}</p>${table(['#',...ks.map(num)],Array.from({length:26},(_,i)=>[i+1,...paths.map(r=>r[i]?fmt(r[i][2],8):'—')]))}
<a href="/greenpaper/steps.csv" download>↓ CSV · E8</a></details>
${section(5)}<span id="bp-principal-risk"></span><div id="principal-risk">
<p>${t('卡决定你能锁多少，卡里没有本金。应用里每轮只能参加一次，选 1–3 张卡。自己准备同样多的 A9，至少 100 枚，另备 GRAM 付网络费。','Cards set your limit. They do not supply your stake. Choose 1–3 cards once per round. Bring the matching A9 yourself, at least 100, plus GRAM for fees.')}</p><p class="risk">${t('锁仓后卡不退。提前退出会扣 15%，本轮不能再参加。中止时单独查卡和费用。','Used cards are not returned. Leaving early costs 15% and prevents re-entry that round. Check cards and fees separately after an abort.')}</p>
<h3 class="risk">${t('100 A9 本金，能退多少？','How much of 100 A9 comes back?')}</h3><p>${t('每笔本金按开轮后的入账时间分档：不足 6 小时入账按早段，刚好满 6 小时及之后入账按晚段。','Each stake is tiered by when it was credited after the round opened: credited less than 6 hours after opening is early; credited at hour 6 or later (including exactly at hour 6) is late.')}</p>
${table([t('情形','Case'),t('退回','Refund'),t('损失','Loss')],[[t('失败 · 开轮后不足 6 小时入账','Miss · credited less than 6 hours after opening'),95,5],[t('失败 · 开轮满 6 小时起入账（含 6 小时整）','Miss · credited at hour 6 or later'),90,10],[t('失败 · 早 40 + 晚 60（混合分段）','Miss · 40 early + 60 late (mixed tiers)'),92,8],[t('锁仓期提前退出','Exit during staking'),85,15],[t('技术中止 · 未退出有效本金','Abort · active eligible stake'),100,0]])}
<p>${t('同一凭证跨两段入账时，两段分别按 95% 和 90% 向下取整再相加（早 40 + 晚 60：40×95% + 60×90% = 38 + 54 = 92）。扣掉的本金会销毁。提前退出与中止均无奖金。没解锁的奖金不能提前拿。即使原数退本，价格下跌也可能造成损失。','If one ticket has deposits in both tiers, apply 95% and 90% separately, round each portion down, then add them (40 early + 60 late: 40×95% + 60×90% = 38 + 54 = 92). Principal deductions burn. Exit and abort pay no bonus. Standard claims only, with no discounted early cash-out. Even full token refunds can lose market value.')}</p></div>
<h3>${t('读到这里，试着回答三道题','Three questions to check your understanding')}</h3><details><summary>${t('7 个勾，能分一点奖金吗？','Can seven checks pay a small bonus?')}</summary><p>${t('不能。至少需要 8 个。没过关，100 枚本金只能退 95 或 90 枚。','No. At least eight are needed. On a miss only 95 or 90 of 100 come back.')}</p></details><details><summary>${t('第 7 天的 220 枚，全是奖金吗？','On day 7, is all 220 a bonus?')}</summary><p>${t('不是。小安自己的本金是 100，解锁的奖金是 120。','No. Alex put in 100. The unlocked bonus is 120.')}</p></details><details><summary>${t('算 10 次，价格就一定到 1 美元吗？','Do ten steps guarantee a dollar?')}</summary><p>${t('不一定。算式里假设起点每轮翻倍，市场没有这个保证。','No. Doubling the starting price is an assumption. Markets do not have to follow it.')}</p></details>${section(6)}
${[
['治理与价格证据','Governance and price evidence','主网设计由同一 2/3 多签承担开轮和结算角色，角色变更标准时间锁 48 小时。地址本身不能证明门槛。治理方按指定流动池公开成交在链下计算小时均价，提交达标段数与证据摘要。合约只按段数判断，需独立核对池、时间窗、原始成交和摘要。观察结束满 7 天仍未结算，任何人均可发起中止。','Mainnet design assigns opening and settlement to one 2-of-3 multisig with a 48-hour role change delay. Verify quorum separately from address identity. Governance calculates hourly averages off-chain from designated pool trades and submits the qualifying count and digest. The contract judges the count. Check pool, windows, trades and digest independently. Anyone may initiate an abort after seven days without settlement following observation.'],
['团队预算与精度','Team budget and precision','国库可在首轮前及计划期轮间分批注资。团队独立计算基础额，足额首轮 492,813.141683778 A9。通关释放量 =（团队基础额 + 历史结转）× 用户可分配额 ÷ 用户预算，余下结转。失败销毁团队本轮基础额及旧结转的一半（向上取整），失败进入终局则旧结转全部销毁。金额按 10⁻⁹ A9 计，除特别说明外向下取整。个人奖金可能为零。先取即时 20%，余数乘已过秒数再除 1,209,600，到期补齐。','Treasury funding may be staged before round one and between scheduled rounds. The independent team base starts at 492,813.141683778 A9 if fully funded. On a pass release (team base + carry) × user distribution ÷ user budget and carry the rest. A miss burns the team base and half of prior carry rounded up, or all carry on a terminal miss. Floor to 10⁻⁹ A9 unless noted. Individual shares can round to zero. Floor the immediate 20%, then multiply the remainder by elapsed seconds and divide by 1,209,600. Release all remaining dust at maturity.'],
['费用与异常退款','Fees and exceptional refunds','锁仓附 0.30 GRAM，常规领取或退本最低附 0.22，提前解押最低附 0.34，存储欠费可提高下限。实付扣除退回款，另计钱包发起费。误转未通知不保证自动处理，低于 1 A9 且通知附款不足 0.06 GRAM 不进自动退款队列。核实收款钱包活跃且未冻结，失败出账先查队列及回执。','Attach 0.30 GRAM to stake, at least 0.22 for claims or refunds and 0.34 for exit. Storage debt can increase minima. Deduct returned amounts and include wallet initiation fees separately. Transfers without notification may not recover automatically. Below 1 A9 with under 0.06 GRAM attached to notification, no automatic refund queue applies. Verify an active unfrozen wallet, failed payout queue and receipts.'],
['如何查证','How to verify','设计初始及最大供应量为 10,000,000,000 A9，销毁减少当前供应。按网络核实 JettonMaster 的供应量、销毁和增发权状态，JettonWallet 的实际余额，RoundController 的目标与结算，StakeTicket 的个人凭证与已处理金额。未核验任何实际部署或资金状态。','Planned initial and maximum supply is 10,000,000,000 A9. Burns reduce supply. Check the network and JettonMaster supply, burns and mint authority, JettonWallet balances, RoundController target and settlement, and StakeTicket entitlement and processed amounts. No deployment or funding state is attested.']
].map(x=>'<details><summary>'+t(x[0],x[1])+'</summary>'+t(x[2],x[3])+'</details>').join('')}
<details class="paper-details"><summary>${t('主网预算与费用核验','Mainnet budget and fee checks')}</summary>${illustratedDisclosures()}</details>
<p>Pulse cf076ac · round-guide.js / primitives.js<br>v17.4 C 4450b61 · profiles.mjs / types.tolk / RoundController.tolk / v174-chain-reader.mjs</p>
</section><footer><a href="#paper-main">↑ A9</a><a href="${home}#/rules">${t('帮助','Help')}</a><a href="${link('terms')}">${t('条款','Terms')}</a><a href="${link('privacy')}">${t('隐私','Privacy')}</a></footer></main>
<script defer src="/${script}" integrity="${integrity}"></script></html>`
 if(/<(?:iframe|form|object|embed|base)\b|\bon\w+\s*=|javascript:|本地演示|local demo/i.test(html)
   ||html.match(/<script\b/gi)?.length!==1) throw Error('Unexpected illustrated document markup')
 return html
}
